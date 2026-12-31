const crypto = require("crypto")
const fs = require("fs")
const path = require("path")
const { randomUUID } = require("crypto")

function configuredRoots(env = process.env) {
  const assets = path.resolve(__dirname, "..", "..", "assets")
  const external = String(env.EDP_FILE_ROOTS || "").split(path.delimiter).map((item) => item.trim()).filter(Boolean)
  return new Map([
    ["assets", assets],
    ...external.map((root, index) => [`external-${index + 1}`, path.resolve(root)]),
  ])
}

function relativeFilePath(root, filePath) {
  const absoluteRoot = path.resolve(root)
  const absolutePath = path.resolve(filePath)
  const relative = path.relative(absoluteRoot, absolutePath)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Managed file path is outside its configured root")
  }
  return relative.split(path.sep).join("/")
}

function resolveManagedPath(root, relativePath) {
  const absoluteRoot = path.resolve(root)
  const absolutePath = path.resolve(absoluteRoot, String(relativePath || ""))
  const relative = path.relative(absoluteRoot, absolutePath)
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Managed file path is outside its configured root")
  }
  return absolutePath
}

async function inspectFile(roots, rootKey, filePath) {
  const root = roots.get(rootKey)
  if (!root) throw new Error(`Unknown managed file root: ${rootKey}`)
  const relativePath = relativeFilePath(root, filePath)
  const absolutePath = resolveManagedPath(root, relativePath)
  const rootRealPath = await fs.promises.realpath(root)
  const fileRealPath = await fs.promises.realpath(absolutePath)
  const realRelative = path.relative(rootRealPath, fileRealPath)
  if (!realRelative || realRelative.startsWith("..") || path.isAbsolute(realRelative)) {
    throw new Error("Managed file resolves outside its configured root")
  }
  const stat = await fs.promises.lstat(absolutePath)
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Managed path is not a regular file")
  const hash = crypto.createHash("sha256")
  await new Promise((resolve, reject) => {
    const stream = fs.createReadStream(absolutePath)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("error", reject)
    stream.on("end", resolve)
  })
  const afterRead = await fs.promises.lstat(absolutePath)
  if (afterRead.size !== stat.size || afterRead.mtimeMs !== stat.mtimeMs) throw new Error("Managed file changed while it was being inspected")
  return { root_key: rootKey, relative_path: relativePath, sha256: hash.digest("hex"), byte_size: stat.size }
}

async function registerInspectedFile(client, file, owner, generation) {
  const id = randomUUID()
  const result = await client.query(
    `INSERT INTO school_year_managed_files
       (file_id, root_key, relative_path, owner_kind, owner_id, school_year_id,
        generation, sha256, byte_size, state, shared, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'ACTIVE', $10, NOW())
     RETURNING file_id`,
    [id, file.root_key, file.relative_path, owner.kind, owner.id,
      generation.school_year_id, generation.generation, file.sha256, file.byte_size,
      Boolean(owner.shared)],
  )
  return result.rows[0].file_id
}

async function enqueueOwnerDeletion(client, ownerKind, ownerId) {
  const files = await client.query(
    `SELECT file_id, state, shared FROM school_year_managed_files
     WHERE owner_kind=$1 AND owner_id=$2 FOR UPDATE`,
    [ownerKind, ownerId],
  )
  if (!files.rowCount) {
    const error = new Error("Attachment has no verified managed-file ownership record")
    error.code = "FILE_OWNERSHIP_UNKNOWN"
    error.status = 409
    throw error
  }
  for (const file of files.rows) {
    if (file.shared || file.state === "UNKNOWN") {
      const error = new Error("Shared or unknown files cannot be queued for deletion")
      error.code = "FILE_DELETE_BLOCKED"
      error.status = 409
      throw error
    }
    await client.query(
      `UPDATE school_year_managed_files SET state='PENDING_DELETE' WHERE file_id=$1 AND state <> 'DELETED'`,
      [file.file_id],
    )
    await client.query(
      `INSERT INTO school_year_file_outbox (outbox_id, file_id, action, status, attempts, available_at, created_at, updated_at)
       VALUES ($1, $2, 'DELETE', 'PENDING', 0, NOW(), NOW(), NOW())
       ON CONFLICT (file_id, action) DO NOTHING`,
      [randomUUID(), file.file_id],
    )
  }
  return files.rows.map((file) => file.file_id)
}

module.exports = { configuredRoots, relativeFilePath, resolveManagedPath, inspectFile, registerInspectedFile, enqueueOwnerDeletion }
