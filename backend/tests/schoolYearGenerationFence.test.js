const test = require("node:test")
const assert = require("node:assert/strict")
const { GenerationFenceError, withSchoolYearGenerationFence } = require("../utils/schoolYearGenerationFence")
const { withOfflineDutyTransaction } = require("../modules/duty/offlineGenerationWriter")

function createFakePool({ generation = 7, schoolYearId = 12 } = {}) {
  const state = {
    generation,
    schoolYearId,
    state: "ACTIVE",
    maintenance: false,
    operations: new Map(),
    mutationCount: 0,
    serialized: Promise.resolve(),
    lifecycleReaders: 0,
    lifecycleWaiters: [],
  }

  return {
    state,
    async advanceGeneration(nextGeneration) {
      if (state.lifecycleReaders) await new Promise((resolve) => state.lifecycleWaiters.push(resolve))
      state.generation = nextGeneration
    },
    async connect() {
      const client = {
        lifecycleLocked: false,
        async query(sql, values = []) {
          const normalized = sql.replace(/\s+/g, " ").trim()
          if (normalized === "BEGIN") return { rows: [] }
          if (normalized === "COMMIT" || normalized === "ROLLBACK") {
            this.releaseLifecycleLock()
            return { rows: [] }
          }
          if (normalized.includes("FROM school_year_lifecycle")) {
            state.lifecycleReaders += 1
            this.lifecycleLocked = true
            return { rows: [{ state: state.state, active_school_year_id: state.schoolYearId, generation: state.generation, maintenance: state.maintenance }] }
          }
          if (normalized.startsWith("INSERT INTO school_year_generation_operations")) {
            const key = `${values[0]}:${values[1]}`
            if (!state.operations.has(key)) state.operations.set(key, { payload_hash: values[3], response_json: null, completed_at: null })
            return { rows: [] }
          }
          if (normalized.startsWith("SELECT payload_hash, response_json")) {
            const key = `${values[0]}:${values[1]}`
            const prior = state.operations.get(key)
            const previous = state.serialized
            let release
            state.serialized = new Promise((resolve) => { release = resolve })
            await previous
            this.releaseLock = release
            return { rows: [prior] }
          }
          if (normalized.startsWith("UPDATE school_year_generation_operations")) {
            const key = `${values[0]}:${values[1]}`
            state.operations.get(key).response_json = JSON.parse(values[2])
            state.operations.get(key).completed_at = "done"
            this.releaseLock?.()
            return { rows: [] }
          }
          throw new Error(`Unexpected SQL in fence test: ${normalized}`)
        },
        releaseLifecycleLock() {
          if (!this.lifecycleLocked) return
          this.lifecycleLocked = false
          state.lifecycleReaders -= 1
          if (!state.lifecycleReaders) state.lifecycleWaiters.splice(0).forEach((resolve) => resolve())
        },
        release() {
          this.releaseLock?.()
          this.releaseLifecycleLock()
        },
      }
      return client
    },
  }
}

const envelope = { school_year_id: 12, generation: 7, operation_id: "00000000-0000-4000-8000-000000000001", payload_hash: `sha256:${"a".repeat(64)}` }

test("rejects an older generation before invoking the mutation", async () => {
  const pool = createFakePool({ generation: 8 })
  await assert.rejects(
    withSchoolYearGenerationFence(pool, envelope, async () => { pool.state.mutationCount += 1 }),
    (error) => error instanceof GenerationFenceError && error.code === "GENERATION_CLOSED",
  )
  assert.equal(pool.state.mutationCount, 0)
})

test("rejects a missing generation before invoking the mutation", async () => {
  const pool = createFakePool()
  await assert.rejects(
    withSchoolYearGenerationFence(pool, { school_year_id: 12 }, async () => { pool.state.mutationCount += 1 }),
    (error) => error instanceof GenerationFenceError && error.code === "GENERATION_REQUIRED" && error.status === 428,
  )
  assert.equal(pool.state.mutationCount, 0)
})

test("returns the stored result for a same-generation retry and rejects changed payload", async () => {
  const pool = createFakePool()
  const first = await withSchoolYearGenerationFence(pool, envelope, async () => {
    pool.state.mutationCount += 1
    return { accepted: true }
  })
  const retry = await withSchoolYearGenerationFence(pool, envelope, async () => {
    pool.state.mutationCount += 1
    return { accepted: false }
  })
  assert.deepEqual(first, { replayed: false, response: { accepted: true } })
  assert.deepEqual(retry, { replayed: true, response: { accepted: true } })
  assert.equal(pool.state.mutationCount, 1)

  await assert.rejects(
    withSchoolYearGenerationFence(pool, { ...envelope, payload_hash: `sha256:${"b".repeat(64)}` }, async () => {}),
    (error) => error.code === "IDEMPOTENCY_CONFLICT",
  )
})

test("offline Duty writer replays the committed response without rerunning its mutation", async () => {
  const pool = createFakePool()
  let mutationCount = 0
  const request = { ...envelope }
  const first = await withOfflineDutyTransaction(pool, request, async () => {
    mutationCount += 1
    return { success: true, row_id: 31 }
  })
  const replay = await withOfflineDutyTransaction(pool, request, async () => {
    mutationCount += 1
    return { success: false }
  })
  assert.deepEqual(first, { success: true, row_id: 31 })
  assert.deepEqual(replay, { success: true, row_id: 31 })
  assert.equal(mutationCount, 1)
})

test("serializes concurrent duplicate operations and runs the mutation once", async () => {
  const pool = createFakePool()
  let releaseMutation
  const mutationBarrier = new Promise((resolve) => { releaseMutation = resolve })
  let entered = 0
  const mutate = async () => {
    entered += 1
    await mutationBarrier
    return { sequence: entered }
  }

  const first = withSchoolYearGenerationFence(pool, envelope, mutate)
  await new Promise((resolve) => setImmediate(resolve))
  const second = withSchoolYearGenerationFence(pool, envelope, mutate)
  releaseMutation()
  const results = await Promise.all([first, second])
  assert.equal(entered, 1)
  assert.equal(results.filter((result) => result.replayed).length, 1)
  assert.equal(pool.state.mutationCount, 0)
})

test("a cutoff waits for an admitted mutation, then closes its generation", async () => {
  const pool = createFakePool()
  let releaseMutation
  const mutationBarrier = new Promise((resolve) => { releaseMutation = resolve })
  const admitted = withSchoolYearGenerationFence(pool, envelope, async () => {
    await mutationBarrier
    return { committed: true }
  })
  await new Promise((resolve) => setImmediate(resolve))
  const cutoff = pool.advanceGeneration(8)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(pool.state.generation, 7)
  releaseMutation()
  await admitted
  await cutoff
  assert.equal(pool.state.generation, 8)
  await assert.rejects(
    withSchoolYearGenerationFence(pool, envelope, async () => { pool.state.mutationCount += 1 }),
    (error) => error.code === "GENERATION_CLOSED",
  )
  assert.equal(pool.state.mutationCount, 0)
})
