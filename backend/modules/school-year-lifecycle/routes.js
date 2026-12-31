const express = require("express")
const requireLogin = require("../../middleware/requireLogin")
const requireRole = require("../../middleware/requireRole")
const { validateManifest } = require("./bootstrap")
const { PurgeRepository } = require("./purgeRepository")

function backupRestoreStatus(env = process.env) {
  const configured = Boolean(env.SCHOOL_YEAR_BACKUP_RESTORE_PROOF_ID)
  const verified = configured && env.SCHOOL_YEAR_BACKUP_RESTORE_VERIFIED === "true"
  return {
    configured,
    verified,
    proof_id: configured ? env.SCHOOL_YEAR_BACKUP_RESTORE_PROOF_ID : null,
    blockers: verified ? [] : [configured ? "RESTORE_PROOF_NOT_VERIFIED" : "RESTORE_PROOF_MISSING"],
  }
}

function lifecycleGate(env = process.env) {
  const backup = backupRestoreStatus(env)
  // No deployment evidence store is wired yet, so runtime env cannot clear G1.
  const inventoryVerified = false
  const g1Ready = inventoryVerified && backup.verified
  const blockers = []
  if (!inventoryVerified) blockers.push("G1_DEPLOYED_INVENTORY_UNVERIFIED")
  if (!backup.verified) blockers.push(...backup.blockers)
  if (!g1Ready) blockers.unshift("G1_BLOCKED")
  return { ready: g1Ready, blockers, backup_restore: backup }
}

function apiError(res, status, code, message, details = {}) {
  return res.status(status).json({ error: code, message, blockers: details.blockers || [], ...details })
}

