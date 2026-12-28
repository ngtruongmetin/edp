class ScoringSnapshotError extends Error {
  constructor(code, message) {
    super(message)
    this.name = "ScoringSnapshotError"
    this.code = code
    this.status = 503
  }
}

async function loadCurrentScoringRules(database) {
  const lifecycle = await database.query(
    `SELECT active_school_year_id, state, maintenance
     FROM school_year_lifecycle WHERE singleton_id=1`,
  )
  const current = lifecycle.rows[0]
  if (!current || current.state !== "ACTIVE" || current.maintenance || !current.active_school_year_id) {
    throw new ScoringSnapshotError("SCHOOL_YEAR_NOT_ACTIVE", "Scoring is unavailable outside an active school year")
  }

  const snapshot = await database.query(
    `SELECT rules_json
     FROM school_year_scoring_snapshots
     WHERE school_year_id=$1
     ORDER BY created_at DESC, id DESC
     LIMIT 1`,
    [current.active_school_year_id],
  )
  if (!snapshot.rows[0] || !Array.isArray(snapshot.rows[0].rules_json)) {
    throw new ScoringSnapshotError("SCORING_SNAPSHOT_MISSING", "The active school year has no valid scoring snapshot")
  }

  const rules = snapshot.rows[0].rules_json
  const codes = rules.map((rule) => String(rule?.rule_code || "").trim()).filter(Boolean)
  if (codes.length !== rules.length || new Set(codes).size !== codes.length) {
    throw new ScoringSnapshotError("SCORING_SNAPSHOT_INVALID", "Scoring snapshot rules require unique rule_code values")
  }
  if (!codes.length) return []

  const currentRules = await database.query(
    `SELECT id, rule_code, category, name, score_delta, is_active
     FROM rules WHERE rule_code = ANY($1::text[])`,
    [codes],
  )
  const byCode = new Map(currentRules.rows.map((rule) => [rule.rule_code, rule]))
  return rules.map((snapshotRule) => {
    const currentRule = byCode.get(snapshotRule.rule_code)
    if (!currentRule) {
      throw new ScoringSnapshotError("SCORING_RULE_UNAVAILABLE", `Scoring rule ${snapshotRule.rule_code} has no runtime rule row`)
    }
    const score = Number(snapshotRule.score_delta)
    if (!Number.isFinite(score)) {
      throw new ScoringSnapshotError("SCORING_SNAPSHOT_INVALID", `Scoring rule ${snapshotRule.rule_code} has an invalid score_delta`)
    }
    return {
      ...currentRule,
      category: snapshotRule.category ?? currentRule.category,
      name: snapshotRule.name ?? currentRule.name,
      score_delta: score,
    }
  })
}

module.exports = { ScoringSnapshotError, loadCurrentScoringRules }
