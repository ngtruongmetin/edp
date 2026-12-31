const test = require("node:test")
const assert = require("node:assert/strict")
const { fkEdges, steps } = require("../modules/school-year-lifecycle/purgeManifest")
const { assertZeroRows } = require("../modules/school-year-lifecycle/purgeRepository")
const { runNextPurgeBatch } = require("../modules/school-year-lifecycle/service")
const { runPurgeWorker } = require("../modules/school-year-lifecycle/worker")

test("FK manifest records every delete action class and gives restrictive children an earlier purge or blocker", () => {
  assert.ok(fkEdges.length >= 60)
  assert.deepEqual(new Set(fkEdges.map((edge) => edge[2])), new Set(["CASCADE", "RESTRICT", "SET NULL"]))
  assert.ok(fkEdges.every(([, , action, constraint]) => constraint && ["CASCADE", "RESTRICT", "SET NULL"].includes(action)))
  const stepIndex = new Map(steps.map((step, index) => [step.table, index]))
  for (const [child, parent, action] of fkEdges) {
    if (action !== "RESTRICT" || !stepIndex.has(child) || !stepIndex.has(parent)) continue
    assert.ok(stepIndex.get(child) < stepIndex.get(parent), `${child} must be purged before ${parent}`)
  }
})

test("period keys and reset operation references have explicit cleanup steps", () => {
  for (const table of ["month_summaries", "month_adjustments", "month_scores", "semester_summaries", "semester_adjustments", "semester_scores", "year_summaries", "year_adjustments", "year_scores"]) {
    assert.ok(steps.some((step) => step.table === table), `${table} is in the purge manifest`)
  }
  assert.ok(steps.findIndex((step) => step.id === "clear_reset_year_reference") < steps.findIndex((step) => step.table === "school_years"))
  assert.ok(steps.findIndex((step) => step.id === "detach_accounts") < steps.findIndex((step) => step.kind === "delete_classes"))
  assert.ok(steps.some((step) => step.id === "support_links"))
})

test("worker resumes the persisted phase cursor after interruption", async () => {
  const state = { step: 0, remaining: 5, batchSize: 2, batches: 0 }
  const repository = {
    async processNextBatch(_operationId, batchSize) {
      state.batchSize = batchSize
      state.batches += 1
      const deleted = Math.min(state.remaining, batchSize)
      state.remaining -= deleted
      if (deleted < batchSize) state.step += 1
      if (state.step === 1) return { complete: true, phase: "PURGE_COMPLETE", deleted }
      return { complete: false, phase: "duty_sessions", deleted, cursor: { step: state.step } }
    },
  }
  const firstBatch = await runNextPurgeBatch(repository, "reset-op", { batchSize: 2 })
  assert.equal(firstBatch.complete, false)
  const restarted = { runNextBatch: (operationId, options) => runNextPurgeBatch(repository, operationId, options) }
  const done = await runPurgeWorker(restarted, "reset-op", { batchSize: 2 })
  assert.equal(done.complete, true)
  assert.equal(state.remaining, 0)
  assert.ok(state.batches >= 3)
})

test("zero-row verification accepts an empty purge and reports any residual", () => {
  assert.equal(assertZeroRows({ duty_sessions: 0, month_scores: "0" }), true)
  assert.throws(() => assertZeroRows({ duty_sessions: 1 }), /zero-row verification failed/i)
})

test("support SET NULL and account detach are explicit; class delete remains after account detach", () => {
  assert.ok(fkEdges.some(([child, parent, action]) => child === "support_tickets" && parent === "schedule_weeks" && action === "SET NULL"))
  assert.ok(fkEdges.some(([child, parent, action]) => child === "accounts" && parent === "classes" && action === "CASCADE"))
  assert.ok(steps.findIndex((step) => step.kind === "detach_accounts") < steps.findIndex((step) => step.kind === "delete_classes"))
})
