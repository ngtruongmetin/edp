const test = require("node:test")
const assert = require("node:assert/strict")
const fs = require("fs")
const path = require("path")
const { randomUUID } = require("crypto")
const connectionString = process.env.SCHOOL_YEAR_TEST_DATABASE_URL

const migrations = [
  "001_school_year_lifecycle_additive.sql",
  "002_duty_session_generation_ownership.sql",
  "003_school_year_file_outbox.sql",
  "004_school_year_seed_scoring.sql",
  "005_school_year_reader_leases_and_class_identity.sql",
  "006_prepare_school_year_class_identity.sql",
]

test("applies lifecycle migrations and reader/class identity contracts in a disposable PostgreSQL schema", { skip: !connectionString, timeout: 120000 }, async (t) => {
  const { Pool } = require("pg")
  const pool = new Pool({ connectionString, max: 5 })
  const schemaName = `school_year_it_${randomUUID().replaceAll("-", "")}`
  const quotedSchema = `"${schemaName}"`
  const client = await pool.connect()
  let schemaCreated = false
  try {
    await client.query(`CREATE SCHEMA ${quotedSchema}`)
    schemaCreated = true
    await client.query(`SET search_path TO ${quotedSchema}, public`)
    const schemaSql = fs.readFileSync(path.join(__dirname, "..", "sql", "schema.postgresql.sql"), "utf8")
    await client.query(schemaSql)
    for (const migration of migrations) {
      const sql = fs.readFileSync(path.join(__dirname, "..", "sql", "migrations", migration), "utf8")
      await client.query(sql)
    }

    const scopedPool = {
      async connect() {
        const scopedClient = await pool.connect()
        await scopedClient.query(`SET search_path TO ${quotedSchema}, public`)
        return scopedClient
      },
      async query(sql, values = []) {
        const scopedClient = await this.connect()
        try {
          return await scopedClient.query(sql, values)
        } finally {
          scopedClient.release()
        }
      },
    }
    const year = await client.query(`INSERT INTO school_years (name, start_year, end_year) VALUES ('2098-2099', 2098, 2099) RETURNING id`)
    const yearId = Number(year.rows[0].id)
    const semester = await client.query(`INSERT INTO semesters (school_year_id, semester_number, name) VALUES ($1, 1, 'HK1') RETURNING id`, [yearId])
    const month = await client.query(`INSERT INTO months (semester_id, month_number, month_key, name) VALUES ($1, 8, '2098-08', 'August') RETURNING id`, [semester.rows[0].id])
    const week = await client.query(`INSERT INTO schedule_weeks (month_id, week_number, start_date, end_date) VALUES ($1, 1, '2098-08-01', '2098-08-07') RETURNING id`, [month.rows[0].id])
    const account = await client.query("INSERT INTO accounts (password_gvcn) VALUES ('unchanged-secret-hash') RETURNING id")
    await client.query("UPDATE school_year_lifecycle SET state='READY_FOR_SEED', maintenance=TRUE WHERE singleton_id=1")

    const { BootstrapRepository } = require("../modules/school-year-lifecycle/bootstrapRepository")
    const { manifestDigest } = require("../modules/school-year-lifecycle/bootstrap")
    const manifest = {
      version: 1,
      school_year_id: yearId,
      batch_id: "isolated-bootstrap-concurrency",
      classes: [{ key: "red", name: "10A1", grade: 10 }, { key: "duty", name: "10A2", grade: 10 }],
      roster: [{ account_id: Number(account.rows[0].id), class_key: "red" }],
      assignments: [{ week_id: Number(week.rows[0].id), effective_date: "2098-08-01", red_class_key: "red", duty_class_key: "duty" }],
      permissions: [{ class_key: "red", role: "gvcn", allowed: true }],
      scoring: { version: "isolated-v1", rules: [] },
    }
    manifest.digest = manifestDigest(manifest)
    const bootstrap = new BootstrapRepository(scopedPool)
    const batchResults = await Promise.all([
      bootstrap.importBatch(manifest, manifest.digest),
      bootstrap.importBatch(manifest, manifest.digest),
    ])
    assert.equal(batchResults.filter((item) => item.replayed).length, 1)
    const classCount = await client.query("SELECT COUNT(*)::int AS count FROM classes WHERE school_year_id=$1", [yearId])
    assert.equal(classCount.rows[0].count, 2)
    const accountAfter = await client.query("SELECT password_gvcn FROM accounts WHERE id=$1", [account.rows[0].id])
    assert.equal(accountAfter.rows[0].password_gvcn, "unchanged-secret-hash")
    const mappedAccount = await client.query("SELECT class_id FROM accounts WHERE id=$1", [account.rows[0].id])
    const mappedClassId = Number(mappedAccount.rows[0].class_id)
    await client.query("UPDATE accounts SET class_id=NULL WHERE id=$1", [account.rows[0].id])
    const detachedAccount = await client.query("SELECT id, class_id, password_gvcn FROM accounts WHERE id=$1", [account.rows[0].id])
    assert.equal(detachedAccount.rows[0].class_id, null)
    assert.equal(detachedAccount.rows[0].password_gvcn, "unchanged-secret-hash")
    assert.ok(mappedClassId > 0)

    await client.query(`UPDATE school_year_lifecycle SET state='ACTIVE', active_school_year_id=$1, generation=1, maintenance=FALSE WHERE singleton_id=1`, [yearId])
    const { acquireDownloadReaderLease, releaseDownloadReaderLease, assertDownloadReadersDrained } = require("../modules/school-year-lifecycle/downloadReaderLease")
    const readerLease = await acquireDownloadReaderLease(scopedPool)
    await assert.rejects(assertDownloadReadersDrained(client), { code: "DOWNLOAD_READERS_ACTIVE" })
    await releaseDownloadReaderLease(scopedPool, readerLease)
    await assertDownloadReadersDrained(client)
    await client.query("UPDATE school_year_lifecycle SET maintenance=TRUE WHERE singleton_id=1")
    await assert.rejects(acquireDownloadReaderLease(scopedPool), { code: "MAINTENANCE_MODE" })
    await client.query("UPDATE school_year_lifecycle SET maintenance=FALSE WHERE singleton_id=1")
    await client.query(`INSERT INTO schedule_assignments (week_id, red_class, duty_class) VALUES ($1, '10A1', '10A2')`, [week.rows[0].id])
    const scheduleClient = await scopedPool.connect()
    const materializerClient = await scopedPool.connect()
    try {
      await scheduleClient.query("BEGIN")
      await scheduleClient.query("SELECT id FROM schedule_weeks WHERE id=$1 FOR UPDATE", [week.rows[0].id])
      await scheduleClient.query("DELETE FROM schedule_assignments WHERE week_id=$1", [week.rows[0].id])
      await scheduleClient.query(`INSERT INTO schedule_assignments (week_id, red_class, duty_class) VALUES ($1, '10A2', '10A1')`, [week.rows[0].id])
      await materializerClient.query("BEGIN")
      const { materializeDateWithClient } = require("../modules/duty/materializer")
      let materializerFinished = false
      const materializePromise = materializeDateWithClient(materializerClient, {
        weekId: Number(week.rows[0].id), date: "2098-08-02",
      }, { school_year_id: yearId, generation: 1 }).then((value) => {
        materializerFinished = true
        return value
      })
      await new Promise((resolve) => setTimeout(resolve, 100))
      assert.equal(materializerFinished, false, "materializer waits on the schedule save's week lock")
      await scheduleClient.query("COMMIT")
      const materialized = await materializePromise
      await materializerClient.query("COMMIT")
      assert.equal(materialized.created, 1)
      assert.equal(materialized.sessions[0].red_class, "10A2")
      assert.equal(materialized.sessions[0].duty_class, "10A1")
    } finally {
      await scheduleClient.query("ROLLBACK").catch(() => {})
      await materializerClient.query("ROLLBACK").catch(() => {})
      scheduleClient.release()
      materializerClient.release()
    }

    const result = await client.query(
      `SELECT to_regclass('school_year_seed_batches') AS batches,
              to_regclass('school_year_scoring_snapshots') AS scores,
              to_regclass('school_year_file_outbox') AS outbox,
              to_regclass('school_year_lifecycle') AS lifecycle,
              to_regclass('uq_classes_school_year_normalized_name') AS class_year_identity`,
    )
    assert.deepEqual(result.rows[0], {
      batches: "school_year_seed_batches",
      scores: "school_year_scoring_snapshots",
      outbox: "school_year_file_outbox",
      lifecycle: "school_year_lifecycle",
      class_year_identity: "uq_classes_school_year_normalized_name",
    })
  } finally {
    client.release()
    if (schemaCreated) await pool.query(`DROP SCHEMA IF EXISTS ${quotedSchema} CASCADE`)
    await pool.end()
  }
})
