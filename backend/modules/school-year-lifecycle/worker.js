async function runPurgeWorker(service, operationId, { batchSize = 100, onProgress = () => {} } = {}) {
  let result
  do {
    result = await service.runNextBatch(operationId, { batchSize })
    onProgress(result)
    if (result.blocked) return result
  } while (!result.complete)
  return result
}

module.exports = { runPurgeWorker }
