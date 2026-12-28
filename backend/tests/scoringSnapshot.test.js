const test = require("node:test")
const assert = require("node:assert/strict")
const { loadCurrentScoringRules } = require("../modules/school-year-lifecycle/scoringSnapshot")

test("uses the active year's score values over live rule values", async () => {
  const database = {
    async query(sql) {
      if (sql.includes("FROM school_year_lifecycle")) {
        return { rows: [{ state: "ACTIVE", maintenance: false, active_school_year_id: 17 }] }
      }
      if (sql.includes("FROM school_year_scoring_snapshots")) {
        return { rows: [{ rules_json: [{ rule_code: "LATE", score_delta: -8, name: "Late (snapshot)" }] }] }
      }
      return { rows: [{ id: 4, rule_code: "LATE", category: "Attendance", name: "Late", score_delta: -5, is_active: 1 }] }
    },
  }

  const rules = await loadCurrentScoringRules(database)
  assert.deepEqual(rules, [{
    id: 4,
    rule_code: "LATE",
    category: "Attendance",
    name: "Late (snapshot)",
    score_delta: -8,
    is_active: 1,
  }])
})

test("fails closed when the active school year has no scoring snapshot", async () => {
  const database = {
    async query(sql) {
      if (sql.includes("FROM school_year_lifecycle")) {
        return { rows: [{ state: "ACTIVE", maintenance: false, active_school_year_id: 17 }] }
      }
      return { rows: [] }
    },
  }

  await assert.rejects(loadCurrentScoringRules(database), { code: "SCORING_SNAPSHOT_MISSING", status: 503 })
})
