const { AsyncLocalStorage } = require("async_hooks")
const crypto = require("crypto")

const requestContext = new AsyncLocalStorage()

class GenerationFenceError extends Error {
  constructor(code, message, status = 409) {
    super(message)
    this.name = "GenerationFenceError"
    this.code = code
    this.status = status
  }
}

function getEnvelope(req) {
  const body = req.body && typeof req.body === "object" ? req.body : {}
  const operationId = body.operation_id ?? req.get?.("x-operation-id") ?? null
  const bodyForHash = { ...body }
  delete bodyForHash.payload_hash
  const payloadHash = body.payload_hash ?? req.get?.("x-payload-hash") ?? (operationId
    ? `sha256:${crypto.createHash("sha256").update(JSON.stringify(sortObject(bodyForHash))).digest("hex")}`
    : null)
  return {
    school_year_id: body.school_year_id ?? req.get?.("x-school-year-id"),
    generation: body.generation ?? req.get?.("x-school-year-generation"),
    generation_capability: body.generation_capability ?? req.get?.("x-generation-capability") ?? null,
    installation_id: body.installation_id ?? req.get?.("x-installation-id") ?? null,
    owner_class: req.session?.user?.class_name || null,
    operation_id: operationId,
    payload_hash: payloadHash,
  }
}

function generationCapabilityClaims({ schoolYearId, generation, ownerClass, installationId }) {
  return { version: 1, school_year_id: Number(schoolYearId), generation: Number(generation), owner_class: String(ownerClass), installation_id: String(installationId) }
}

function signGenerationCapability(claims) {
  const secret = process.env.SESSION_SECRET
  if (!secret) return null
  const payload = Buffer.from(JSON.stringify(generationCapabilityClaims(claims))).toString("base64url")
  const signature = crypto.createHmac("sha256", secret).update(`edp.school-year-generation.v1\0${payload}`).digest("base64url")
  return `v1.${payload}.${signature}`
}

function verifyGenerationCapability(envelope) {
  if (!envelope?.generation_capability) return true
  if (!envelope.installation_id || !envelope.owner_class) return false
  const [version, payload, signature, extra] = String(envelope.generation_capability).split(".")
  const secret = process.env.SESSION_SECRET
  if (version !== "v1" || !payload || !signature || extra || !secret) return false
  const expected = crypto.createHmac("sha256", secret).update(`edp.school-year-generation.v1\0${payload}`).digest()
  let supplied
  try {
    supplied = Buffer.from(signature, "base64url")
  } catch {
    return false
  }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return false
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))
    const expectedClaims = generationCapabilityClaims({
      schoolYearId: envelope.school_year_id,
      generation: envelope.generation,
      ownerClass: envelope.owner_class,
      installationId: envelope.installation_id,
    })
    return JSON.stringify(claims) === JSON.stringify(expectedClaims)
  } catch {
    return false
  }
}

function sortObject(value) {
  if (Array.isArray(value)) return value.map(sortObject)
  if (!value || typeof value !== "object") return value
  return Object.keys(value).sort().reduce((result, key) => {
    result[key] = sortObject(value[key])
    return result
  }, {})
}

function generationFenceRequestContext(req, res, next) {
  const isRead = ["GET", "HEAD", "OPTIONS"].includes(String(req.method || "").toUpperCase())
  requestContext.run({ envelope: isRead ? { server_derived: true } : getEnvelope(req) }, next)
}

function currentGenerationEnvelope() {
  return requestContext.getStore()?.envelope || null
}

function currentRequestUsesServerGeneration() {
  return currentGenerationEnvelope()?.server_derived === true
}

async function assertSchoolYearGeneration(client, envelope) {
  const generation = Number(envelope?.generation)
  const schoolYearId = Number(envelope?.school_year_id)
  if (!Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(schoolYearId) || schoolYearId < 1) {
    throw new GenerationFenceError("GENERATION_REQUIRED", "A valid school year and generation are required.", 428)
  }

  const lifecycle = await client.query(
    `SELECT state, active_school_year_id, generation, maintenance
     FROM school_year_lifecycle
     WHERE singleton_id = 1
     FOR SHARE`,
  )
  const current = lifecycle.rows[0]
  if (!current || current.state !== "ACTIVE" || current.maintenance) {
    throw new GenerationFenceError("MAINTENANCE_MODE", "School year mutations are temporarily unavailable.", 503)
  }
  if (Number(current.generation) !== generation || Number(current.active_school_year_id) !== schoolYearId) {
    throw new GenerationFenceError("GENERATION_CLOSED", "This queued operation belongs to a closed school year generation.")
  }
  if (!verifyGenerationCapability(envelope)) {
    throw new GenerationFenceError("GENERATION_CAPABILITY_INVALID", "The generation capability is invalid or belongs to another installation.")
  }
  return { generation, schoolYearId }
}

