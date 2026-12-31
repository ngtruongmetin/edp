const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("fs")
const os = require("os")
const path = require("path")
const { randomUUID } = require("crypto")
const { inspectFile, registerInspectedFile, enqueueOwnerDeletion, resolveManagedPath } = require("../modules/school-year-lifecycle/fileRegistry")
const { processOutboxItem, unlinkIdempotently } = require("../modules/school-year-lifecycle/fileOutboxWorker")
const { reconcileRoots, assertZeroOldYearScan } = require("../modules/school-year-lifecycle/fileReconciliation")

async function withTempRoot(work) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "edp-file-lifecycle-"))
  try {
    await work(root, new Map([["assets", root]]))
  } finally {
    await fs.promises.rm(root, { recursive: true, force: true })
  }
}

test("registry persists stable identity, ownership generation, hash and size", async () => {
  await withTempRoot(async (root, roots) => {
    const filePath = path.join(root, "evidence.bin")
    await fs.promises.writeFile(filePath, "managed bytes")
    const inspected = await inspectFile(roots, "assets", filePath)
    let params
    const client = { query: async (_sql, values) => { params = values; return { rows: [{ file_id: values[0] }] } } }
    const id = await registerInspectedFile(client, inspected, { kind: "duty_evidence_image", id: 41 }, { school_year_id: 9, generation: 22 })
    assert.equal(id, params[0])
    assert.equal(params[3], "duty_evidence_image")
    assert.equal(params[4], 41)
    assert.equal(params[5], 9)
    assert.equal(params[6], 22)
    assert.equal(params[8], Buffer.byteLength("managed bytes"))
  })
})

test("worker retry is idempotent if it crashes after unlink and before DB verification", async () => {
  await withTempRoot(async (root, roots) => {
    const filePath = path.join(root, "retry.bin")
    await fs.promises.writeFile(filePath, "remove once")
    const inspected = await inspectFile(roots, "assets", filePath)
    const file = { ...inspected, file_id: randomUUID(), outbox_id: randomUUID(), root, state: "PENDING_DELETE", shared: false, attempts: 1 }
    let verificationFailures = 1
    const repository = {
      claimNext: async () => file,
      markVerified: async () => { if (verificationFailures--) throw new Error("simulated worker crash after unlink") },
      markFailure: async () => {},
    }
    const storage = { unlink: (target) => fs.promises.unlink(target) }
    const first = await processOutboxItem(repository, storage)
    assert.equal(first.status, "RETRY")
    assert.equal(fs.existsSync(filePath), false)
    const second = await processOutboxItem(repository, storage)
    assert.equal(second.status, "VERIFIED")
  })
})

test("missing file completes an already committed delete; rollback without outbox leaves bytes", async () => {
  await withTempRoot(async (root) => {
    const missing = { file_id: randomUUID(), outbox_id: randomUUID(), root, root_key: "assets", relative_path: "gone.bin", sha256: "0".repeat(64), byte_size: 1, state: "PENDING_DELETE", shared: false, attempts: 1 }
    const repository = { claimNext: async () => missing, markVerified: async () => {}, markFailure: async () => assert.fail("missing file should be idempotent") }
    assert.equal((await processOutboxItem(repository, { unlink: (target) => fs.promises.unlink(target) })).status, "VERIFIED")

    const filePath = path.join(root, "rolled-back.bin")
    await fs.promises.writeFile(filePath, "transaction rollback")
    const noCommittedOutbox = { claimNext: async () => null }
    assert.equal((await processOutboxItem(noCommittedOutbox, { unlink: (target) => fs.promises.unlink(target) })).idle, true)
    assert.equal(await fs.promises.readFile(filePath, "utf8"), "transaction rollback")
  })
})

