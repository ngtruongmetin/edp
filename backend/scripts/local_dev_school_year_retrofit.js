const fs = require("fs")
const path = require("path")
const { pool } = require("../config/database")
const { manifestDigest, validateManifest } = require("../modules/school-year-lifecycle/bootstrap")
const { activateSchoolYear } = require("../modules/school-year-lifecycle/service")

const MIGRATION = "006_prepare_school_year_class_identity.sql"
const BATCH_ID = "local-dev-retrofit-2026-2027-v1"
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "postgres"])

function databaseTarget() {
  if (process.env.DATABASE_URL) {
    const url = new URL(process.env.DATABASE_URL)
    return { host: url.hostname.toLowerCase(), database: url.pathname.slice(1) }
  }
  return {
    host: String(process.env.DB_HOST || "127.0.0.1").toLowerCase(),
    database: process.env.DB_NAME || "edp",
  }
}

function assertLocalApply(args, target) {
  if (!args.includes("--confirm-local-dev")) {
    throw new Error("--apply requires --confirm-local-dev")
  }
  if (process.env.NODE_ENV !== "development" || process.env.EDP_LOCAL_DEV !== "1") {
    throw new Error("Apply requires NODE_ENV=development and EDP_LOCAL_DEV=1")
  }
  if (!LOCAL_HOSTS.has(target.host) || target.database !== "edp") {
    throw new Error("Apply is restricted to the local edp database")
  }
}

function classKey(id) {
  return `class-${id}`
}

