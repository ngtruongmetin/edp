const test = require("node:test")
const assert = require("node:assert/strict")
const { importBootstrap, manifestDigest, validateManifest } = require("../modules/school-year-lifecycle/bootstrap")

function makeManifest(overrides = {}) {
  const manifest = {
    version: 1,
    school_year_id: 44,
    batch_id: "seed-2027-a",
    classes: [{ key: "10a1", name: "10A1", grade: 10 }, { key: "10a2", name: "10A2", grade: 10 }],
    roster: [{ account_id: 8, class_key: "10a1" }],
    assignments: [{ week_id: 91, effective_date: "2027-08-16", red_class_key: "10a1", duty_class_key: "10a2" }],
    permissions: [{ class_key: "10a1", role: "gvcn", allowed: true }],
    scoring: { version: "discipline-2027.1", rules: [{ code: "late", score_delta: -2 }] },
    ...overrides,
  }
  manifest.digest = manifestDigest(manifest)
  return manifest
}

test("rejects manifest digest drift before repository access", async () => {
  const manifest = makeManifest()
  manifest.scoring.rules[0].score_delta = -3
  await assert.rejects(importBootstrap({ importBatch: async () => assert.fail("repository should not run") }, manifest), (error) => error.code === "MANIFEST_INVALID")
})

test("same batch retry is delegated as an idempotent replay", async () => {
  const manifest = makeManifest()
  let calls = 0
  const repository = { importBatch: async () => ({ replayed: ++calls > 1, status: "COMPLETE" }) }
  assert.deepEqual(await importBootstrap(repository, manifest), { replayed: false, status: "COMPLETE" })
  assert.deepEqual(await importBootstrap(repository, manifest), { replayed: true, status: "COMPLETE" })
  assert.equal(calls, 2)
})

test("concurrent same batch requests both validate and reach the repository", async () => {
  const manifest = makeManifest()
  let active = 0
  let maximum = 0
  let complete = false
  const repository = {
    async importBatch() {
      active += 1
      maximum = Math.max(maximum, active)
      await new Promise((resolve) => setTimeout(resolve, 5))
      const replayed = complete
      complete = true
      active -= 1
      return { replayed }
    },
  }
  const results = await Promise.all([importBootstrap(repository, manifest), importBootstrap(repository, manifest)])
  assert.equal(maximum, 2)
  assert.equal(results.length, 2)
})

test("rejects duplicate names within a year while distinct years remain valid", () => {
  const sameYear = makeManifest({ classes: [{ key: "a", name: "10A1" }, { key: "b", name: " 10a1 " }] })
  assert.equal(validateManifest(sameYear).valid, false)
  const firstYear = makeManifest()
  const nextYear = makeManifest({ school_year_id: 45, batch_id: "seed-2028-a" })
  assert.equal(validateManifest(firstYear).valid, true)
  assert.equal(validateManifest(nextYear).valid, true)
})

test("roster mapping is explicit and preserves account identity by account ID", () => {
  const manifest = makeManifest({ roster: [{ account_id: 8, class_key: "10a2" }] })
  assert.equal(validateManifest(manifest).valid, true)
  assert.equal(manifest.roster[0].account_id, 8)
  assert.equal(validateManifest(makeManifest({ roster: [{ account_id: 8, class_key: "10A1" }] })).valid, false)
})

test("scoring changes invalidate the digest and empty permissions or schedule fail validation", () => {
  const changed = makeManifest()
  changed.scoring.rules.push({ code: "absent", score_delta: -4 })
  assert.equal(validateManifest(changed).valid, false)
  assert.equal(validateManifest(makeManifest({ permissions: [] })).valid, false)
  assert.equal(validateManifest(makeManifest({ assignments: [] })).valid, false)
})
