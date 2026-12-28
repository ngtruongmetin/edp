function isSchoolYearReadyForWrites(lifecycle) {
  return lifecycle?.state === "ACTIVE" && lifecycle.maintenance === false
}

module.exports = { isSchoolYearReadyForWrites }
