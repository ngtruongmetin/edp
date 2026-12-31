const test = require("node:test")
const assert = require("node:assert/strict")
const crypto = require("crypto")
const connectionString = process.env.SCHOOL_YEAR_TEST_DATABASE_URL
const { withSchoolYearGenerationFence } = require("../utils/schoolYearGenerationFence")

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test("PostgreSQL lifecycle share lock drains a mutation and serializes duplicate retries", { skip: !connectionString, timeout: 30000 }, async () => {
  const { Pool } = require("pg")
  const pool = new Pool({ connectionString, max: 4 })
  const identity = crypto.randomUUID().replace(/-/g, "")
  const schemaName = `fence_it_${identity}`
  const schema = `"${schemaName}"`
  const scopedPool = {
    async connect() {
      const client = await pool.connect()
      await client.query(`SET search_path TO ${schema}, public`)
      return client
    },
  }

  await pool.query(`CREATE SCHEMA ${schema}`)
  try {
    await pool.query(`CREATE TABLE ${schema}.school_year_lifecycle (
      singleton_id SMALLINT PRIMARY KEY,
      state TEXT NOT NULL,
      active_school_year_id INTEGER,
      generation BIGINT NOT NULL,
      maintenance BOOLEAN NOT NULL
    )`)
    await pool.query(`CREATE TABLE ${schema}.school_year_generation_operations (
      generation BIGINT NOT NULL,
      operation_id UUID NOT NULL,
      school_year_id INTEGER NOT NULL,
      payload_hash TEXT NOT NULL,
      response_json JSONB,
      completed_at TIMESTAMPTZ,
      PRIMARY KEY (generation, operation_id)
    )`)
    await pool.query(`CREATE TABLE ${schema}.mutation_results (
      id BIGSERIAL PRIMARY KEY,
      generation BIGINT NOT NULL,
      operation_id UUID
    )`)
    await pool.query(`INSERT INTO ${schema}.school_year_lifecycle VALUES (1, 'ACTIVE', 4, 1, FALSE)`)

    const envelope = { school_year_id: 4, generation: 1 }
    let signalMutationEntered
    const mutationEntered = new Promise((resolve) => { signalMutationEntered = resolve })
    let releaseMutation
    const mutationBarrier = new Promise((resolve) => { releaseMutation = resolve })
    const mutation = withSchoolYearGenerationFence(scopedPool, envelope, async (client) => {
      await client.query(`INSERT INTO mutation_results (generation) VALUES (1)`)
      signalMutationEntered()
      await mutationBarrier
      return { committed: true }
    })
    await Promise.race([
      mutationEntered,
      mutation.then(() => { throw new Error("mutation committed before its barrier" ) }, (error) => { throw error }),
    ])

    const cutoffClient = await scopedPool.connect()
    await cutoffClient.query("BEGIN")
    let cutoffDone = false
    const cutoff = cutoffClient.query(
      `UPDATE school_year_lifecycle SET state='CLOSING', generation=2, maintenance=TRUE WHERE singleton_id=1`,
    ).then(() => { cutoffDone = true })
    await delay(150)
    assert.equal(cutoffDone, false, "cutoff must wait while the fenced mutation holds FOR SHARE")
    releaseMutation()
    await mutation
    await cutoff
    await cutoffClient.query("COMMIT")
    cutoffClient.release()

    await assert.rejects(
      withSchoolYearGenerationFence(scopedPool, envelope, async (client) => {
        await client.query(`INSERT INTO mutation_results (generation) VALUES (1)`)
      }),
      (error) => error.code === "MAINTENANCE_MODE",
    )
    await assert.rejects(
      withSchoolYearGenerationFence(scopedPool, { school_year_id: 4 }, async (client) => {
        await client.query(`INSERT INTO mutation_results (generation) VALUES (1)`)
      }),
      (error) => error.code === "GENERATION_REQUIRED" && error.status === 428,
    )
    const afterCutoff = await pool.query(`SELECT COUNT(*)::int AS count FROM ${schema}.mutation_results`)
    assert.equal(afterCutoff.rows[0].count, 1)

    await pool.query(`UPDATE ${schema}.school_year_lifecycle SET state='ACTIVE', generation=2, maintenance=FALSE WHERE singleton_id=1`)
    await assert.rejects(
      withSchoolYearGenerationFence(scopedPool, envelope, async (client) => {
        await client.query(`INSERT INTO mutation_results (generation) VALUES (1)`)
      }),
      (error) => error.code === "GENERATION_CLOSED",
    )
    const afterStaleGeneration = await pool.query(`SELECT COUNT(*)::int AS count FROM ${schema}.mutation_results`)
    assert.equal(afterStaleGeneration.rows[0].count, 1)

    const retryEnvelope = {
      school_year_id: 4,
      generation: 2,
      operation_id: crypto.randomUUID(),
      payload_hash: `sha256:${"c".repeat(64)}`,
    }
    let retryMutationCount = 0
    let releaseRetry
    const retryBarrier = new Promise((resolve) => { releaseRetry = resolve })
    const write = () => withSchoolYearGenerationFence(scopedPool, retryEnvelope, async (client) => {
      retryMutationCount += 1
      await client.query(`INSERT INTO mutation_results (generation, operation_id) VALUES (2, $1)`, [retryEnvelope.operation_id])
      await retryBarrier
      return { stored: true }
    })
    const firstRetry = write()
    await delay(50)
    const secondRetry = write()
    await delay(100)
    releaseRetry()
    const results = await Promise.all([firstRetry, secondRetry])
    assert.equal(retryMutationCount, 1)
    assert.deepEqual(results[0].response, { stored: true })
    assert.deepEqual(results[1].response, { stored: true })
    assert.equal(results.filter((result) => result.replayed).length, 1)
    const retryRows = await pool.query(`SELECT COUNT(*)::int AS count FROM ${schema}.mutation_results WHERE generation=2`)
    assert.equal(retryRows.rows[0].count, 1)
  } finally {
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  }
})
