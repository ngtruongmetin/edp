const fs = require("fs")
const path = require("path")
const { pool } = require("../config/database")

const migrationNames = [
  "001_school_year_lifecycle_additive.sql",
  "002_duty_session_generation_ownership.sql",
  "003_school_year_file_outbox.sql",
  "004_school_year_seed_scoring.sql",
]

async function main() {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `)

    for (const migrationName of migrationNames) {
      const existing = await client.query("SELECT version FROM schema_migrations WHERE version = $1", [migrationName])
      if (existing.rowCount) {
        console.log(`${migrationName}: already applied`)
        continue
      }
      const migrationPath = path.join(__dirname, "..", "sql", "migrations", migrationName)
      await client.query(fs.readFileSync(migrationPath, "utf8"))
      await client.query("INSERT INTO schema_migrations (version) VALUES ($1)", [migrationName])
      console.log(`${migrationName}: applied`)
    }
    await client.query("COMMIT")
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((error) => {
  console.error("Lifecycle migration failed:", error.message)
  process.exitCode = 1
})
