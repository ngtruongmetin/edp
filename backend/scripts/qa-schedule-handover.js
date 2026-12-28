// Run only against a disposable test database and a backend connected to it.
const assert = require("node:assert/strict")
const crypto = require("node:crypto")
const fs = require("node:fs")
const path = require("node:path")
const { execFileSync } = require("node:child_process")
const bcrypt = require("bcrypt")
const { pool } = require("../config/database")
const time = require("../utils/time")

if (!String(process.env.DB_NAME || "").includes("test")) throw new Error("Use a disposable test database")
const baseUrl = process.env.QA_BASE_URL || "http://127.0.0.1:3307"
const dateOffset = (date, days) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86400000).toISOString().slice(0, 10)
const fixture = { classIds: [], weekIds: [], adminId: null, ruleId: null, cookies: [] }
const workbookPath = path.join(__dirname, "../sheets/accounts_passwords.xlsx")
const workbookHash = () => crypto.createHash("sha256").update(fs.readFileSync(workbookPath)).digest("hex")
const initialWorkbookHash = workbookHash()
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6WQAAAABJRU5ErkJggg==", "base64")

async function cleanup() {
  const images = (await pool.query(`SELECT image.file_path FROM duty_evidence_images image JOIN duty_sessions s ON s.id=image.session_id WHERE s.week_id=ANY($1::int[])`, [fixture.weekIds])).rows
  for (const image of images) fs.rmSync(path.join(__dirname, "../assets/duty-evidences", path.basename(image.file_path)), { force: true })
  await pool.query(`DELETE FROM schedule_weeks WHERE id=ANY($1::int[])`, [fixture.weekIds])
  await pool.query(`DELETE FROM classes WHERE id=ANY($1::int[])`, [fixture.classIds])
  if (fixture.ruleId) await pool.query(`DELETE FROM rules WHERE id=$1`, [fixture.ruleId])
  if (fixture.adminId) await pool.query(`DELETE FROM admins WHERE id=$1`, [fixture.adminId])
  assert.equal(workbookHash(), initialWorkbookHash, "QA must never rewrite the tracked account workbook")
}

function client() {
  let cookie = ""
  return async (method, path, body, expected = 200) => {
    const response = await fetch(baseUrl + path, {
      method,
      headers: { ...(cookie ? { Cookie: cookie } : {}), ...(body && !(body instanceof FormData) ? { "Content-Type": "application/json" } : {}) },
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    })
    if (response.headers.get("set-cookie")) cookie = response.headers.get("set-cookie").split(";")[0]
    const result = response.headers.get("content-type")?.includes("application/json") ? await response.json() : Buffer.from(await response.arrayBuffer())
    assert.equal(response.status, expected, `${method} ${path}: ${JSON.stringify(result)}`)
    return result
  }
}

