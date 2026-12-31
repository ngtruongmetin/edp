async function getActiveGenerationHeaders(pool) {
  const result = await pool.query(
    `SELECT state, active_school_year_id, generation, maintenance
     FROM school_year_lifecycle WHERE singleton_id = 1`,
  )
  const lifecycle = result.rows[0]
  if (!lifecycle || lifecycle.state !== "ACTIVE" || lifecycle.maintenance || !lifecycle.active_school_year_id) {
    const state = lifecycle?.state || "missing"
    throw new Error(`QA requires ACTIVE school-year lifecycle; current state is ${state}. No QA fixtures were created.`)
  }
  return {
    "X-School-Year-ID": String(lifecycle.active_school_year_id),
    "X-School-Year-Generation": String(lifecycle.generation),
  }
}

module.exports = { getActiveGenerationHeaders }
