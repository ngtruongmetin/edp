const { withSchoolYearGenerationFence } = require("../../utils/schoolYearGenerationFence")

async function withOfflineDutyTransaction(pool, envelope, work) {
  const result = await withSchoolYearGenerationFence(pool, {
    school_year_id: envelope?.school_year_id,
    generation: envelope?.generation,
    operation_id: envelope?.operation_id,
    payload_hash: envelope?.payload_hash,
  }, work)
  return result.response
}

module.exports = { withOfflineDutyTransaction }