async function main() {
  const today = time.today(), yesterday = dateOffset(today, -1), tomorrow = dateOffset(today, 1)
  const suffix = String(Date.now()).slice(-8)
  const [a, b, c, d, e, f, outsider] = [1, 2, 3, 4, 5, 6, 7].map((x) => `10A${suffix}${x}`)
  const hash = await bcrypt.hash("qa-handover-password", 10)
  fixture.adminId = (await pool.query(`INSERT INTO admins(username, password) VALUES($1, $2) RETURNING id`, [`qa-${suffix}`, hash])).rows[0].id
  fixture.ruleId = (await pool.query(`INSERT INTO rules(rule_code,category,name,score_delta,is_active) VALUES($1,'QA','QA handover',-2,1) RETURNING id`, [`QA_HANDOVER_${suffix}`])).rows[0].id
  for (const name of [a, b, c, d, e, f, outsider]) {
    const created = await pool.query(`INSERT INTO classes(name, grade, is_active) VALUES($1, 10, 1) RETURNING id`, [name])
    fixture.classIds.push(created.rows[0].id)
    await pool.query(`INSERT INTO accounts(class_id, password_codo, password_gvcn, password_ban_can_su, password_changed_codo) VALUES($1, $2, $2, $2, 1)`, [created.rows[0].id, hash])
  }
  const month = (await pool.query(`SELECT id FROM months ORDER BY id LIMIT 1`)).rows[0]
  const week = (await pool.query(`INSERT INTO schedule_weeks(month_id,week_number,start_date,end_date,status) VALUES($1,$2,$3,$4,'not_summarized') RETURNING id`, [month.id, Number(suffix), yesterday, dateOffset(today, 3)])).rows[0].id
  fixture.weekIds.push(week)
  await pool.query(`INSERT INTO schedule_assignments(week_id,red_class,duty_class) VALUES($1,$2,$3),($1,$4,$5)`, [week, a, b, d, e])
  const oldSession = (await pool.query(`INSERT INTO duty_sessions(week_id,date,red_class,duty_class,status,created_at) VALUES($1,$2,$3,$4,'draft',$5) RETURNING id`, [week, yesterday, a, b, time.now()])).rows[0].id
  const oldSessionRow = (await pool.query(`SELECT * FROM duty_sessions WHERE id=$1`, [oldSession])).rows[0]
  const oldScheduleRows = (await pool.query(`SELECT * FROM schedule_assignments WHERE week_id=$1 ORDER BY id`, [week])).rows
  const schema = fs.readFileSync(path.join(__dirname, "../sql/schema.postgresql.sql"), "utf8")
  await pool.query(schema)
  await pool.query(schema)
  assert.deepEqual((await pool.query(`SELECT * FROM duty_sessions WHERE id=$1`, [oldSession])).rows[0], oldSessionRow, "Repeated additive schema migration preserves existing session data")
  assert.deepEqual((await pool.query(`SELECT * FROM schedule_assignments WHERE week_id=$1 ORDER BY id`, [week])).rows, oldScheduleRows, "Migration preserves legacy schedules")
  await pool.query(`INSERT INTO duty_revision_logs(session_id,action,created_at,actor_role,metadata) VALUES($1,'edit:add_violation',$2,'co_do','{}')`, [oldSession, time.now()])
  const admin = client(), owner = client(), replacement = client(), stranger = client()
  await admin("POST", "/api/auth/admin/login", { username: `qa-${suffix}`, password: "qa-handover-password" })
  for (const [request, name] of [[owner, a], [replacement, c], [stranger, outsider]]) await request("POST", "/api/auth/login", { role: "co_do", class_name: name, password: "qa-handover-password" })
  const repairWeek = (await pool.query(
    `INSERT INTO schedule_weeks(month_id,week_number,start_date,end_date,status) VALUES($1,$2,$3,$4,'not_summarized') RETURNING id`,
    [month.id, Number(suffix) + 3, today, dateOffset(today, 2)],
  )).rows[0].id
  fixture.weekIds.push(repairWeek)
  const legacyRepairWeek = (await pool.query(
    `INSERT INTO schedule_weeks(month_id,week_number,start_date,end_date,status) VALUES($1,$2,$3,$4,'not_summarized') RETURNING id`,
    [month.id, Number(suffix) + 4, today, dateOffset(today, 2)],
  )).rows[0].id
  fixture.weekIds.push(legacyRepairWeek)
  await pool.query(`INSERT INTO schedule_assignments(week_id,red_class,duty_class) VALUES($1,$2,$3)`, [legacyRepairWeek, a, b])
  await owner("GET", `/api/duty/co_do/week/${legacyRepairWeek}`)
  let legacySessions = []
  for (let attempt = 0; attempt < 20; attempt += 1) {
    legacySessions = (await pool.query(`SELECT red_class,duty_class FROM duty_sessions WHERE week_id=$1 AND date=$2 ORDER BY red_class`, [legacyRepairWeek, today])).rows
    if (legacySessions.length === 1) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.deepEqual(legacySessions, [{ red_class: a, duty_class: b }], "Weeks without schedule history should use their base assignments")
  await pool.query(`INSERT INTO schedule_assignments(week_id,red_class,duty_class) VALUES($1,$2,$3),($1,$4,$5)`, [repairWeek, a, b, d, e])
  await pool.query(
    `INSERT INTO schedule_assignment_versions(week_id,effective_date,assignments,previous_assignments,actor,created_at)
     VALUES($1,$2,$3::jsonb,$4::jsonb,'qa',$5)`,
    [repairWeek, tomorrow, JSON.stringify([{ red_class: c, duty_class: b }, { red_class: a, duty_class: f }, { red_class: d, duty_class: e }]), JSON.stringify([{ red_class: a, duty_class: b }, { red_class: d, duty_class: e }]), time.now()],
  )
  await owner("GET", `/api/duty/co_do/week/${repairWeek}`)
  let repairedSessions = []
  for (let attempt = 0; attempt < 20; attempt += 1) {
    repairedSessions = (await pool.query(`SELECT red_class,duty_class FROM duty_sessions WHERE week_id=$1 AND date=$2 ORDER BY red_class`, [repairWeek, today])).rows
    if (repairedSessions.length === 3) break
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  assert.deepEqual(repairedSessions, [
    { red_class: a, duty_class: f },
    { red_class: c, duty_class: b },
    { red_class: d, duty_class: e },
  ], "Missing sessions should use the newest schedule version even when it starts tomorrow")
  await owner("GET", `/api/duty/co_do/week/${repairWeek}`)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM duty_sessions WHERE week_id=$1 AND date=$2`, [repairWeek, today])).rows[0].count, 3, "Repair stays idempotent")
  const promoted = await admin("POST", "/api/schedule/save", {
    week_id: repairWeek,
    assignments: [{ red_class: c, duty_class: b }, { red_class: a, duty_class: f }, { red_class: d, duty_class: e }],
    expected_assignments: [{ red_class: c, duty_class: b }, { red_class: a, duty_class: f }, { red_class: d, duty_class: e }],
  })
  assert.equal(promoted.effective_date, today, "A pending next-day schedule should become effective today")
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM schedule_assignment_versions WHERE week_id=$1 AND effective_date>$2`, [repairWeek, today])).rows[0].count, 0)
  await admin("POST", "/api/schedule/save", {
    week_id: repairWeek,
    assignments: [{ red_class: a, duty_class: b }, { red_class: c, duty_class: b }, { red_class: d, duty_class: e }],
    expected_assignments: [{ red_class: c, duty_class: b }, { red_class: a, duty_class: f }, { red_class: d, duty_class: e }],
  }, 409)
  const next = [{ red_class: c, duty_class: b }, { red_class: a, duty_class: f }, { red_class: d, duty_class: e }]
  const saved = await admin("POST", "/api/schedule/save", { week_id: week, assignments: next })
  assert.equal(saved.effective_date, today)
  const updateWeek = { week_id: week, start_date: yesterday, end_date: dateOffset(today, 3), month_id: month.id, week_number: Number(suffix) }
  await admin("POST", "/api/schedule/update-week", { ...updateWeek, start_date: today }, 409)
  await admin("POST", "/api/schedule/update-week", { ...updateWeek, start_datetime: `${yesterday} 01:00:00` }, 409)
  await admin("POST", "/api/schedule/update-week", updateWeek)
  await admin("DELETE", `/api/schedule/week/${week}`, undefined, 409)
  const deletionWeek = (await pool.query(
    `INSERT INTO schedule_weeks(month_id,week_number,start_date,end_date,status) VALUES($1,$2,$3,$4,'not_summarized') RETURNING id`,
    [month.id, Number(suffix) + 2, tomorrow, dateOffset(today, 7)],
  )).rows[0].id
  fixture.weekIds.push(deletionWeek)
  const deletionSession = (await pool.query(
    `INSERT INTO duty_sessions(week_id,date,red_class,duty_class,status,created_at) VALUES($1,$2,$3,$4,'draft',$5) RETURNING id`,
    [deletionWeek, tomorrow, a, b, time.now()],
  )).rows[0].id
  const passwordRequired = await admin("DELETE", `/api/schedule/week/${deletionWeek}`, undefined, 409)
  assert.equal(passwordRequired.code, "WEEK_HAS_SESSIONS")
  await admin("DELETE", `/api/schedule/week/${deletionWeek}`, { admin_password: "wrong-password" }, 403)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM schedule_weeks WHERE id=$1`, [deletionWeek])).rows[0].count, 1)
  await admin("DELETE", `/api/schedule/week/${deletionWeek}`, { admin_password: "qa-handover-password" })
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM schedule_weeks WHERE id=$1`, [deletionWeek])).rows[0].count, 0)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM duty_sessions WHERE id=$1`, [deletionSession])).rows[0].count, 0)
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: [null] }, 400)
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: [{ red_class: a }] }, 400)
  const classId = (await pool.query(`SELECT id FROM classes WHERE name=$1`, [c])).rows[0].id
  await admin("DELETE", `/api/classes/${classId}`, undefined, 409)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM classes WHERE id=$1`, [classId])).rows[0].count, 1)
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: next, expected_assignments: [{ red_class: a, duty_class: b }, { red_class: d, duty_class: e }] }, 409)
  const oldAssignments = await pool.query(`SELECT * FROM schedule_assignments_for_date($1,$2) ORDER BY red_class`, [week, today])
  assert(oldAssignments.rows.some((row) => row.red_class === a && row.duty_class === f))
  assert(oldAssignments.rows.some((row) => row.red_class === c && row.duty_class === b))
  const newAssignments = await pool.query(`SELECT * FROM schedule_assignments_for_date($1,$2) ORDER BY red_class`, [week, tomorrow])
  assert(newAssignments.rows.some((row) => row.red_class === c && row.duty_class === b))
  assert(newAssignments.rows.some((row) => row.red_class === a && row.duty_class === f))
  const alternate = [{ red_class: outsider, duty_class: b }, { red_class: a, duty_class: f }, { red_class: d, duty_class: e }]
  assert.equal((await admin("POST", "/api/schedule/save", { week_id: week, assignments: alternate })).effective_date, today)
  assert((await pool.query(`SELECT * FROM schedule_assignments_for_date($1,$2)`, [week, tomorrow])).rows.some((row) => row.red_class === outsider && row.duty_class === b))
  assert.equal((await admin("POST", "/api/schedule/save", { week_id: week, assignments: next })).effective_date, today)
  const noChange = await admin("POST", "/api/schedule/save", { week_id: week, assignments: next })
  assert.equal(noChange.effective_date, null)
  await pool.query(`UPDATE classes SET is_active=0 WHERE name=$1`, [e])
  assert.equal((await admin("POST", "/api/schedule/save", { week_id: week, assignments: alternate })).effective_date, today)
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: [{ red_class: a, duty_class: e }] }, 400)
  await pool.query(`UPDATE classes SET is_active=1 WHERE name=$1`, [e])
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: next })
  const competing = await Promise.allSettled([
    admin("POST", "/api/schedule/save", { week_id: week, assignments: alternate, expected_assignments: next }),
    admin("POST", "/api/schedule/save", { week_id: week, assignments: alternate, expected_assignments: next }),
  ])
  assert.equal(competing.filter((item) => item.status === "fulfilled").length, 1, "Exactly one concurrent save should succeed")
  assert.equal(competing.filter((item) => item.status === "rejected" && String(item.reason).includes("409")).length, 1, "Stale concurrent save should conflict")
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: next, expected_assignments: alternate })
  const nextWeek = await admin("POST", "/api/schedule/create-week", {
    week_number: Number(suffix) + 1, month_id: month.id,
    start_date: dateOffset(today, 4), end_date: dateOffset(today, 10),
  })
  fixture.weekIds.push(nextWeek.week_id)
  const copied = await pool.query(`SELECT red_class,duty_class FROM schedule_assignments WHERE week_id=$1`, [nextWeek.week_id])
  assert(copied.rows.some((row) => row.red_class === c && row.duty_class === b), "Next week should copy the final assignment")
  assert(!copied.rows.some((row) => row.red_class === a && row.duty_class === b), "Next week must not copy the original assignment")
  await admin("POST", "/api/schedule/save", { week_id: nextWeek.week_id, assignments: [] })
  assert.deepEqual((await pool.query(`SELECT * FROM schedule_assignments_for_date($1,$2)`, [nextWeek.week_id, dateOffset(today, 4)])).rows, [], "Empty schedule versions remove all assignments without falling back to legacy rows")
  const baselineCount = (await pool.query(`SELECT count(*)::int AS count FROM schedule_assignments WHERE week_id=$1`, [nextWeek.week_id])).rows[0].count
  await pool.query(schema)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM schedule_assignments WHERE week_id=$1`, [nextWeek.week_id])).rows[0].count, baselineCount)
  assert.deepEqual((await pool.query(`SELECT * FROM schedule_assignments_for_date($1,$2)`, [nextWeek.week_id, dateOffset(today, 4)])).rows, [])
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: [{ red_class: c, duty_class: b }, { red_class: d, duty_class: b }] }, 400)
  const history = (await admin("GET", `/api/schedule/week/${week}`)).history
  assert(history.length >= 7)
  assert(history.some((entry) => entry.previous_assignments.some((row) => row.red_class === outsider && row.duty_class === b)))
  const publicSchedule = await admin("GET", "/api/schedule/all")
  assert.equal(publicSchedule.weeks.find((item) => item.id === week).assignments.some((item) => item.red_class === a && item.duty_class === f), true)
  assert(publicSchedule.weeks.find((item) => item.id === week).initial_assignments.some((row) => row.red_class === a && row.duty_class === b))
  await replacement("GET", `/api/duty/my/session/${oldSession}`, undefined, 404)
  assert(!(await replacement("GET", `/api/duty/sessions?red_class=${a}`)).some((row) => row.id === oldSession), "Future replacement cannot read old sessions before effective day")
  assert.equal((await owner("GET", `/api/duty/my/session/${oldSession}`)).session.red_class, a)
  // Simulate the next school day in this disposable database.
  await pool.query(`UPDATE schedule_assignment_versions SET effective_date=$1 WHERE week_id=$2`, [today, week])
  const detail = await replacement("GET", `/api/duty/my/session/${oldSession}`)
  assert.equal(detail.session.red_class, a)
  assert.equal(detail.revisions.length, 1)
  assert.equal((await owner("GET", `/api/duty/my/session/${oldSession}`)).session.duty_class, b)
  assert((await replacement("GET", `/api/duty/co_do/week/${week}`)).sessions.some((row) => row.id === oldSession))
  await stranger("GET", `/api/duty/my/session/${oldSession}`, undefined, 404)
  assert((await replacement("GET", `/api/duty/sessions?red_class=${a}`)).some((row) => row.id === oldSession))
  assert(!(await stranger("GET", `/api/duty/sessions?red_class=${a}`)).some((row) => row.id === oldSession), "Legacy list endpoint must enforce handover read permissions")
  const targetTeacher = client(), targetCommittee = client()
  for (const [request, role] of [[targetTeacher, "gvcn"], [targetCommittee, "ban_can_su"]]) await request("POST", "/api/auth/login", { role, class_name: b, password: "qa-handover-password" })
  assert.equal((await targetTeacher("GET", `/api/duty/gvcn/session/${oldSession}`)).session.red_class, a)
  assert.equal((await targetCommittee("GET", `/api/duty/ban_can_su/session/${oldSession}`)).session.red_class, a)
  assert((await targetTeacher("GET", `/api/duty/sessions?red_class=${a}`)).every((row) => row.duty_class === b))
  await replacement("POST", "/api/duty/violation", { session_id: oldSession, rule_id: 1, quantity: 1, note: "test" }, 404)
  const added = await owner("POST", "/api/duty/violation", { session_id: oldSession, rule_id: fixture.ruleId, quantity: 1, note: "QA old owner after handover" })
  await replacement("PUT", `/api/duty/violation/${added.id}`, { rule_id: fixture.ruleId, quantity: 2, note: "must not change" }, 404)
  await replacement("DELETE", `/api/duty/violation/${added.id}`, undefined, 404)
  await owner("PUT", `/api/duty/violation/${added.id}`, { rule_id: fixture.ruleId, quantity: 2, note: "QA owner update" })
  const revised = await replacement("GET", `/api/duty/my/session/${oldSession}`)
  assert.equal(revised.violations.find((item) => item.id === added.id).quantity, 2)
  assert(revised.revisions.some((item) => item.metadata?.actor_name === a && item.action === "edit:update_violation"), "History must identify the old owning class after handover")
  await owner("DELETE", `/api/duty/violation/${added.id}`)
  assert.equal((await owner("GET", `/api/ai/codo/context/${oldSession}`)).targetClass.name, b, "AI on old own session uses historical duty class")
  await replacement("GET", `/api/ai/codo/context/${oldSession}`, undefined, 404)
  await owner("PUT", `/api/ai/codo/history/${oldSession}`, { history: { messages: [] } })
  await replacement("PUT", `/api/ai/codo/history/${oldSession}`, { history: { messages: ["not permitted"] } }, 404)
  await replacement("DELETE", `/api/ai/codo/history/${oldSession}`, undefined, 404)
  await replacement("GET", `/api/duty/session/${oldSession}/evidences`)
  await stranger("GET", `/api/duty/session/${oldSession}/evidences`, undefined, 404)
  const image = new FormData()
  image.append("files", new Blob([Buffer.from("89504e470d0a1a0a", "hex")], { type: "image/png" }), "test.png")
  await replacement("POST", `/api/duty/session/${oldSession}/evidences`, image, 404)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM duty_evidence_images WHERE session_id=$1`, [oldSession])).rows[0].count, 0)
  const ownerImage = new FormData()
  ownerImage.append("files", new Blob([png], { type: "image/png" }), "qa-handover.png")
  const upload = await owner("POST", `/api/duty/session/${oldSession}/evidences`, ownerImage, 201)
  const evidence = upload.images[0]
  assert((await replacement("GET", `/api/duty/session/${oldSession}/evidences`)).images.some((item) => item.id === evidence.id))
  for (const request of [owner, replacement, admin]) assert.deepEqual(await request("GET", evidence.url), png, "Authorized viewer must receive the real evidence bytes")
  await stranger("GET", evidence.url, undefined, 403)
  await replacement("DELETE", `/api/duty/evidence/${evidence.id}`, undefined, 404)
  await owner("DELETE", `/api/duty/evidence/${evidence.id}`)
  const online = await replacement("POST", "/api/duty/create", {})
  const created = (await pool.query(`SELECT red_class,duty_class FROM duty_sessions WHERE id=$1`, [online.session_id])).rows[0]
  assert.deepEqual(created, { red_class: c, duty_class: b })
  const currentDetail = await replacement("GET", "/api/duty/current")
  assert.equal(currentDetail.session.id, online.session_id)
  assert.equal(currentDetail.session.duty_class, b)
  const payload = { client_id: crypto.randomUUID(), date: yesterday, duty_class: b, created_at: new Date().toISOString() }
  const offline = await owner("POST", "/api/duty/offline/sessions", payload)
  assert.equal(offline.session_id, oldSession)
  await owner("POST", "/api/duty/offline/sessions", { ...payload, client_id: crypto.randomUUID(), duty_class: f }, 409)
  await owner("POST", "/api/duty/offline/sessions", { ...payload, client_id: crypto.randomUUID(), date: tomorrow }, 400)
  await owner("POST", "/api/duty/offline/sessions", { client_id: crypto.randomUUID(), date: yesterday }, 409)
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: next.concat({ red_class: outsider, duty_class: b }) }, 400)
  const versionCount = (await pool.query(`SELECT count(*)::int AS count FROM schedule_assignment_versions WHERE week_id=$1`, [week])).rows[0].count
  const future = (await pool.query(`INSERT INTO duty_sessions(week_id,date,red_class,duty_class,status,created_at) VALUES($1,$2,$3,$4,'draft',$5) RETURNING id`, [week, tomorrow, c, b, time.now()])).rows[0].id
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: alternate }, 409)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM schedule_assignment_versions WHERE week_id=$1`, [week])).rows[0].count, versionCount)
  assert.equal((await pool.query(`SELECT duty_class FROM duty_sessions WHERE id=$1`, [future])).rows[0].duty_class, b)
  const beforeLocked = (await pool.query(`SELECT count(*)::int AS count FROM schedule_assignment_versions WHERE week_id=$1`, [week])).rows[0].count
  await pool.query(`INSERT INTO week_closings(week_id,closed_at) VALUES($1,$2)`, [week, time.now()])
  await admin("POST", "/api/schedule/save", { week_id: week, assignments: next }, 403)
  assert.equal((await pool.query(`SELECT count(*)::int AS count FROM schedule_assignment_versions WHERE week_id=$1`, [week])).rows[0].count, beforeLocked)
  console.log("Schedule handover integration checks passed")
}

main().finally(async () => {
  try { await cleanup() } finally { await pool.end() }
}).catch((error) => { console.error(error); process.exitCode = 1 })