test("a proven old-year orphan is deletable once adopted into the verified registry", async () => {
  await withTempRoot(async (root, roots) => {
    const filePath = path.join(root, "orphan-known-old-year.bin")
    await fs.promises.writeFile(filePath, "proven owner")
    const inspected = await inspectFile(roots, "assets", filePath)
    let registryRow
    const client = { query: async (_sql, values) => {
      registryRow = { file_id: values[0], root_key: values[1], relative_path: values[2], owner_kind: values[3], owner_id: values[4], school_year_id: values[5], generation: values[6], sha256: values[7], byte_size: values[8], state: "ACTIVE", shared: false }
      return { rows: [{ file_id: values[0] }] }
    } }
    await registerInspectedFile(client, inspected, { kind: "verified_legacy_attachment", id: 82 }, { school_year_id: 5, generation: 3 })
    const repository = {
      listManagedFiles: async () => [registryRow],
      listYearFiles: async (year) => year === 5 ? [registryRow] : [],
      outboxCounts: async () => ({ PENDING: 1 }),
    }
    await assert.rejects(assertZeroOldYearScan(repository, roots, 5), { code: "FILE_PURGE_NOT_VERIFIED" })

    await unlinkIdempotently({ unlink: (target) => fs.promises.unlink(target) }, { ...registryRow, root, state: "PENDING_DELETE" })
    registryRow = { ...registryRow, state: "DELETED" }
    repository.outboxCounts = async () => ({ VERIFIED: 1 })
    assert.equal((await assertZeroOldYearScan(repository, roots, 5)).verified, true)
  })
})

test("orphan, shared, unknown and integrity-mismatched files block zero-old-year scan", async () => {
  await withTempRoot(async (root, roots) => {
    const filePath = path.join(root, "old.bin")
    await fs.promises.writeFile(filePath, "old year")
    const base = { file_id: randomUUID(), root_key: "assets", relative_path: "old.bin", school_year_id: 3, state: "ACTIVE", shared: false, sha256: "0".repeat(64), byte_size: 8 }
    const repository = {
      files: [],
      listManagedFiles() { return Promise.resolve(this.files) },
      listYearFiles(year) { return Promise.resolve(this.files.filter((file) => file.school_year_id === year)) },
      outboxCounts: async () => ({}),
    }
    repository.files = []
    let scan = await reconcileRoots(repository, roots)
    assert.ok(scan.issues.some((issue) => issue.code === "ORPHAN_UNKNOWN"))
    await assert.rejects(assertZeroOldYearScan(repository, roots, 3), { code: "FILE_PURGE_NOT_VERIFIED" })

    repository.files = [{ ...base, shared: true }]
    scan = await reconcileRoots(repository, roots)
    assert.ok(scan.issues.some((issue) => issue.code === "SHARED_FILE"))
    await assert.rejects(assertZeroOldYearScan(repository, roots, 3), { code: "FILE_PURGE_NOT_VERIFIED" })

    repository.files = [{ ...base, state: "DELETED", sha256: "0".repeat(64) }]
    scan = await reconcileRoots(repository, roots)
    assert.ok(scan.issues.some((issue) => issue.code === "DELETED_FILE_STILL_PRESENT"))
  })
})

test("path traversal and shared-file deletion are refused", async () => {
  assert.throws(() => resolveManagedPath("C:\\managed", "..\\other\\secret"))
  let queryCount = 0
  const client = { query: async (sql) => {
    queryCount += 1
    if (sql.startsWith("SELECT file_id")) return { rows: [{ file_id: "shared", state: "ACTIVE", shared: true }], rowCount: 1 }
    return { rows: [], rowCount: 0 }
  } }
  await assert.rejects(enqueueOwnerDeletion(client, "support_attachment", 7), { code: "FILE_DELETE_BLOCKED" })
  assert.equal(queryCount, 1)
})

test("symlink roots and dead-letter items block finalization", async () => {
  await withTempRoot(async (root, roots) => {
    const target = path.join(root, "target")
    const link = path.join(root, "link")
    await fs.promises.writeFile(target, "target")
    try {
      await fs.promises.symlink(target, link)
    } catch (error) {
      if (error.code === "EPERM") return
      throw error
    }
    const repository = {
      listManagedFiles: async () => [],
      listYearFiles: async () => [],
      outboxCounts: async () => ({ DEAD_LETTER: 1 }),
    }
    const result = await reconcileRoots(repository, roots)
    assert.ok(result.issues.some((issue) => issue.code === "SYMLINK_UNKNOWN"))
    await assert.rejects(assertZeroOldYearScan(repository, roots, 3), { code: "FILE_PURGE_NOT_VERIFIED" })
  })
})
