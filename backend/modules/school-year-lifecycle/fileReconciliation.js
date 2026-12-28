const fs = require("fs")
const path = require("path")
const { inspectFile } = require("./fileRegistry")

async function scanRoot(root) {
  const found = []
  async function visit(directory) {
    let entries
    try {
      entries = await fs.promises.readdir(directory, { withFileTypes: true })
    } catch (error) {
      if (error.code === "ENOENT") return
      throw error
    }
    for (const entry of entries) {
      const absolutePath = path.join(directory, entry.name)
      const relativePath = path.relative(root, absolutePath).split(path.sep).join("/")
      if (entry.isSymbolicLink()) {
        found.push({ relative_path: relativePath, kind: "SYMLINK" })
      } else if (entry.isDirectory()) {
        await visit(absolutePath)
      } else if (entry.isFile()) {
        found.push({ relative_path: relativePath, kind: "FILE" })
      }
    }
  }
  await visit(root)
  return found
}

async function reconcileRoots(repository, roots) {
  const records = await repository.listManagedFiles()
  const byKey = new Map(records.map((file) => [`${file.root_key}/${file.relative_path}`, file]))
  const issues = []
  let scanned = 0
  for (const [rootKey, rootPath] of roots) {
    const diskFiles = await scanRoot(rootPath)
    scanned += diskFiles.length
    for (const diskFile of diskFiles) {
      const key = `${rootKey}/${diskFile.relative_path}`
      const record = byKey.get(key)
      if (diskFile.kind !== "FILE") issues.push({ code: "SYMLINK_UNKNOWN", root_key: rootKey, path: diskFile.relative_path })
      else if (!record) issues.push({ code: "ORPHAN_UNKNOWN", root_key: rootKey, path: diskFile.relative_path })
      else if (record.shared) issues.push({ code: "SHARED_FILE", file_id: record.file_id, root_key: rootKey, path: diskFile.relative_path })
      else if (record.state === "DELETED") issues.push({ code: "DELETED_FILE_STILL_PRESENT", file_id: record.file_id, root_key: rootKey, path: diskFile.relative_path })
      else {
        const inspected = await inspectFile(roots, rootKey, path.join(rootPath, ...diskFile.relative_path.split("/")))
        if (inspected.sha256 !== record.sha256 || Number(inspected.byte_size) !== Number(record.byte_size)) {
          issues.push({ code: "FILE_INTEGRITY_MISMATCH", file_id: record.file_id, root_key: rootKey, path: diskFile.relative_path })
        }
        byKey.delete(key)
      }
    }
  }
  for (const file of byKey.values()) {
    if (file.state === "PENDING_DELETE" || file.state === "DELETED") continue
    issues.push({ code: "MANAGED_FILE_MISSING", file_id: file.file_id, root_key: file.root_key, path: file.relative_path })
  }
  const outbox = await repository.outboxCounts()
  return { roots_scanned: roots.size, files_scanned: scanned, issues, outbox }
}

async function assertZeroOldYearScan(repository, roots, schoolYearId) {
  const [scan, yearFiles] = await Promise.all([
    reconcileRoots(repository, roots),
    repository.listYearFiles(schoolYearId),
  ])
  const blockers = [...scan.issues]
  for (const file of yearFiles) {
    if (file.shared) blockers.push({ code: "SHARED_FILE", file_id: file.file_id })
    if (file.state !== "DELETED") blockers.push({ code: "OLD_YEAR_FILE_NOT_DELETED", file_id: file.file_id, state: file.state })
  }
  for (const [status, count] of Object.entries(scan.outbox)) {
    if (Number(count) > 0 && status !== "VERIFIED") blockers.push({ code: "OUTBOX_NOT_VERIFIED", status, count: Number(count) })
  }
  if (blockers.length) {
    const error = new Error(`Filesystem lifecycle verification blocked by ${blockers.length} item(s)`)
    error.code = "FILE_PURGE_NOT_VERIFIED"
    error.blockers = blockers
    throw error
  }
  return { verified: true, school_year_id: Number(schoolYearId), roots_scanned: scan.roots_scanned, files_scanned: scan.files_scanned }
}

class FileReconciliationRepository {
  constructor(pool) {
    this.pool = pool
  }

  async listManagedFiles() {
    const result = await this.pool.query(`SELECT file_id, root_key, relative_path, school_year_id, state, shared FROM school_year_managed_files`)
    return result.rows
  }

  async listYearFiles(schoolYearId) {
    const result = await this.pool.query(`SELECT file_id, root_key, relative_path, state, shared FROM school_year_managed_files WHERE school_year_id=$1`, [schoolYearId])
    return result.rows
  }

  async outboxCounts() {
    const result = await this.pool.query(`SELECT status, COUNT(*)::int AS count FROM school_year_file_outbox GROUP BY status`)
    return Object.fromEntries(result.rows.map((row) => [row.status, Number(row.count)]))
  }

  async cleanupVerifiedYear(schoolYearId) {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const remaining = await client.query(
        `SELECT f.file_id FROM school_year_managed_files f
         WHERE f.school_year_id=$1 AND (f.state <> 'DELETED' OR EXISTS (
           SELECT 1 FROM school_year_file_outbox o WHERE o.file_id=f.file_id AND o.status <> 'VERIFIED'
         )) FOR UPDATE OF f`,
        [schoolYearId],
      )
      if (remaining.rowCount) throw new Error("Cannot remove file registry rows before verification")
      await client.query(`DELETE FROM school_year_file_outbox WHERE file_id IN (SELECT file_id FROM school_year_managed_files WHERE school_year_id=$1)`, [schoolYearId])
      await client.query(`DELETE FROM school_year_managed_files WHERE school_year_id=$1 AND state='DELETED'`, [schoolYearId])
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }
}

module.exports = { scanRoot, reconcileRoots, assertZeroOldYearScan, FileReconciliationRepository }
