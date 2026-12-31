const crypto = require("crypto")

const MANIFEST_VERSION = 1

function canonicalize(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(",")}}`
  }
  return JSON.stringify(value)
}

function manifestDigest(manifest) {
  const { digest, ...payload } = manifest
  return `sha256:${crypto.createHash("sha256").update(canonicalize(payload)).digest("hex")}`
}

function validateManifest(manifest) {
  const issues = []
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) return { valid: false, issues: ["manifest must be an object"] }
  if (manifest.version !== MANIFEST_VERSION) issues.push(`version must be ${MANIFEST_VERSION}`)
  if (!Number.isSafeInteger(Number(manifest.school_year_id)) || Number(manifest.school_year_id) < 1) issues.push("school_year_id must be a positive integer")
  if (typeof manifest.batch_id !== "string" || !manifest.batch_id.trim()) issues.push("batch_id is required")
  if (!Array.isArray(manifest.classes) || manifest.classes.length === 0) issues.push("classes must be a non-empty array")
  if (!Array.isArray(manifest.roster) || !Array.isArray(manifest.assignments)) issues.push("roster and assignments must be arrays")
  else if (manifest.assignments.length === 0) issues.push("at least one schedule assignment is required")
  if (!Array.isArray(manifest.permissions) || manifest.permissions.length === 0) issues.push("permissions must be explicitly provided")
  if (!manifest.scoring || !Array.isArray(manifest.scoring.rules)) issues.push("scoring.rules must be explicitly provided")
  if (issues.length) return { valid: false, issues }

  const classKeys = new Set()
  const names = new Set()
  for (const row of manifest.classes) {
    if (!row || typeof row.key !== "string" || !row.key.trim() || typeof row.name !== "string" || !row.name.trim()) issues.push("each class requires a key and name")
    else if (classKeys.has(row.key)) issues.push(`duplicate class key: ${row.key}`)
    else {
      classKeys.add(row.key)
      const normalizedName = row.name.trim().toLocaleLowerCase("vi")
      if (names.has(normalizedName)) issues.push(`duplicate class name in school year: ${row.name}`)
      names.add(normalizedName)
    }
  }
  for (const row of manifest.roster) {
    if (!Number.isSafeInteger(Number(row?.account_id)) || !classKeys.has(row?.class_key)) issues.push("each roster row must map an account_id to an explicit class_key")
  }
  const accountIds = manifest.roster.map((row) => Number(row.account_id))
  if (new Set(accountIds).size !== accountIds.length) issues.push("each account may appear once in roster mapping")
  for (const row of manifest.assignments) {
    if (!classKeys.has(row?.red_class_key) || !classKeys.has(row?.duty_class_key) || !Number.isSafeInteger(Number(row?.week_id)) || !row?.effective_date) issues.push("each assignment must reference manifest classes and include week_id/effective_date")
  }
  for (const row of manifest.permissions) {
    if (!classKeys.has(row?.class_key) || typeof row?.role !== "string" || !row.role.trim() || row.allowed !== true) issues.push("each permission must explicitly allow a role for a manifest class")
  }
  if (!manifest.scoring.version || !Array.isArray(manifest.scoring.rules)) issues.push("scoring version and rules are required")
  const actualDigest = manifestDigest(manifest)
  if (manifest.digest !== actualDigest) issues.push(`digest mismatch: expected ${actualDigest}`)
  return { valid: issues.length === 0, issues, digest: actualDigest }
}

async function importBootstrap(repository, manifest) {
  const validation = validateManifest(manifest)
  if (!validation.valid) {
    const error = new Error(`Manifest validation failed: ${validation.issues.join("; ")}`)
    error.code = "MANIFEST_INVALID"
    error.issues = validation.issues
    throw error
  }
  if (!repository || typeof repository.importBatch !== "function") throw new TypeError("A bootstrap repository is required")
  return repository.importBatch(manifest, validation.digest)
}

module.exports = { MANIFEST_VERSION, canonicalize, manifestDigest, validateManifest, importBootstrap }
