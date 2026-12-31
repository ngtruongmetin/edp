const { randomUUID } = require("crypto")

async function acquireDownloadReaderLease(pool) {
  const leaseId = randomUUID()
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const lifecycle = await client.query(
      `SELECT state, active_school_year_id, generation, maintenance
       FROM school_year_lifecycle WHERE singleton_id=1 FOR SHARE`,
    )
    const current = lifecycle.rows[0]
    if (!current || current.state !== "ACTIVE" || current.maintenance) {
      const error = new Error("File downloads are unavailable while school-year maintenance is active")
      error.status = 503
      error.code = "MAINTENANCE_MODE"
      throw error
    }
    await client.query("DELETE FROM school_year_download_readers WHERE expires_at <= NOW()")
    await client.query(
      `INSERT INTO school_year_download_readers
         (lease_id, school_year_id, generation, expires_at)
       VALUES ($1, $2, $3, NOW() + INTERVAL '10 minutes')`,
      [leaseId, current.active_school_year_id, current.generation],
    )
    await client.query("COMMIT")
    return leaseId
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function releaseDownloadReaderLease(pool, leaseId) {
  await pool.query("DELETE FROM school_year_download_readers WHERE lease_id=$1", [leaseId])
}

async function assertDownloadReadersDrained(client, schoolYearId = null) {
  const result = await client.query(
    `SELECT COUNT(*)::int AS active_readers
     FROM school_year_download_readers
     WHERE expires_at > NOW() AND ($1::integer IS NULL OR school_year_id=$1)`,
    [schoolYearId],
  )
  if (Number(result.rows[0]?.active_readers || 0) > 0) {
    const error = new Error("School-year downloads are still active; wait for reader leases to drain")
    error.code = "DOWNLOAD_READERS_ACTIVE"
    error.status = 409
    throw error
  }
}

async function sendFileWithDownloadLease(pool, res, filePath) {
  const leaseId = await acquireDownloadReaderLease(pool)
  let released = false
  const heartbeat = setInterval(() => {
    pool.query(
      `UPDATE school_year_download_readers
       SET expires_at=NOW() + INTERVAL '10 minutes' WHERE lease_id=$1`,
      [leaseId],
    ).catch((error) => console.error("[school-year/download-lease] heartbeat failed", error.message))
  }, 60_000)
  heartbeat.unref?.()
  const release = () => {
    if (released) return
    released = true
    clearInterval(heartbeat)
    releaseDownloadReaderLease(pool, leaseId).catch((error) => {
      console.error("[school-year/download-lease] release failed", error.message)
    })
  }
  res.once("finish", release)
  res.once("close", release)
  res.sendFile(filePath, (error) => {
    if (error) release()
  })
}

module.exports = { acquireDownloadReaderLease, releaseDownloadReaderLease, assertDownloadReadersDrained, sendFileWithDownloadLease }