function createLifecycleRouter({ pool, env = process.env, login = requireLogin, admin = requireRole(["admin"]) }) {
  if (!pool) throw new TypeError("Lifecycle routes require a PostgreSQL pool")
  const router = express.Router()
  const purgeRepository = new PurgeRepository(pool)
  router.use(login, admin)

  router.get("/status", async (_req, res) => {
    try {
      const result = await pool.query(
        `SELECT state, active_school_year_id, generation, maintenance, phase, window_id,
                cutoff_at, revision, current_operation_id
         FROM school_year_lifecycle WHERE singleton_id=1`,
      )
      const row = result.rows[0]
      if (!row) return apiError(res, 503, "LIFECYCLE_NOT_INITIALIZED", "Lifecycle control row is missing")
      let activeOperation = null
      if (row.current_operation_id) {
        const operation = await pool.query(
          `SELECT operation_id, kind, status, phase, sanitized_counts
           FROM school_year_lifecycle_operations WHERE operation_id=$1`,
          [row.current_operation_id],
        )
        if (operation.rows[0]) activeOperation = operation.rows[0]
      }
      const gate = lifecycleGate(env)
      return res.json({
        state: row.state,
        school_year_id: row.active_school_year_id,
        generation: Number(row.generation),
        maintenance: row.maintenance,
        phase: row.phase,
        window_id: row.window_id,
        active_operation: activeOperation,
        backup_restore: gate.backup_restore,
        connected_clients: [],
        gate: { can_reset: gate.ready, can_seed: gate.ready, can_activate: gate.ready, blockers: gate.blockers },
        g1: { status: gate.ready ? "READY" : "BLOCKED", blockers: gate.blockers },
      })
    } catch (error) {
      return apiError(res, 503, "LIFECYCLE_STATUS_UNAVAILABLE", "Could not read lifecycle status", { blockers: [error.message] })
    }
  })

  router.post("/preflight", async (req, res) => {
    const schoolYearId = Number(req.body?.school_year_id)
    if (!Number.isSafeInteger(schoolYearId) || schoolYearId < 1) return apiError(res, 400, "INVALID_SCHOOL_YEAR_ID", "school_year_id must be a positive integer")
    const gate = lifecycleGate(env)
    const ownershipExceptions = [{ code: "DEPLOYED_OWNERSHIP_INVENTORY_UNVERIFIED" }]
    const queueExceptions = [{ code: "SERVER_WORKER_AND_CLIENT_DRAIN_UNVERIFIED" }]
    const counts = {}
    try {
      const year = await pool.query("SELECT id FROM school_years WHERE id=$1", [schoolYearId])
      counts.target_school_year = year.rowCount
      if (!year.rowCount) gate.blockers.push("TARGET_SCHOOL_YEAR_NOT_FOUND")
      const lifecycle = await pool.query("SELECT state, active_school_year_id FROM school_year_lifecycle WHERE singleton_id=1")
      if (lifecycle.rows[0]?.state === "ACTIVE" && Number(lifecycle.rows[0].active_school_year_id) !== schoolYearId) {
        gate.blockers.push("HISTORICAL_YEAR_PREFLIGHT_NOT_AVAILABLE")
      }
      return res.json({
        school_year_id: schoolYearId,
        counts,
        ownership_exceptions: ownershipExceptions,
        queue_exceptions: queueExceptions,
        backup_restore: gate.backup_restore,
        blockers: [...new Set(gate.blockers)],
        verified: false,
      })
    } catch (error) {
      return apiError(res, 503, "PREFLIGHT_UNAVAILABLE", "Preflight could not verify the database", {
        blockers: [...new Set([...gate.blockers, "SCHEMA_OR_DATABASE_UNAVAILABLE", error.message])],
      })
    }
  })

  router.post("/bootstrap/validate", (req, res) => {
    const manifest = req.body?.manifest
    const validation = validateManifest(manifest)
    const gate = lifecycleGate(env)
    const blockers = [...validation.issues, ...gate.blockers]
    return res.json({
      valid: validation.valid && gate.ready,
      digest: validation.digest,
      blockers,
      class_count: Array.isArray(manifest?.classes) ? manifest.classes.length : 0,
      roster_count: Array.isArray(manifest?.roster) ? manifest.roster.length : 0,
      scoring_version: manifest?.scoring?.version || null,
      school_year_id: manifest?.school_year_id || null,
      batch_id: manifest?.batch_id || null,
    })
  })

  router.post("/maintenance", async (req, res) => {
    const gate = lifecycleGate(env)
    if (!gate.ready) return apiError(res, 409, "G1_BLOCKED", "Maintenance cannot be scheduled while lifecycle release gates are blocked", { blockers: gate.blockers })
    const operationId = req.body?.operation_id
    if (!operationId) return apiError(res, 400, "OPERATION_ID_REQUIRED", "operation_id is required")
    return apiError(res, 503, "MAINTENANCE_WINDOW_UNAVAILABLE", "Maintenance window transition is not implemented safely")
  })

  router.post("/resets", async (req, res) => {
    const gate = lifecycleGate(env)
    if (!gate.ready) return apiError(res, 409, "G1_BLOCKED", "Reset is blocked by lifecycle release gates", { blockers: gate.blockers })
    const operationId = req.body?.operation_id
    const schoolYearId = Number(req.body?.school_year_id)
    if (!operationId || !Number.isSafeInteger(schoolYearId) || schoolYearId < 1) return apiError(res, 400, "INVALID_RESET_REQUEST", "operation_id and school_year_id are required")
    return apiError(res, 503, "RESET_WORKER_UNAVAILABLE", "Reset worker is not available; no cutoff or purge was started")
  })

  router.get("/operations/:id", async (req, res) => {
    try {
      const lifecycle = await pool.query("SELECT state, current_operation_id FROM school_year_lifecycle WHERE singleton_id=1")
      if (lifecycle.rows[0]?.state === "ACTIVE" && lifecycle.rows[0]?.current_operation_id !== req.params.id) {
        return apiError(res, 404, "OPERATION_NOT_FOUND", "Operation details are unavailable")
      }
      const result = await pool.query(
        `SELECT operation_id, kind, status, phase, sanitized_counts
         FROM school_year_lifecycle_operations WHERE operation_id=$1`,
        [req.params.id],
      )
      if (!result.rows[0]) return apiError(res, 404, "OPERATION_NOT_FOUND", "Operation was not found")
      return res.json(result.rows[0])
    } catch (error) {
      return apiError(res, 503, "OPERATION_STATUS_UNAVAILABLE", "Could not read operation status", { blockers: [error.message] })
    }
  })

  router.post("/operations/:id/resume", async (req, res) => {
    const gate = lifecycleGate(env)
    if (!gate.ready) return apiError(res, 409, "G1_BLOCKED", "Resume is blocked by lifecycle release gates", { blockers: gate.blockers })
    try {
      const result = await pool.query(
        `SELECT operation_id, kind, status, phase FROM school_year_lifecycle_operations WHERE operation_id=$1`,
        [req.params.id],
      )
      const operation = result.rows[0]
      if (!operation) return apiError(res, 404, "OPERATION_NOT_FOUND", "Operation was not found")
      if (operation.kind === "RESET" && operation.status === "BLOCKED") {
        await purgeRepository.resumeBlocked(req.params.id)
        return res.status(202).json({ ...operation, status: "RUNNING", phase: "PREFLIGHT" })
      }
      return apiError(res, 409, "OPERATION_NOT_RESUMABLE", "Operation is not in a resumable state")
    } catch (error) {
      return apiError(res, 409, error.code || "RESUME_BLOCKED", error.message, { blockers: error.blockers || [] })
    }
  })

  router.post("/bootstrap", async (req, res) => {
    const validation = validateManifest(req.body?.manifest)
    const gate = lifecycleGate(env)
    if (!validation.valid) return apiError(res, 400, "MANIFEST_INVALID", "Manifest validation failed", { blockers: validation.issues })
    if (!gate.ready) return apiError(res, 409, "G1_BLOCKED", "Seed is blocked by lifecycle release gates", { blockers: gate.blockers })
    return apiError(res, 409, "PREFLIGHT_NOT_PASSED", "Bootstrap requires a durable successful preflight record; no seed was imported", {
      blockers: ["PREFLIGHT_NOT_PASSED", "INITIALIZING_TRANSITION_UNAVAILABLE"],
    })
  })

  router.post("/activate", async (_req, res) => {
    const gate = lifecycleGate(env)
    if (!gate.ready) return apiError(res, 409, "G1_BLOCKED", "Activation is blocked by lifecycle release gates", { blockers: gate.blockers })
    return apiError(res, 409, "ACTIVATION_PRECONDITIONS_UNAVAILABLE", "Activation requires complete reset and seed verification; no transition was performed")
  })

  return router
}

module.exports = { createLifecycleRouter, lifecycleGate, backupRestoreStatus }
