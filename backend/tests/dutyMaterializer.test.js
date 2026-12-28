const test = require("node:test")
const assert = require("node:assert/strict")
const { materializeDateWithClient } = require("../modules/duty/materializer")
const { isSchoolYearReadyForWrites } = require("../utils/schoolYearStartupGate")

function createClient({ assignments = [{ red_class: "10A", duty_class: "10B", red_class_id: 1, duty_class_id: 2 }], existing = [] } = {}) {
  const state = { sessions: [...existing], assignments }
  return {
    state,
    async query(sql, values) {
      if (sql.includes("JOIN months m")) return { rows: [{ id: values[0] }] }
      if (sql.includes("FROM schedule_assignments_for_date")) {
        return { rows: state.assignments.filter((a) => !values[2] || a.red_class === values[2]) }
      }
      if (sql.includes("INSERT INTO duty_sessions")) {
        const [weekId, date, redClass] = values
        if (state.sessions.some((s) => s.week_id === weekId && s.date === date && s.red_class === redClass)) return { rows: [] }
        const session = {
          id: state.sessions.length + 100,
          week_id: weekId,
          date,
          red_class: redClass,
          duty_class: values[3],
          status: "draft",
          school_year_id: values[5],
          red_class_id: values[6],
          duty_class_id: values[7],
          generation: values[8],
        }
        state.sessions.push(session)
        return { rows: [session] }
      }
      if (sql.includes("FROM duty_sessions WHERE week_id")) {
        const [weekId, date, redClass] = values
        return { rows: state.sessions.filter((s) => s.week_id === weekId && s.date === date && s.red_class === redClass).slice(0, 1) }
      }
      throw new Error(`Unexpected SQL: ${sql}`)
    },
  }
}

const envelope = { school_year_id: 8, generation: 12 }

test("GET, scheduler, backfill, online and offline concurrent producers share one idempotent materializer", async () => {
  const client = createClient()
  const producers = ["GET", "scheduler", "backfill", "online", "offline"]
  const results = await Promise.all(producers.map(() => materializeDateWithClient(client, { weekId: 31, date: "2026-12-28" }, envelope)))
  assert.equal(client.state.sessions.length, 1)
  assert.equal(results.reduce((sum, result) => sum + result.created, 0), 1)
  assert.ok(results.every((result) => result.sessions[0].school_year_id === 8 && result.sessions[0].generation === 12))
})

test("same class name resolving to a different immutable class ID is rejected", async () => {
  const client = createClient({ existing: [{ id: 4, week_id: 31, date: "2026-12-28", red_class: "10A", duty_class: "10B", school_year_id: 7, red_class_id: 91, duty_class_id: 92, generation: 11 }] })
  await assert.rejects(materializeDateWithClient(client, { weekId: 31, date: "2026-12-28" }, envelope), { code: "DUTY_SESSION_OWNERSHIP_CONFLICT" })
})

test("a session from a different generation cannot be reused", async () => {
  const client = createClient({ existing: [{ id: 4, week_id: 31, date: "2026-12-28", red_class: "10A", duty_class: "10B", school_year_id: 8, red_class_id: 1, duty_class_id: 2, generation: 11 }] })
  await assert.rejects(materializeDateWithClient(client, { weekId: 31, date: "2026-12-28" }, envelope), { code: "DUTY_SESSION_OWNERSHIP_CONFLICT" })
})

test("startup does not seed or arm writers while lifecycle is under maintenance", () => {
  assert.equal(isSchoolYearReadyForWrites({ state: "ACTIVE", maintenance: true }), false)
  assert.equal(isSchoolYearReadyForWrites({ state: "INITIALIZING", maintenance: true }), false)
  assert.equal(isSchoolYearReadyForWrites({ state: "ACTIVE", maintenance: false }), true)
})
