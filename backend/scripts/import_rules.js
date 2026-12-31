const path = require("path")
const xlsx = require("xlsx")
const { pool } = require("../config/database")
const { withCurrentSchoolYearGenerationFence } = require("../utils/schoolYearGenerationFence")

const workbook = xlsx.readFile(path.join(__dirname, "..", "sheets", "ruleset2526.xlsx"))
const sheet = workbook.Sheets[workbook.SheetNames[0]]
const rows = xlsx.utils.sheet_to_json(sheet)

async function main() {
  const rules = rows.map((row, index) => {
    const category = String(row.category || "").trim()
    const name = String(row.name || "").trim()
    const score = Number(row.score_delta)
    if (!category || !name || !Number.isFinite(score)) {
      throw new Error(`Invalid rules workbook row ${index + 2}`)
    }
    return { category, name, score }
  })

  if (!rules.length) throw new Error("Rules workbook contains no importable rows")

  await withCurrentSchoolYearGenerationFence(pool, async (client) => {
    for (const rule of rules) {
      await client.query(
        `INSERT INTO rules (category, name, score_delta) VALUES ($1, $2, $3)`,
        [rule.category, rule.name, rule.score],
      )
    }
  })

  for (const rule of rules) console.log("Inserted:", rule.name)

  console.log("IMPORT DONE")
  await pool.end()
}

main().catch(async (err) => {
  console.error(err)
  await pool.end().catch(() => {})
  process.exit(1)
})