async function buildManifest(client, lifecycle) {
  const yearResult = await client.query(
    "SELECT id, name, start_year, end_year FROM school_years WHERE name='2026-2027' AND start_year=2026 AND end_year=2027",
  )
  if (yearResult.rowCount !== 1) throw new Error("Expected exactly one school_years row for 2026-2027")
  const year = yearResult.rows[0]

  const classResult = await client.query(
    `SELECT id, name, grade, is_active, school_year_id, source_key
     FROM classes ORDER BY id`,
  )
  if (classResult.rowCount !== 41) throw new Error(`Expected 41 existing classes; found ${classResult.rowCount}`)
  const classesById = new Map(classResult.rows.map((item) => [Number(item.id), item]))
  const classesByName = new Map(classResult.rows.map((item) => [item.name, item]))
  const classes = classResult.rows.map((item) => ({
    key: classKey(item.id),
    name: item.name,
    grade: Number(item.grade),
  }))
  const classIssues = classResult.rows.filter((item) =>
    !item.name?.trim() || ![10, 11, 12].includes(Number(item.grade)) ||
    (item.school_year_id != null && Number(item.school_year_id) !== Number(year.id)),
  )
  if (classIssues.length) throw new Error(`${classIssues.length} classes have invalid grade, name, or year ownership`)

  const accountResult = await client.query(
    `SELECT id, class_id,
            password_gvcn IS NOT NULL AS has_gvcn,
            password_ban_can_su IS NOT NULL AS has_ban_can_su
     FROM accounts ORDER BY id`,
  )
  if (!accountResult.rowCount) throw new Error("No accounts found for roster mapping")
  const roster = []
  const permissions = new Map()
  const addPermission = (key, role) => permissions.set(`${key}:${role}`, {
    class_key: key,
    role,
    allowed: true,
  })
  for (const item of classes) addPermission(item.key, "admin")
  for (const account of accountResult.rows) {
    const klass = classesById.get(Number(account.class_id))
    if (!klass) throw new Error(`Account ${account.id} does not map to an existing class`)
    const key = classKey(klass.id)
    roster.push({ account_id: Number(account.id), class_key: key })
    if (account.has_gvcn) addPermission(key, "gvcn")
    if (account.has_ban_can_su) addPermission(key, "ban_can_su")
  }

  const weeks = await client.query(
    `SELECT w.id, w.start_date
     FROM schedule_weeks w
     JOIN months m ON m.id=w.month_id
     JOIN semesters s ON s.id=m.semester_id
     WHERE s.school_year_id=$1
     ORDER BY w.week_number, w.id`,
    [year.id],
  )
  if (weeks.rowCount !== 4) throw new Error(`Expected 4 weeks for 2026-2027; found ${weeks.rowCount}`)
  const assignments = []
  for (const week of weeks.rows) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(week.start_date || ""))) {
      throw new Error(`Week ${week.id} is missing a valid start_date`)
    }
    const rows = await client.query(
      `SELECT red_class, duty_class
       FROM schedule_assignments_for_date($1, $2)
       ORDER BY red_class, duty_class`,
      [week.id, week.start_date],
    )
    if (!rows.rowCount) throw new Error(`Week ${week.id} has no effective assignments`)
    for (const assignment of rows.rows) {
      const red = classesByName.get(assignment.red_class)
      const duty = classesByName.get(assignment.duty_class)
      if (!red || !duty) throw new Error(`Week ${week.id} has an assignment to an unknown class`)
      assignments.push({
        week_id: Number(week.id),
        effective_date: week.start_date,
        red_class_key: classKey(red.id),
        duty_class_key: classKey(duty.id),
      })
      addPermission(classKey(red.id), "co_do")
    }
  }

  const rulesResult = await client.query(
    `SELECT rule_code, category, name, score_delta
     FROM rules WHERE is_active=1 ORDER BY rule_code`,
  )
  if (rulesResult.rowCount !== 31) throw new Error(`Expected 31 active rules; found ${rulesResult.rowCount}`)
  if (rulesResult.rows.some((rule) => !rule.rule_code?.trim())) {
    throw new Error("Every active rule needs a rule_code for the scoring snapshot")
  }
  if (new Set(rulesResult.rows.map((rule) => rule.rule_code)).size !== rulesResult.rowCount) {
    throw new Error("Active rules contain duplicate rule_code values")
  }

  const manifest = {
    version: 1,
    school_year_id: Number(year.id),
    batch_id: BATCH_ID,
    classes,
    roster,
    assignments,
    permissions: [...permissions.values()].sort((a, b) =>
      a.class_key.localeCompare(b.class_key) || a.role.localeCompare(b.role),
    ),
    scoring: {
      version: "legacy-rules-2026-2027-v1",
      rules: rulesResult.rows.map((rule) => ({
        rule_code: rule.rule_code,
        category: rule.category,
        name: rule.name,
        score_delta: Number(rule.score_delta || 0),
      })),
    },
  }
  manifest.digest = manifestDigest(manifest)
  const validation = validateManifest(manifest)
  if (!validation.valid) throw new Error(`Generated manifest invalid: ${validation.issues.join("; ")}`)

  const sessions = await client.query(
    `SELECT COUNT(*)::int AS total,
            COUNT(*) FILTER (WHERE s.school_year_id IS NOT NULL AND s.school_year_id<>$1)::int AS other_year,
            COUNT(*) FILTER (WHERE s.generation IS NOT NULL AND s.generation<>GREATEST($2,1))::int AS other_generation,
            COUNT(*) FILTER (WHERE red.id IS NULL OR duty.id IS NULL)::int AS unmapped_classes
     FROM duty_sessions s
     JOIN schedule_weeks w ON w.id=s.week_id
     JOIN months m ON m.id=w.month_id
     JOIN semesters sem ON sem.id=m.semester_id
     LEFT JOIN classes red ON red.name=s.red_class
     LEFT JOIN classes duty ON duty.name=s.duty_class
     WHERE sem.school_year_id=$1`,
    [year.id, Number(lifecycle.generation) + 1],
  )
  const sessionSummary = sessions.rows[0]
  if (Number(sessionSummary.other_year) || Number(sessionSummary.other_generation) || Number(sessionSummary.unmapped_classes)) {
    throw new Error("Existing duty sessions have conflicting year, generation, or class references")
  }

  return { year, classes: classResult.rows, accounts: accountResult.rows, weeks: weeks.rows, manifest, digest: validation.digest, sessionSummary }
}

