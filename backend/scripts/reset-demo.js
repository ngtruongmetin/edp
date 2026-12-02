const fs = require("fs/promises")
const path = require("path")
const { spawnSync } = require("child_process")
const { pool } = require("../config/database")

async function main() {
  if (process.env.DEMO_MODE !== "true" || process.env.DB_HOST !== "postgres" || process.env.DB_NAME !== "edp_demo" || process.env.DB_USER !== "edp_demo" || process.env.DATABASE_URL) {
    throw new Error("Refusing reset: target is not the isolated demo database")
  }
  const identity = await pool.query("SELECT current_database() AS db, current_user AS username")
  if (identity.rows[0].db !== "edp_demo" || identity.rows[0].username !== "edp_demo") throw new Error("Unexpected database identity")
  const preserved = ["admins", "user_passkeys", "system_settings", "ai_settings"]
  const forbidden = await pool.query(`SELECT conrelid::regclass::text AS source FROM pg_constraint WHERE contype='f' AND confrelid IN (SELECT oid FROM pg_class WHERE relname = ANY($1::text[])) AND conrelid NOT IN (SELECT oid FROM pg_class WHERE relname = ANY($1::text[]))`, [preserved])
  if (forbidden.rowCount) throw new Error("Reset refused: preserved tables have dependent tables")
  const result = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND NOT (tablename = ANY($1::text[])) ORDER BY tablename", [preserved])
  const tables = result.rows.map(row => `"${row.tablename.replace(/"/g, '""')}"`)
  const client = await pool.connect()
  await client.query("BEGIN")
  try {
    if (tables.length) await client.query(`TRUNCATE ${tables.join(", ")} RESTART IDENTITY`)
    await client.query("DELETE FROM user_passkeys WHERE user_id NOT LIKE 'admin:%'")
    await client.query("COMMIT")
  } catch (err) {
    await client.query("ROLLBACK")
    throw err
  } finally {
    client.release()
  }
  const assets = path.resolve(__dirname, "../assets")
  await fs.mkdir(assets, { recursive: true })
  const configuredLogo = await pool.query("SELECT setting_value FROM system_settings WHERE setting_key='school_logo'")
  const logoPath = String(configuredLogo.rows[0]?.setting_value || "")
  const logo = logoPath.startsWith("/assets/") ? path.resolve(assets, logoPath.slice(8)) : ""
  let logoData = null
  if (logo.startsWith(assets + path.sep)) {
    try { logoData = await fs.readFile(logo) } catch (err) { if (err.code !== "ENOENT") throw err }
  }
  for (const entry of await fs.readdir(assets)) await fs.rm(path.join(assets, entry), { recursive: true, force: true })
  if (logoData) { await fs.mkdir(path.dirname(logo), { recursive: true }); await fs.writeFile(logo, logoData) }
  const seed = spawnSync(process.execPath, [path.join(__dirname, "seed-demo.js")], { stdio: "inherit", env: process.env })
  if (seed.status !== 0) throw new Error("Demo seed failed after reset")
  console.log("Demo reset completed")
}
main().catch(err => { console.error("Demo reset failed:", err); process.exitCode = 1 }).finally(() => pool.end())
