const { PurgeRepository } = require("./purgeRepository")

async function runNextPurgeBatch(repository, operationId, { batchSize = 100 } = {}) {
  if (!repository || typeof repository.processNextBatch !== "function") {
    throw new TypeError("A purge repository is required")
  }
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 5000) {
    throw new RangeError("batchSize must be an integer between 1 and 5000")
  }
  return repository.processNextBatch(operationId, batchSize)
}

async function resumePurge(repository, operationId) {
  if (typeof repository.resumeBlocked !== "function") throw new TypeError("Repository does not support blocked-operation resume")
  await repository.resumeBlocked(operationId)
}

async function activateSchoolYear(client, { schoolYearId, generation, expectedRevision }) {
  const lifecycleResult = await client.query(
    `SELECT state, generation, revision, maintenance FROM school_year_lifecycle WHERE singleton_id=1 FOR UPDATE`,
  )
  const lifecycle = lifecycleResult.rows[0]
  if (!lifecycle || lifecycle.state !== "INITIALIZING" || !lifecycle.maintenance) {
    throw new Error("Activation requires INITIALIZING lifecycle under maintenance")
  }
  if (Number(lifecycle.revision) !== Number(expectedRevision)) throw new Error("Lifecycle revision changed during activation")
  if (!Number.isSafeInteger(Number(generation)) || Number(generation) <= Number(lifecycle.generation)) {
    throw new Error("New generation must exceed the lifecycle high-water generation")
  }
  const year = await client.query("SELECT id FROM school_years WHERE id=$1", [schoolYearId])
  if (!year.rows[0]) throw new Error("Target school year does not exist")

  await client.query(
    `UPDATE school_year_lifecycle SET state='ACTIVE', active_school_year_id=$1,
       generation=$2, maintenance=FALSE, phase=NULL, window_id=NULL, cutoff_at=NULL,
       current_operation_id=NULL, revision=revision+1, updated_at=NOW()
     WHERE singleton_id=1`,
    [schoolYearId, generation],
  )
  await client.query("DELETE FROM school_year_generation_operations")
  await client.query("DELETE FROM school_year_lifecycle_operations")
  return { state: "ACTIVE", school_year_id: Number(schoolYearId), generation: Number(generation) }
}

function createPurgeService(pool) {
  const repository = new PurgeRepository(pool)
  return {
    runNextBatch: (operationId, options) => runNextPurgeBatch(repository, operationId, options),
    resume: (operationId) => resumePurge(repository, operationId),
    repository,
  }
}

module.exports = { createPurgeService, runNextPurgeBatch, resumePurge, activateSchoolYear }
