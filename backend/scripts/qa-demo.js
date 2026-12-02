const assert = require("node:assert/strict")
const { pool } = require("../config/database")
const base = "http://127.0.0.1:3000"

async function main() {
  if (process.env.DEMO_MODE !== "true" || process.env.DB_NAME !== "edp_demo") throw new Error("Demo environment required")
  for (const [role, className, password] of ["10A1", "10A2"].flatMap(name => [["gvcn", name, `Gvcn${name.toLowerCase()}`], ["ban_can_su", name, `Bcs${name.toLowerCase()}`], ["co_do", name, `Cd${name.toLowerCase()}`]])) {
    const login = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-proto": "https" }, body: JSON.stringify({ role, class_name: className, password }) })
    assert.equal(login.status, 200, `${role} login`)
    const cookie = login.headers.get("set-cookie").split(";")[0]
    const request = (url, options = {}) => fetch(base + url, { ...options, headers: { cookie, "content-type": "application/json", ...(options.headers || {}) } })
    const me = await request("/api/auth/me")
    assert.equal((await me.json()).role, role)
    const path = role === "co_do" ? "/api/duty/co_do/weeks" : `/api/duty/${role}/period-tree`
    assert.equal((await request(path)).status, 200, `${role} dashboard`)
    assert.equal((await request("/api/account/change-password", { method: "POST", body: "{}" })).status, 403)
    assert.equal((await request("/api/passkeys/register/options", { method: "POST", body: "{}" })).status, 403)
    console.log(`${role}: login, dashboard and credential restrictions passed`)
  }
  const counts = await pool.query("SELECT (SELECT count(*) FROM rules) AS rules, (SELECT count(*) FROM schedule_assignments) AS assignments, (SELECT count(*) FROM duty_sessions) AS sessions")
  assert.equal(Number(counts.rows[0].rules), 5)
  assert.ok(Number(counts.rows[0].assignments) >= 2)
  assert.ok(Number(counts.rows[0].sessions) >= 2)
  console.log("Demo sample rules, schedule and duty sessions exist")
}
main().catch(err => { console.error(err); process.exitCode = 1 }).finally(() => pool.end())
