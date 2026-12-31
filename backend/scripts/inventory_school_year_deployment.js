const fs = require("fs")
const path = require("path")
const { pool } = require("../config/database")

const assetRoot = path.join(__dirname, "..", "assets")

function walkFiles(directory) {
  if (!fs.existsSync(directory)) return []
  const entries = fs.readdirSync(directory, { withFileTypes: true })
  return entries.flatMap((entry) => {
    const fullPath = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) return [{ path: path.relative(assetRoot, fullPath), kind: "symlink" }]
    if (entry.isDirectory()) return walkFiles(fullPath)
    const stat = fs.statSync(fullPath)
    return [{ path: path.relative(assetRoot, fullPath), bytes: stat.size }]
  })
}

async function main() {
  const client = await pool.connect()
  try {
    await client.query("BEGIN READ ONLY")
    const tables = await client.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")
    const foreignKeys = await client.query(`SELECT conrelid::regclass::text AS child, conname AS name,
        confrelid::regclass::text AS parent, confdeltype AS delete_action
      FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace
      ORDER BY child, name`)
    const indexes = await client.query("SELECT tablename, indexname, indexdef FROM pg_indexes WHERE schemaname = 'public' ORDER BY tablename, indexname")
    const extensions = await client.query("SELECT extname FROM pg_extension ORDER BY extname")
    const jobs = await client.query("SELECT to_regclass('cron.job')::text AS cron_job_catalog")
    await client.query("COMMIT")
    const files = walkFiles(assetRoot)
    process.stdout.write(`${JSON.stringify({
      database: { tables: tables.rows, foreign_keys: foreignKeys.rows, indexes: indexes.rows, extensions: extensions.rows, cron_job_catalog: jobs.rows[0].cron_job_catalog },
      storage: { root: assetRoot, file_count: files.length, total_bytes: files.reduce((sum, file) => sum + (file.bytes || 0), 0), files },
      scope_note: "This process can inventory only the configured PostgreSQL endpoint and local backend/assets mount. Inspect deployment-specific mounts, external storage, schedulers, and direct writers separately.",
    }, null, 2)}\n`)
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((error) => {
  console.error("Deployment inventory failed:", error.message)
  process.exitCode = 1
})