async function applyRetrofit(client, snapshot, lifecycle) {
  const { year, classes, manifest, digest, sessionSummary } = snapshot
  if (lifecycle.state !== "UNINITIALIZED" || lifecycle.active_school_year_id != null || !lifecycle.maintenance) {
    throw new Error("Apply requires an UNINITIALIZED lifecycle with maintenance enabled and no active year")
  }
  if (Number(lifecycle.generation) < 0) throw new Error("Lifecycle generation cannot be negative")
  const ledger = await client.query("SELECT version FROM schema_migrations WHERE version=$1", [MIGRATION])
  const operations = await client.query(
    "SELECT (SELECT COUNT(*) FROM school_year_generation_operations)::int AS generations, (SELECT COUNT(*) FROM school_year_lifecycle_operations)::int AS lifecycle",
  )
  if (Number(operations.rows[0].generations) || Number(operations.rows[0].lifecycle)) {
    throw new Error("Lifecycle operation ledgers must be empty before local retrofit")
  }

  await client.query(
    `INSERT INTO school_year_seed_batches
       (school_year_id, batch_id, manifest_version, manifest_digest, status, phase, result_json)
     VALUES ($1,$2,$3,$4,'RUNNING','RETROFIT','{}'::jsonb)`,
    [year.id, manifest.batch_id, manifest.version, digest],
  )

  for (const item of classes) {
    await client.query(
      `UPDATE classes
       SET school_year_id=$2, normalized_name=lower(btrim(name)),
           source_key=COALESCE(source_key, $3)
       WHERE id=$1`,
      [item.id, year.id, `local-dev-class-${item.id}`],
    )
  }
  for (const item of manifest.roster) {
    const id = Number(item.class_key.slice("class-".length))
    await client.query(
      `INSERT INTO school_year_roster_mappings (school_year_id, account_id, class_id, batch_id)
       VALUES ($1,$2,$3,$4)`,
      [year.id, item.account_id, id, manifest.batch_id],
    )
  }
  for (const item of manifest.assignments) {
    await client.query(
      `INSERT INTO school_year_seed_assignments
       (school_year_id, batch_id, week_id, effective_date, red_class_id, duty_class_id)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [year.id, manifest.batch_id, item.week_id, item.effective_date,
        Number(item.red_class_key.slice("class-".length)), Number(item.duty_class_key.slice("class-".length))],
    )
  }
  for (const item of manifest.permissions) {
    await client.query(
      `INSERT INTO school_year_class_permissions (school_year_id, class_id, role, allowed, batch_id)
       VALUES ($1,$2,$3,TRUE,$4)`,
      [year.id, Number(item.class_key.slice("class-".length)), item.role, manifest.batch_id],
    )
  }
  await client.query(
    `INSERT INTO school_year_scoring_snapshots
       (school_year_id, manifest_version, manifest_digest, scoring_version, rules_json)
     VALUES ($1,$2,$3,$4,$5::jsonb)`,
    [year.id, manifest.version, digest, manifest.scoring.version, JSON.stringify(manifest.scoring.rules)],
  )

  const nextGeneration = Math.max(1, Number(lifecycle.generation) + 1)
  await client.query(
    `UPDATE duty_sessions s
     SET school_year_id=$1, generation=$2, red_class_id=red.id, duty_class_id=duty.id
     FROM schedule_weeks w, months m, semesters sem, classes red, classes duty
     WHERE s.week_id=w.id AND m.id=w.month_id AND sem.id=m.semester_id
       AND red.name=s.red_class AND duty.name=s.duty_class
       AND sem.school_year_id=$1`,
    [year.id, nextGeneration],
  )

  if (!ledger.rowCount) {
    const migrationPath = path.join(__dirname, "..", "sql", "migrations", MIGRATION)
    await client.query(fs.readFileSync(migrationPath, "utf8"))
    await client.query("INSERT INTO schema_migrations(version) VALUES ($1)", [MIGRATION])
  }

  const counts = await client.query(
    `SELECT
       (SELECT COUNT(*)::int FROM classes WHERE school_year_id=$1) AS classes,
       (SELECT COUNT(*)::int FROM school_year_roster_mappings WHERE school_year_id=$1 AND batch_id=$2) AS roster,
       (SELECT COUNT(*)::int FROM school_year_seed_assignments WHERE school_year_id=$1 AND batch_id=$2) AS assignments,
       (SELECT COUNT(*)::int FROM school_year_class_permissions WHERE school_year_id=$1 AND batch_id=$2) AS permissions,
       (SELECT COUNT(*)::int FROM school_year_scoring_snapshots WHERE school_year_id=$1 AND manifest_digest=$3) AS scoring,
       (SELECT COUNT(*)::int FROM duty_sessions WHERE school_year_id=$1 AND generation=$4) AS duty_sessions`,
    [year.id, manifest.batch_id, digest, nextGeneration],
  )
  const verified = counts.rows[0]
  if (Number(verified.classes) !== classes.length ||
      Number(verified.roster) !== manifest.roster.length ||
      Number(verified.assignments) !== manifest.assignments.length ||
      Number(verified.permissions) !== manifest.permissions.length ||
      Number(verified.scoring) !== 1 ||
      Number(verified.duty_sessions) !== Number(sessionSummary.total)) {
    throw new Error("Post-seed integrity counts do not match the generated manifest")
  }

  const revision = Number(lifecycle.revision) + 1
  await client.query(
    `UPDATE school_year_lifecycle
     SET state='INITIALIZING', active_school_year_id=$1, maintenance=TRUE,
         revision=$2, updated_at=NOW()
     WHERE singleton_id=1`,
    [year.id, revision],
  )
  const activation = await activateSchoolYear(client, {
    schoolYearId: Number(year.id),
    generation: nextGeneration,
    expectedRevision: revision,
  })
  await client.query(
    `UPDATE school_year_seed_batches
     SET status='COMPLETE', phase='VALIDATED', result_json=$3::jsonb, updated_at=NOW()
     WHERE school_year_id=$1 AND batch_id=$2`,
    [year.id, manifest.batch_id, JSON.stringify({ activation, counts: verified, digest })],
  )
  return { activation, counts: verified, digest }
}

async function main(args = process.argv.slice(2)) {
  const apply = args.includes("--apply")
  if (apply && args.includes("--dry-run")) throw new Error("Choose either --apply or --dry-run")
  const target = databaseTarget()
  if (apply) assertLocalApply(args, target)

  const client = await pool.connect()
  try {
    await client.query(apply ? "BEGIN" : "BEGIN READ ONLY")
    const db = await client.query("SELECT current_database() AS name")
    if (db.rows[0].name !== "edp") throw new Error("Connected database is not edp")
    const lifecycleResult = await client.query(
      `SELECT state, active_school_year_id, generation, maintenance, revision
       FROM school_year_lifecycle WHERE singleton_id=1${apply ? " FOR UPDATE" : ""}`,
    )
    const lifecycle = lifecycleResult.rows[0]
    if (!lifecycle) throw new Error("Lifecycle control row is missing")
    const snapshot = await buildManifest(client, lifecycle)
    const summary = {
      mode: apply ? "apply" : "dry-run",
      database: db.rows[0].name,
      school_year: snapshot.year.name,
      current_lifecycle: {
        state: lifecycle.state,
        active_school_year_id: lifecycle.active_school_year_id,
        generation: Number(lifecycle.generation),
        maintenance: lifecycle.maintenance,
      },
      manifest_digest: snapshot.digest,
      counts: {
        classes: snapshot.manifest.classes.length,
        accounts: snapshot.manifest.roster.length,
        weeks: snapshot.weeks.length,
        assignments: snapshot.manifest.assignments.length,
        permissions: snapshot.manifest.permissions.length,
        scoring_rules: snapshot.manifest.scoring.rules.length,
        duty_sessions_to_backfill: Number(snapshot.sessionSummary.total),
      },
    }
    if (!apply) {
      await client.query("ROLLBACK")
      process.stdout.write(`${JSON.stringify({ ...summary, writes: false }, null, 2)}\n`)
      return
    }
    const result = await applyRetrofit(client, snapshot, lifecycle)
    await client.query("COMMIT")
    process.stdout.write(`${JSON.stringify({ ...summary, writes: true, result }, null, 2)}\n`)
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
    await pool.end()
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Local school-year retrofit failed: ${error.message}`)
    process.exitCode = 1
  })
}

module.exports = { main }
