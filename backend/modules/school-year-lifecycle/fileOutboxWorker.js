const fs = require("fs")
const { resolveManagedPath, inspectFile } = require("./fileRegistry")

async function unlinkIdempotently(storage, file) {
  if (file.shared || file.state === "UNKNOWN" || !file.root) {
    const error = new Error("File ownership is shared, unknown, or missing")
    error.code = "FILE_DELETE_BLOCKED"
    throw error
  }
  const filePath = resolveManagedPath(file.root, file.relative_path)
  try {
    const inspected = await inspectFile(new Map([[file.root_key, file.root]]), file.root_key, filePath)
    if (inspected.sha256 !== file.sha256 || Number(inspected.byte_size) !== Number(file.byte_size)) {
      const error = new Error("Managed file hash or size does not match its registry record")
      error.code = "FILE_INTEGRITY_MISMATCH"
      throw error
    }
    await storage.unlink(filePath)
  } catch (error) {
    if (error.code !== "ENOENT") throw error
  }
  return { file_id: file.file_id, verified_absent: true }
}

async function processOutboxItem(repository, storage, { maxAttempts = 8 } = {}) {
  const file = await repository.claimNext()
  if (!file) return { idle: true }
  try {
    const result = await unlinkIdempotently(storage, file)
    await repository.markVerified(file.outbox_id, file.file_id)
    return { ...result, status: "VERIFIED" }
  } catch (error) {
    const status = Number(file.attempts) >= maxAttempts ? "DEAD_LETTER" : "RETRY"
    await repository.markFailure(file.outbox_id, file.file_id, status, error)
    return { file_id: file.file_id, status, error: error.message }
  }
}

class FileOutboxRepository {
  constructor(pool, roots) {
    this.pool = pool
    this.roots = roots
  }

  async claimNext() {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const result = await client.query(
        `SELECT o.outbox_id, o.file_id, o.attempts, f.root_key, f.relative_path,
                f.state, f.shared, f.school_year_id, f.sha256, f.byte_size
         FROM school_year_file_outbox o JOIN school_year_managed_files f ON f.file_id=o.file_id
         WHERE o.action='DELETE' AND o.available_at <= NOW()
           AND (o.status IN ('PENDING', 'RETRY') OR (o.status='PROCESSING' AND o.lease_until < NOW()))
         ORDER BY o.created_at, o.outbox_id
         FOR UPDATE OF o SKIP LOCKED LIMIT 1`,
      )
      const file = result.rows[0]
      if (!file) {
        await client.query("COMMIT")
        return null
      }
      await client.query(
        `UPDATE school_year_file_outbox SET status='PROCESSING', attempts=attempts+1,
           lease_until=NOW()+INTERVAL '2 minutes', updated_at=NOW() WHERE outbox_id=$1`,
        [file.outbox_id],
      )
      await client.query("COMMIT")
      return { ...file, attempts: Number(file.attempts) + 1, root: this.roots.get(file.root_key) }
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }

  async markVerified(outboxId, fileId) {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      await client.query(`UPDATE school_year_managed_files SET state='DELETED', deleted_at=NOW() WHERE file_id=$1`, [fileId])
      await client.query(`UPDATE school_year_file_outbox SET status='VERIFIED', lease_until=NULL, last_error=NULL, updated_at=NOW() WHERE outbox_id=$1`, [outboxId])
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }

  async markFailure(outboxId, fileId, status, error) {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      await client.query(
        `UPDATE school_year_file_outbox SET status=$2, lease_until=NULL,
           available_at=NOW()+LEAST(INTERVAL '1 hour', INTERVAL '5 seconds' * power(2, LEAST(attempts, 10))),
           last_error=$3, updated_at=NOW() WHERE outbox_id=$1`,
        [outboxId, status, String(error.message || error).slice(0, 1000)],
      )
      if (status === "DEAD_LETTER") await client.query(`UPDATE school_year_managed_files SET state='UNKNOWN' WHERE file_id=$1`, [fileId])
      await client.query("COMMIT")
    } catch (writeError) {
      await client.query("ROLLBACK")
      throw writeError
    } finally {
      client.release()
    }
  }
}

module.exports = { unlinkIdempotently, processOutboxItem, FileOutboxRepository, fileSystemStorage: { unlink: (filePath) => fs.promises.unlink(filePath) } }
