const test = require("node:test")
const assert = require("node:assert/strict")
const express = require("express")
const { createLifecycleRouter, lifecycleGate } = require("../modules/school-year-lifecycle/routes")
const { manifestDigest } = require("../modules/school-year-lifecycle/bootstrap")

async function startTestServer() {
  const calls = []
  const pool = {
    async query(sql, values = []) {
      calls.push({ sql, values })
      if (sql.includes("FROM school_year_lifecycle WHERE singleton_id=1")) {
        return { rowCount: 1, rows: [{ state: "UNINITIALIZED", active_school_year_id: null, generation: "0", maintenance: true, current_operation_id: null }] }
      }
      if (sql.startsWith("SELECT id FROM school_years")) return { rowCount: 1, rows: [{ id: Number(values[0]) }] }
      return { rowCount: 0, rows: [] }
    },
    async connect() { throw new Error("DB connection should not be acquired by blocked requests") },
  }
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    const role = req.headers["x-test-role"]
    req.session = role ? { user: { role } } : {}
    next()
  })
  app.use("/api/school-year-lifecycle", createLifecycleRouter({ pool, env: {} }))
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener))
  })
  const origin = `http://127.0.0.1:${server.address().port}`
  return { server, origin, calls }
}

test("lifecycle routes require an admin session and return current status without old-year details", async (t) => {
  const { server, origin } = await startTestServer()
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const anonymous = await fetch(`${origin}/api/school-year-lifecycle/status`)
  assert.equal(anonymous.status, 401)
  const nonAdmin = await fetch(`${origin}/api/school-year-lifecycle/status`, { headers: { "x-test-role": "gvcn" } })
  assert.equal(nonAdmin.status, 403)
  const admin = await fetch(`${origin}/api/school-year-lifecycle/status`, { headers: { "x-test-role": "admin" } })
  assert.equal(admin.status, 200)
  const body = await admin.json()
  assert.equal(body.g1.status, "BLOCKED")
  assert.equal(body.gate.can_reset, false)
  assert.deepEqual(body.connected_clients, [])
})

test("mutation endpoints fail closed on G1 and never acquire a DB transaction", async (t) => {
  const { server, origin, calls } = await startTestServer()
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const adminHeaders = { "content-type": "application/json", "x-test-role": "admin" }
  const endpoints = [
    ["/maintenance", { operation_id: "maintenance-op" }],
    ["/resets", { operation_id: "reset-op", school_year_id: 88 }],
    ["/operations/reset-op/resume", {}],
  ]
  for (const [path, body] of endpoints) {
    const response = await fetch(`${origin}/api/school-year-lifecycle${path}`, { method: "POST", headers: adminHeaders, body: JSON.stringify(body) })
    assert.equal(response.status, 409)
    assert.equal((await response.json()).error, "G1_BLOCKED")
  }
  const manifest = { version: 1, school_year_id: 88, batch_id: "b1", classes: [{ key: "c", name: "10A1" }], roster: [{ account_id: 4, class_key: "c" }], assignments: [{ week_id: 1, effective_date: "2027-08-01", red_class_key: "c", duty_class_key: "c" }], permissions: [{ class_key: "c", role: "gvcn", allowed: true }], scoring: { version: "v1", rules: [] } }
  manifest.digest = manifestDigest(manifest)
  const seed = await fetch(`${origin}/api/school-year-lifecycle/bootstrap`, { method: "POST", headers: adminHeaders, body: JSON.stringify({ manifest }) })
  assert.equal(seed.status, 409)
  assert.equal((await seed.json()).error, "G1_BLOCKED")
  assert.equal(calls.some(({ sql }) => /\b(BEGIN|INSERT|UPDATE|DELETE)\b/i.test(sql)), false)
})

test("manifest validate returns digest and G1 blocker without mutation", async (t) => {
  const { server, origin, calls } = await startTestServer()
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const manifest = { version: 1, school_year_id: 88, batch_id: "b1", classes: [{ key: "c", name: "10A1" }], roster: [{ account_id: 4, class_key: "c" }], assignments: [{ week_id: 1, effective_date: "2027-08-01", red_class_key: "c", duty_class_key: "c" }], permissions: [{ class_key: "c", role: "gvcn", allowed: true }], scoring: { version: "v1", rules: [] } }
  manifest.digest = manifestDigest(manifest)
  const response = await fetch(`${origin}/api/school-year-lifecycle/bootstrap/validate`, { method: "POST", headers: { "content-type": "application/json", "x-test-role": "admin" }, body: JSON.stringify({ manifest }) })
  const body = await response.json()
  assert.equal(response.status, 200)
  assert.equal(body.valid, false)
  assert.equal(body.digest, manifest.digest)
  assert.ok(body.blockers.includes("G1_BLOCKED"))
  assert.equal(calls.length, 0)
})

test("environment claims cannot clear G1 without verified deployment inventory evidence", () => {
  const gate = lifecycleGate({
    SCHOOL_YEAR_DEPLOYED_INVENTORY_VERIFIED: "true",
    SCHOOL_YEAR_BACKUP_RESTORE_PROOF_ID: "test-proof",
    SCHOOL_YEAR_BACKUP_RESTORE_VERIFIED: "true",
  })
  assert.equal(gate.ready, false)
  assert.ok(gate.blockers.includes("G1_BLOCKED"))
})
