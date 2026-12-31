const fs = require("fs")
const path = require("path")
const { pool } = require("../config/database")
const { BootstrapRepository } = require("../modules/school-year-lifecycle/bootstrapRepository")
const { validateManifest } = require("../modules/school-year-lifecycle/bootstrap")

async function main(args = process.argv.slice(2)) {
  const apply = args.includes("--apply")
  const manifestPath = args.find((arg) => !arg.startsWith("--"))
  if (!manifestPath) throw new Error("Usage: node scripts/school_year_bootstrap.js <manifest.json> [--apply]")
  const manifest = JSON.parse(fs.readFileSync(path.resolve(manifestPath), "utf8"))
  const result = validateManifest(manifest)
  if (!result.valid) throw new Error(`Manifest invalid: ${result.issues.join("; ")}`)
  console.log(JSON.stringify({ valid: true, school_year_id: manifest.school_year_id, batch_id: manifest.batch_id, digest: result.digest, apply }, null, 2))
  if (!apply) return
  const imported = await new BootstrapRepository(pool).importBatch(manifest, result.digest)
  console.log(JSON.stringify(imported, null, 2))
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`School-year bootstrap failed: ${error.message}`)
    process.exitCode = 1
  }).finally(() => pool.end())
}

module.exports = { main }