async function assertCurrentSchoolYearGeneration(client) {
  const lifecycle = await client.query(
    `SELECT state, active_school_year_id, generation, maintenance
     FROM school_year_lifecycle WHERE singleton_id = 1 FOR SHARE`,
  )
  const current = lifecycle.rows[0]
  if (!current || current.state !== "ACTIVE" || current.maintenance || !current.active_school_year_id) {
    throw new GenerationFenceError("MAINTENANCE_MODE", "School year mutations are temporarily unavailable.", 503)
  }
  return { school_year_id: Number(current.active_school_year_id), generation: Number(current.generation) }
}

async function withSchoolYearGenerationFence(pool, envelope, mutate) {
  const generation = Number(envelope?.generation)
  const schoolYearId = Number(envelope?.school_year_id)
  if (!Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(schoolYearId) || schoolYearId < 1) {
    throw new GenerationFenceError("GENERATION_REQUIRED", "A valid school year and generation are required.", 428)
  }

  const operationId = envelope.operation_id || null
  const payloadHash = envelope.payload_hash || null
  if ((operationId && !payloadHash) || (!operationId && payloadHash)) {
    throw new GenerationFenceError("IDEMPOTENCY_INVALID", "Operation ID and payload hash must be supplied together.", 400)
  }
  if (payloadHash && !/^sha256:[a-f0-9]{64}$/.test(payloadHash)) {
    throw new GenerationFenceError("IDEMPOTENCY_INVALID", "Payload hash must use the versioned SHA-256 format.", 400)
  }

  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    await assertSchoolYearGeneration(client, envelope)

    if (operationId) {
      await client.query(
        `INSERT INTO school_year_generation_operations
           (generation, operation_id, school_year_id, payload_hash)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (generation, operation_id) DO NOTHING`,
        [generation, operationId, schoolYearId, payloadHash],
      )
      const prior = await client.query(
        `SELECT payload_hash, response_json, completed_at
         FROM school_year_generation_operations
         WHERE generation = $1 AND operation_id = $2
         FOR UPDATE`,
        [generation, operationId],
      )
      const operation = prior.rows[0]
      if (operation.payload_hash !== payloadHash) {
        throw new GenerationFenceError("IDEMPOTENCY_CONFLICT", "Operation ID was already used with a different payload.")
      }
      if (operation.completed_at !== null) {
        await client.query("COMMIT")
        return { replayed: true, response: operation.response_json }
      }
    }

    const response = await mutate(client)
    if (operationId) {
      await client.query(
        `UPDATE school_year_generation_operations
         SET response_json = $3::jsonb, completed_at = NOW()
         WHERE generation = $1 AND operation_id = $2`,
        [generation, operationId, JSON.stringify(response)],
      )
    }
    await client.query("COMMIT")
    return { replayed: false, response }
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

async function withCurrentSchoolYearGenerationFence(pool, mutate) {
  const client = await pool.connect()
  try {
    await client.query("BEGIN")
    const envelope = await assertCurrentSchoolYearGeneration(client)
    const response = await mutate(client, envelope)
    await client.query("COMMIT")
    return response
  } catch (error) {
    await client.query("ROLLBACK")
    throw error
  } finally {
    client.release()
  }
}

async function assertGenerationEnvelope(pool, envelope) {
  const result = await withSchoolYearGenerationFence(pool, {
    school_year_id: envelope?.school_year_id,
    generation: envelope?.generation,
  }, async () => true)
  return result.response
}

async function beginFencedTransaction(client, envelope) {
  await client.query("BEGIN")
  if (envelope?.server_derived) return assertCurrentSchoolYearGeneration(client)
  return assertSchoolYearGeneration(client, envelope)
}

module.exports = {
  GenerationFenceError,
  signGenerationCapability,
  assertSchoolYearGeneration,
  assertGenerationEnvelope,
  beginFencedTransaction,
  assertCurrentSchoolYearGeneration,
  currentGenerationEnvelope,
  currentRequestUsesServerGeneration,
  generationFenceRequestContext,
  withCurrentSchoolYearGenerationFence,
  withSchoolYearGenerationFence,
}
