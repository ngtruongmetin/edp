const crypto = require("crypto")
const express = require("express")
const fs = require("fs")
const multer = require("multer")

const { pool } = require("../../config/database")
const requireLogin = require("../../middleware/requireLogin")
const requireRole = require("../../middleware/requireRole")
const time = require("../../utils/time")
const {
  DUTY_EVIDENCE_DIRECTORY,
  DUTY_EVIDENCE_LIMIT,
  DUTY_EVIDENCE_MAX_BYTES,
  DUTY_EVIDENCE_TYPES,
  DUTY_SIGNATURE_DIRECTORY,
  enqueueDutyFileDeletion,
  inspectDutyFile,
  registerDutyFile,
  sanitizeDutyEvidenceFileName,
  writeDutyImage,
} = require("./dutyFiles")
const { httpError } = require("./pinVerification")
const SystemSettingService = require("../system-settings/service")
const { effectiveViolationScoreSql } = require("../../utils/absenceEvidenceScoring")
const { loadCurrentScoringRules } = require("../school-year-lifecycle/scoringSnapshot")
const { getLimitedEditCategories } = require("../../utils/limitedEditCategories")
const { statusForWeek } = require("../../utils/weekState")
const {
  assertGenerationEnvelope,
  currentGenerationEnvelope,
  GenerationFenceError,
  generationFenceRequestContext,
  signGenerationCapability,
} = require("../../utils/schoolYearGenerationFence")
const { withOfflineDutyTransaction } = require("./offlineGenerationWriter")
const { materializeDateWithClient } = require("./materializer")

const router = express.Router()
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { files: 1, fileSize: DUTY_EVIDENCE_MAX_BYTES },
  fileFilter(_req, file, callback) {
    if (!DUTY_EVIDENCE_TYPES.has(String(file.mimetype || "").toLowerCase())) {
      return callback(httpError(400, "Ảnh chỉ hỗ trợ JPG, PNG hoặc WebP."))
    }
    callback(null, true)
  },
})

const SIGNATURE_MAX_LENGTH = 120000

function parseSignatureInput(req) {
  const raw = String(req.body?.signature_svg || "").trim()
  if (!raw) return null
  if (raw.length > SIGNATURE_MAX_LENGTH || /<\s*(script|foreignObject|iframe|object|image)\b/i.test(raw) || /\bon[a-z]+\s*=|javascript\s*:/i.test(raw)) {
    throw httpError(400, "Chữ ký không hợp lệ.")
  }
  if (!/<svg\b/i.test(raw) || !/<path\b/i.test(raw) || !/\bd\s*=\s*[\"'][^\"']+/i.test(raw)) {
    throw httpError(400, "Chữ ký không hợp lệ.")
  }
  const width = Number(req.body?.signature_width || 600)
  const height = Number(req.body?.signature_height || 240)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 2000 || height > 1200) {
    throw httpError(400, "Kích thước chữ ký không hợp lệ.")
  }
  return { svg: raw, width, height }
}

router.use(generationFenceRequestContext, requireLogin, requireRole(["co_do"]))
router.use(async (req, res, next) => {
  try {
    const enabled = SystemSettingService.isEnabled(await SystemSettingService.get("offline_duty_enabled", "1"), true)
    if (!enabled) return res.status(403).json({ error: "Chế độ đi trực ngoại tuyến đang tắt." })
    next()
  } catch (error) {
    next(error)
  }
})

function assertUuid(value, fieldName) {
  const normalized = String(value || "").trim()
  if (!UUID_PATTERN.test(normalized)) throw httpError(400, `${fieldName} không hợp lệ.`)
  return normalized
}

function handleRoute(handler) {
  return async (req, res) => {
    try {
      await handler(req, res)
    } catch (error) {
      console.error("[duty/offline]", error)
      res.status(error.status || 500).json({ code: error.code, error: error.message || "Không thể đồng bộ Phiếu trực." })
    }
  }
}

function uploadSingle(fieldName) {
  return (req, res, next) => {
    imageUpload.single(fieldName)(req, res, (error) => {
      if (!error) return next()
      res.status(error.status || (error instanceof multer.MulterError ? 400 : 500)).json({
        error: error.message || "Không thể đọc ảnh.",
      })
    })
  }
}

async function transaction(work) {
  return withOfflineDutyTransaction(pool, currentGenerationEnvelope(), work)
}

async function assertRequestGeneration() {
  await assertGenerationEnvelope(pool, currentGenerationEnvelope())
}

async function getOwnedSession(client, clientId, redClass) {
  const result = await client.query(
    `
      SELECT s.*
      FROM duty_session_client_ids identity
      JOIN duty_sessions s ON s.id = identity.session_id
      WHERE identity.client_id = $1 AND identity.red_class = $2 AND s.red_class = $2
      LIMIT 1
    `,
    [clientId, redClass],
  )
  const session = result.rows[0]
  if (!session) throw httpError(404, "Không tìm thấy Phiếu trực.")
  if (session.status === "signed" && !session.signed_snapshot_hash) {
    session.signed_snapshot_hash = await computeViolationHash(client, session.id)
    await client.query(`UPDATE duty_sessions SET signed_snapshot_hash = $1 WHERE id = $2`, [session.signed_snapshot_hash, session.id])
  }
  return session
}

async function ensureWeekOpen(client, weekId) {
  const result = await client.query(
    `SELECT w.status, w.end_datetime, w.end_date, c.closed_at FROM schedule_weeks w LEFT JOIN week_closings c ON c.week_id = w.id WHERE w.id = $1 LIMIT 1`,
    [weekId],
  )
  const week = result.rows[0]
  if (!week) throw httpError(404, "Week not found")
  if (week.closed_at || week.status === "summarized") throw httpError(403, "Week closed")
  if (week.status !== "limited_edit" && (week.end_datetime || `${week.end_date} 23:59:59`) <= time.now()) {
    await client.query(`UPDATE schedule_weeks SET status='limited_edit' WHERE id=$1 AND status <> 'summarized'`, [weekId])
  }
}

async function ensureAttendanceCategory(client, weekId, ruleId, previousRuleId = null) {
  const weekResult = await client.query(`SELECT status FROM schedule_weeks WHERE id=$1 LIMIT 1`, [weekId])
  if (weekResult.rows[0]?.status !== "limited_edit") return
  const ids = [...new Set([Number(ruleId), previousRuleId ? Number(previousRuleId) : null].filter(Boolean))]
  const rules = await client.query(`SELECT id, category FROM rules WHERE id = ANY($1::integer[])`, [ids])
  const categories = await getLimitedEditCategories()
  if (rules.rows.length !== ids.length || rules.rows.some((row) => !categories.includes(String(row.category || "").trim()))) {
    throw httpError(403, "Only attendance rules can be edited after the duty period")
  }
}

async function findCompletedOperation(client, operationId, clientId, operationType, redClass) {
  const owner = await client.query(`SELECT s.id FROM duty_session_client_ids identity
    JOIN duty_sessions s ON s.id=identity.session_id
    WHERE identity.client_id=$1 AND identity.red_class=$2 AND s.red_class=$2 LIMIT 1`, [clientId, redClass])
  if (!owner.rows[0]) throw httpError(404, "Kh?ng t?m th?y Phi?u tr?c.")
  const result = await client.query(
    `
      SELECT response_json
      FROM duty_offline_operations
      WHERE operation_id = $1 AND session_client_id = $2 AND operation_type = $3
      LIMIT 1
    `,
    [operationId, clientId, operationType],
  )
  return result.rows[0]?.response_json || null
}

async function completeOperation(client, operationId, clientId, operationType, response) {
  const result = await client.query(
    `
      INSERT INTO duty_offline_operations
        (operation_id, session_client_id, operation_type, response_json, created_at)
      VALUES ($1, $2, $3, $4::jsonb, $5)
      ON CONFLICT (operation_id) DO NOTHING
      RETURNING operation_id
    `,
    [operationId, clientId, operationType, JSON.stringify(response), time.now()],
  )
  if (!result.rows[0]) throw httpError(409, "operation_id đã được sử dụng cho thao tác khác.")
}

async function computeViolationHash(client, sessionId) {
  const result = await client.query(
    `
      SELECT rule_id, quantity, note
      FROM duty_violations
      WHERE session_id = $1
      ORDER BY rule_id ASC, note ASC, id ASC
    `,
    [sessionId],
  )
  const normalized = result.rows.map((row) => ({
    rule_id: Number(row.rule_id),
    quantity: Number(row.quantity || 0),
    note: String(row.note || ""),
  }))
  const evidenceResult = await client.query(
    `SELECT file_path, file_name, mime_type, byte_size, sort_order FROM duty_evidence_images WHERE session_id=$1 ORDER BY sort_order ASC, id ASC`,
    [sessionId],
  )
  return crypto.createHash("sha256").update(JSON.stringify({
    violations: normalized,
    evidences: evidenceResult.rows.map((row) => ({
      file_path: String(row.file_path || ""),
      file_name: String(row.file_name || ""),
      mime_type: String(row.mime_type || ""),
      byte_size: Number(row.byte_size || 0),
      sort_order: Number(row.sort_order || 0),
    })),
  })).digest("hex")
}

async function markEdited(client, session, action, user, metadata = {}) {
  let statusChanged = false
  let previousStatus = null
  let newStatus = null
  if (session.signed_snapshot_hash) {
    const currentHash = await computeViolationHash(client, session.id)
    if (currentHash !== session.signed_snapshot_hash) {
      await client.query(`UPDATE duty_sessions SET status = 'draft', signed_at = NULL WHERE id = $1`, [session.id])
      statusChanged = session.status === "signed"
      previousStatus = session.status
      newStatus = "draft"
    }
  }
  await client.query(
    `INSERT INTO duty_revision_logs (session_id, action, created_at, actor_id, actor_role, metadata) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
    [session.id, action, time.now(), user?.class_id || null, user?.role || null, JSON.stringify({ actor_name: user?.username || user?.class_name || null, ...metadata, status_changed: statusChanged, previous_status: previousStatus, new_status: newStatus })],
  )
}

function offlineDataVersion(snapshot) {
  return crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex")
}

function snapshotValidUntil(week) {
  return week?.end_datetime
    ? `${String(week.end_datetime).replace(" ", "T")}+07:00`
    : week?.end_date
      ? `${week.end_date}T23:59:59+07:00`
      : null
}

async function buildOfflineSnapshot(ownerClass, installationId) {
  const now = time.now()
  const [weekResult, classesResult, lifecycleResult] = await Promise.all([
    pool.query(
      `
        SELECT id, week_number, start_date, end_date, start_datetime, end_datetime, status
        FROM schedule_weeks
        WHERE COALESCE(start_datetime, start_date || ' 00:00:00') <= $1
          AND COALESCE(end_datetime, end_date || ' 23:59:59') >= $1
        ORDER BY week_number DESC
        LIMIT 1
      `,
      [now],
    ),
    pool.query(
      `
        SELECT
          c.id,
          c.name,
          c.grade,
          c.is_active,
          a.id AS account_id,
          a.pin_ban_can_su AS pin_hash,
          COALESCE(a.pin_version, 1) AS pin_version
        FROM classes c
        LEFT JOIN accounts a ON a.class_id = c.id
        WHERE c.is_active = 1
        ORDER BY c.grade ASC, c.name ASC
      `,
    ),
    pool.query(`SELECT state, active_school_year_id, generation, maintenance FROM school_year_lifecycle WHERE singleton_id = 1`),
  ])

  const lifecycle = lifecycleResult.rows[0]
  if (!lifecycle || lifecycle.state !== "ACTIVE" || lifecycle.maintenance) {
    throw new GenerationFenceError("MAINTENANCE_MODE", "School year mutations are temporarily unavailable.", 503)
  }
  const scoringRules = await loadCurrentScoringRules(pool)
  const schoolYearId = Number(lifecycle?.active_school_year_id || 0)
  const generation = Number(lifecycle?.generation)
  if (!schoolYearId || !UUID_PATTERN.test(String(installationId || ""))) {
    throw new GenerationFenceError("GENERATION_REQUIRED", "A valid installation ID is required to bootstrap offline Duty.", 428)
  }
  const capability = schoolYearId
    ? signGenerationCapability({ schoolYearId, generation, ownerClass, installationId })
    : null
  if (!capability) throw new GenerationFenceError("GENERATION_CAPABILITY_INVALID", "Server generation capability signing is unavailable.", 503)
  const generationContext = capability
    ? { school_year_id: schoolYearId, generation, generation_capability: capability, installation_id: installationId }
    : null

  const rawWeek = weekResult.rows[0] || null
  const week = rawWeek ? { ...rawWeek, status: statusForWeek(rawWeek) } : null
  const assignmentsResult = week
    ? await pool.query(
      `SELECT red_class, duty_class FROM schedule_assignments_for_date($1, $2) WHERE red_class = $3 LIMIT 1`,
      [week.id, time.today(), ownerClass],
    )
    : { rows: [] }

  const assignedDutyClass = assignmentsResult.rows[0]?.duty_class
  const classes = classesResult.rows.filter((row) => assignedDutyClass && row.name === assignedDutyClass).map((row) => ({
    id: Number(row.id),
    name: row.name,
    grade: Number(row.grade || 0),
    is_active: Number(row.is_active || 0),
  }))
  const committees = classesResult.rows.filter((row) => assignedDutyClass && row.name === assignedDutyClass).map((row) => ({
    account_id: Number(row.account_id || 0),
    class_id: Number(row.id),
    class_name: row.name,
    pin_hash: String(row.pin_hash || ""),
    pin_version: Number(row.pin_version || 1),
  }))

  const versionedData = {
    version: 1,
    owner_class: ownerClass,
    ...(generationContext || {}),
    week,
    assignments: assignmentsResult.rows,
    classes,
    committees,
    rules: scoringRules.map((row) => ({
      id: Number(row.id),
      category: row.category,
      name: row.name,
      score_delta: Number(row.score_delta || 0),
    })),
  }

  return {
    ...versionedData,
    data_version: offlineDataVersion(versionedData),
    generated_at: time.now(),
    valid_until: week ? [snapshotValidUntil(week), `${time.today()}T23:59:59+07:00`].filter(Boolean).sort()[0] : null,
  }
}

router.get("/manifest", handleRoute(async (req, res) => {
  const ownerClass = String(req.session.user.class_name || "").trim()
  const snapshot = await buildOfflineSnapshot(ownerClass, req.get("x-installation-id"))
  res.set("Cache-Control", "no-store")
  res.json({
    version: snapshot.version,
    data_version: snapshot.data_version,
    generated_at: snapshot.generated_at,
    valid_until: snapshot.valid_until,
    owner_class: snapshot.owner_class,
    week_id: snapshot.week?.id || null,
    school_year_id: snapshot.school_year_id,
    generation: snapshot.generation,
    generation_capability: snapshot.generation_capability,
    installation_id: snapshot.installation_id,
  })
}))

router.get("/bootstrap", handleRoute(async (req, res) => {
  const ownerClass = String(req.session.user.class_name || "").trim()
  const snapshot = await buildOfflineSnapshot(ownerClass, req.get("x-installation-id"))
  res.set("Cache-Control", "no-store")
  res.json(snapshot)
}))

router.post("/operations/status", handleRoute(async (req, res) => {
  const operationIds = Array.isArray(req.body.operation_ids)
    ? [...new Set(req.body.operation_ids.map((value) => assertUuid(value, "operation_id")))].slice(0, 100)
    : []
  const knownSessionClientIds = Array.isArray(req.body.known_session_client_ids)
    ? [...new Set(req.body.known_session_client_ids.map((value) => assertUuid(value, "client_id")))].slice(0, 100)
    : []

  const [operationResult, sessionResult] = await Promise.all([
    operationIds.length
      ? pool.query(
        `
          SELECT operation.operation_id, operation.operation_type, operation.response_json
          FROM duty_offline_operations operation
          JOIN duty_session_client_ids identity
            ON identity.client_id = operation.session_client_id
          WHERE operation.operation_id = ANY($1::uuid[])
            AND identity.red_class = $2
          ORDER BY operation.created_at ASC
        `,
        [operationIds, req.session.user.class_name],
      )
      : { rows: [] },
    knownSessionClientIds.length
      ? pool.query(
        `
          SELECT client_id
          FROM duty_session_client_ids
          WHERE client_id = ANY($1::uuid[])
            AND red_class = $2
        `,
        [knownSessionClientIds, req.session.user.class_name],
      )
      : { rows: [] },
  ])
  const existingSessionClientIds = new Set(sessionResult.rows.map((row) => row.client_id))

  res.json({
    completed: operationResult.rows.map((row) => ({
      operation_id: row.operation_id,
      operation_type: row.operation_type,
      response: row.response_json,
    })),
    deleted_session_client_ids: knownSessionClientIds.filter((clientId) => !existingSessionClientIds.has(clientId)),
  })
}))

router.post("/sessions", handleRoute(async (req, res) => {
  const clientId = assertUuid(req.body.client_id, "client_id")
  const redClass = req.session.user.class_name
  const date = String(req.body.date || "").trim()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw httpError(400, "Ngày trực không hợp lệ.")
  if (date > time.today()) throw httpError(400, "Không thể tạo phiếu cho ngày trong tương lai.")
  const claimedDutyClass = String(req.body.duty_class || "").trim()
  if (!claimedDutyClass) throw httpError(409, "Thiếu lớp được trực trong phiếu ngoại tuyến. Hãy cập nhật ứng dụng và thử đồng bộ lại.")

  const result = await transaction(async (client) => {
    const aliasResult = await client.query(
      `
        SELECT s.id, s.status, s.date, s.week_id, s.red_class, s.duty_class
        FROM duty_session_client_ids identity
        JOIN duty_sessions s ON s.id = identity.session_id
        WHERE identity.client_id = $1 AND identity.red_class = $2
        LIMIT 1
      `,
      [clientId, redClass],
    )
    if (aliasResult.rows[0]) {
      if (aliasResult.rows[0].date !== date || aliasResult.rows[0].duty_class !== claimedDutyClass) throw httpError(409, "Phiếu ngoại tuyến không khớp với phiếu đã lưu. Liên hệ quản trị viên.")
      return { ...aliasResult.rows[0], existing: true }
    }

    const weekResult = await client.query(
      `
        SELECT * FROM schedule_weeks
        WHERE COALESCE(start_datetime, start_date || ' 00:00:00') <= $1
          AND COALESCE(end_datetime, end_date || ' 23:59:59') >= $1
        ORDER BY week_number DESC LIMIT 1
      `,
      [`${date} 23:59:59`],
    )
    const week = weekResult.rows[0]
    if (!week) throw httpError(400, "Không có tuần học cho ngày trực.")
    await ensureWeekOpen(client, week.id)

    const assignmentResult = await client.query(
      `SELECT duty_class FROM schedule_assignments_for_date($1, $2) WHERE red_class = $3 LIMIT 1`,
      [week.id, date, redClass],
    )
    const dutyClass = assignmentResult.rows[0]?.duty_class
    if (!dutyClass) throw httpError(400, "Không có phân công trực.")
    if (dutyClass !== claimedDutyClass) throw httpError(409, "Lịch trực đã thay đổi; phiếu ngoại tuyến không khớp lớp được phân công. Liên hệ quản trị viên.")

    await materializeDateWithClient(client, { weekId: week.id, date, redClass }, currentGenerationEnvelope())
    let sessionResult = await client.query(
      `
        INSERT INTO duty_sessions
          (client_id, week_id, date, red_class, duty_class, status, created_at)
        VALUES ($1, $2, $3, $4, $5, 'draft', $6)
        ON CONFLICT (week_id, date, red_class) DO NOTHING
        RETURNING id, status, date, week_id, red_class, duty_class
      `,
      [clientId, week.id, date, redClass, dutyClass, req.body.created_at || time.now()],
    )
    let session = sessionResult.rows[0]
    const created = Boolean(session)
    if (!session) {
      sessionResult = await client.query(
        `SELECT id, status, date, week_id, red_class, duty_class FROM duty_sessions WHERE week_id = $1 AND date = $2 AND red_class = $3 LIMIT 1`,
        [week.id, date, redClass],
      )
      session = sessionResult.rows[0]
      if (!session || session.duty_class !== claimedDutyClass) throw httpError(409, "Phiếu đã lưu có lớp được trực khác. Liên hệ quản trị viên.")
      await client.query(`UPDATE duty_sessions SET client_id = COALESCE(client_id, $1) WHERE id = $2`, [clientId, session.id])
    }

    await client.query(
      `
        INSERT INTO duty_session_client_ids (client_id, session_id, red_class, created_at)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (client_id) DO NOTHING
      `,
      [clientId, session.id, redClass, time.now()],
    )
    return { ...session, existing: !created }
  })

  res.json({ success: true, session_id: result.id, session: result })
}))

router.post("/sessions/claim", handleRoute(async (req, res) => {
  const clientId = assertUuid(req.body.client_id, "client_id")
  const sessionId = Number(req.body.session_id || 0)
  const redClass = req.session.user.class_name
  if (!sessionId) throw httpError(400, "Thiếu Phiếu trực.")

  const result = await transaction(async (client) => {
    const sessionResult = await client.query(
      `SELECT s.id, s.client_id, s.week_id FROM duty_sessions s
       JOIN schedule_weeks w ON w.id = s.week_id
       JOIN months m ON m.id = w.month_id
       JOIN semesters sem ON sem.id = m.semester_id
       WHERE s.id = $1 AND s.red_class = $2
         AND sem.school_year_id = $3 AND s.generation = $4
       FOR SHARE OF w`,
      [sessionId, redClass, currentGenerationEnvelope().school_year_id, currentGenerationEnvelope().generation],
    )
    const session = sessionResult.rows[0]
    if (!session) throw httpError(404, "Không tìm thấy Phiếu trực.")
    await client.query(`UPDATE duty_sessions SET client_id = COALESCE(client_id, $1) WHERE id = $2`, [clientId, sessionId])
    await client.query(
      `
        INSERT INTO duty_session_client_ids (client_id, session_id, red_class, created_at)
        VALUES ($1, $2, $3, $4)
        ON CONFLICT (client_id) DO NOTHING
      `,
      [clientId, sessionId, redClass, time.now()],
    )
    return { client_id: clientId, session_id: sessionId }
  })
  res.json({ success: true, ...result })
}))

router.post("/sessions/:clientId/violations", handleRoute(async (req, res) => {
  const clientId = assertUuid(req.params.clientId, "client_id")
  const operationId = assertUuid(req.body.operation_id, "operation_id")
  const violationClientId = assertUuid(req.body.violation_client_id, "violation_client_id")
  const ruleId = Number(req.body.rule_id || 0)
  const quantity = Number(req.body.quantity || 1)
  const note = String(req.body.note || "").trim()
  if (!ruleId || !Number.isFinite(quantity) || quantity < 1 || !note) throw httpError(400, "Dữ liệu vi phạm không hợp lệ.")

  const response = await transaction(async (client) => {
    const completed = await findCompletedOperation(client, operationId, clientId, "add_violation", req.session.user.class_name)
    if (completed) return completed
    const session = await getOwnedSession(client, clientId, req.session.user.class_name)
    await ensureWeekOpen(client, session.week_id)
    await ensureAttendanceCategory(client, session.week_id, ruleId)
    const ruleResult = await client.query(`SELECT id, name, score_delta FROM rules WHERE id = $1 AND is_active = 1 LIMIT 1`, [ruleId])
    if (!ruleResult.rows[0]) throw httpError(400, "Lỗi vi phạm không còn tồn tại.")
    const violationResult = await client.query(
      `
        INSERT INTO duty_violations (client_id, session_id, rule_id, score_delta_snapshot, quantity, note)
        VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (client_id) DO UPDATE SET client_id = EXCLUDED.client_id
        RETURNING id
      `,
      [violationClientId, session.id, ruleId, ruleResult.rows[0].score_delta, quantity, note],
    )
    const result = { success: true, id: violationResult.rows[0].id, violation_client_id: violationClientId, score_delta: Number(ruleResult.rows[0].score_delta) }
    await markEdited(client, session, "offline:add_violation", req.session.user, { rule_id: ruleId, rule_name: ruleResult.rows[0].name, quantity, note, operation_id: operationId })
    await completeOperation(client, operationId, clientId, "add_violation", result)
    return result
  })
  res.json(response)
}))

router.post("/sessions/:clientId/violations/delete", handleRoute(async (req, res) => {
  const clientId = assertUuid(req.params.clientId, "client_id")
  const operationId = assertUuid(req.body.operation_id, "operation_id")
  const violationId = Number(req.body.violation_id || 0)
  const violationClientId = req.body.violation_client_id
    ? assertUuid(req.body.violation_client_id, "violation_client_id")
    : null
  if (!violationId && !violationClientId) throw httpError(400, "Vi phạm không hợp lệ.")

  const response = await transaction(async (client) => {
    const completed = await findCompletedOperation(client, operationId, clientId, "delete_violation", req.session.user.class_name)
    if (completed) return completed
    const session = await getOwnedSession(client, clientId, req.session.user.class_name)
    await ensureWeekOpen(client, session.week_id)
    const existingRule = await client.query(`SELECT rule_id FROM duty_violations WHERE session_id=$1 AND (($2::integer > 0 AND id=$2) OR ($3::uuid IS NOT NULL AND client_id=$3)) LIMIT 1`, [session.id, violationId, violationClientId])
    await ensureAttendanceCategory(client, session.week_id, existingRule.rows[0]?.rule_id)
    const deleted = await client.query(
      `
      DELETE FROM duty_violations
        WHERE session_id = $1
          AND (($2::integer > 0 AND id = $2) OR ($3::uuid IS NOT NULL AND client_id = $3))
      RETURNING id, rule_id, quantity, note
      `,
      [session.id, violationId, violationClientId],
    )
    const deletedId = Number(deleted.rows[0]?.id || violationId || 0)
    const result = { success: true, id: deletedId }
    const deletedViolation = deleted.rows[0]
    const ruleNameResult = deletedViolation?.rule_id
      ? await client.query(`SELECT name FROM rules WHERE id = $1 LIMIT 1`, [deletedViolation.rule_id])
      : { rows: [] }
    await markEdited(client, session, "offline:remove_violation", req.session.user, { violation_id: deletedId, rule_name: ruleNameResult.rows[0]?.name, quantity: deletedViolation?.quantity, note: deletedViolation?.note, operation_id: operationId })
    await completeOperation(client, operationId, clientId, "delete_violation", result)
    return result
  })
  res.json(response)
}))

router.post("/sessions/:clientId/violations/update", handleRoute(async (req, res) => {
  const clientId = assertUuid(req.params.clientId, "client_id")
  const operationId = assertUuid(req.body.operation_id, "operation_id")
  const violationId = Number(req.body.violation_id || 0)
  const violationClientId = req.body.violation_client_id
    ? assertUuid(req.body.violation_client_id, "violation_client_id")
    : null
  const ruleId = Number(req.body.rule_id || 0)
  const quantity = Number(req.body.quantity || 0)
  const note = String(req.body.note || "").trim()
  if ((!violationId && !violationClientId) || !ruleId || !Number.isInteger(quantity) || quantity < 1 || !note) {
    throw httpError(400, "Dữ liệu vi phạm không hợp lệ.")
  }

  const response = await transaction(async (client) => {
    const completed = await findCompletedOperation(client, operationId, clientId, "update_violation", req.session.user.class_name)
    if (completed) return completed
    const session = await getOwnedSession(client, clientId, req.session.user.class_name)
    await ensureWeekOpen(client, session.week_id)
    const previousResult = await client.query(
      `SELECT v.rule_id, v.quantity, v.note, r.name AS rule_name FROM duty_violations v LEFT JOIN rules r ON r.id = v.rule_id WHERE v.session_id = $1 AND (($2::integer > 0 AND v.id = $2) OR ($3::uuid IS NOT NULL AND v.client_id = $3)) LIMIT 1`,
      [session.id, violationId, violationClientId],
    )
    const previous = previousResult.rows[0]
    await ensureAttendanceCategory(client, session.week_id, ruleId, previous?.rule_id)
    const ruleResult = await client.query(`SELECT id, name, score_delta FROM rules WHERE id = $1 AND is_active = 1 LIMIT 1`, [ruleId])
    if (!ruleResult.rows[0]) throw httpError(400, "Lỗi vi phạm không còn tồn tại.")
    const updated = await client.query(
      `
        UPDATE duty_violations
        SET rule_id = $1, score_delta_snapshot = $2, quantity = $3, note = $4
        WHERE session_id = $5
          AND (($6::integer > 0 AND id = $6) OR ($7::uuid IS NOT NULL AND client_id = $7))
        RETURNING id
      `,
      [ruleId, ruleResult.rows[0].score_delta, quantity, note, session.id, violationId, violationClientId],
    )
    if (!updated.rows[0]) throw httpError(404, "Không tìm thấy vi phạm cần sửa.")
    const result = { success: true, id: Number(updated.rows[0].id), score_delta: Number(ruleResult.rows[0].score_delta) }
    await markEdited(client, session, "offline:update_violation", req.session.user, { violation_id: Number(updated.rows[0].id), old_rule_id: previous?.rule_id, old_rule_name: previous?.rule_name, rule_id: ruleId, rule_name: ruleResult.rows[0].name, old_quantity: previous?.quantity, new_quantity: quantity, old_note: previous?.note, new_note: note, operation_id: operationId })
    await completeOperation(client, operationId, clientId, "update_violation", result)
    return result
  })
  res.json(response)
}))

router.post(
  "/sessions/:clientId/evidences",
  uploadSingle("file"),
  handleRoute(async (req, res) => {
    const clientId = assertUuid(req.params.clientId, "client_id")
    const operationId = assertUuid(req.body.operation_id, "operation_id")
    if (!req.file) throw httpError(400, "Thiếu ảnh minh chứng.")

    await assertRequestGeneration()
    const existing = await findCompletedOperation(pool, operationId, clientId, "upload_evidence", req.session.user.class_name)
    if (existing) return res.json(existing)

    let written
    try {
      written = await writeDutyImage(DUTY_EVIDENCE_DIRECTORY, "duty", req.file)
      const inspectedFile = await inspectDutyFile(written.diskPath)
      const response = await transaction(async (client) => {
        const completed = await findCompletedOperation(client, operationId, clientId, "upload_evidence", req.session.user.class_name)
        if (completed) return completed
        const session = await getOwnedSession(client, clientId, req.session.user.class_name)
        await ensureWeekOpen(client, session.week_id)
        const countResult = await client.query(`SELECT COUNT(*)::int AS count FROM duty_evidence_images WHERE session_id = $1`, [session.id])
        if (Number(countResult.rows[0].count) >= DUTY_EVIDENCE_LIMIT) throw httpError(400, "Phiếu trực đã đủ 10 ảnh minh chứng.")
        const imageResult = await client.query(
          `
            INSERT INTO duty_evidence_images
              (session_id, file_path, file_name, mime_type, byte_size, sort_order, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id
          `,
          [session.id, written.fileName, sanitizeDutyEvidenceFileName(req.file.originalname), req.file.mimetype, req.file.size, Number(countResult.rows[0].count), time.now()],
        )
        await registerDutyFile(client, inspectedFile, "duty_evidence_image", imageResult.rows[0].id, currentGenerationEnvelope())
        const result = { success: true, id: imageResult.rows[0].id, url: `/api/duty/evidence/${imageResult.rows[0].id}/file` }
        await markEdited(client, session, "offline:add_evidence", req.session.user, { file_name: req.file.originalname, byte_size: req.file.size, operation_id: operationId })
        await completeOperation(client, operationId, clientId, "upload_evidence", result)
        return result
      })
      res.json(response)
    } catch (error) {
      if (written?.diskPath) await fs.promises.rm(written.diskPath, { force: true })
      throw error
    }
  }),
)

router.post("/sessions/:clientId/evidences/delete", handleRoute(async (req, res) => {
  const clientId = assertUuid(req.params.clientId, "client_id")
  const operationId = assertUuid(req.body.operation_id, "operation_id")
  const imageId = Number(req.body.image_id || 0)
  if (!imageId) throw httpError(400, "Ảnh minh chứng không hợp lệ.")
  const response = await transaction(async (client) => {
    const completed = await findCompletedOperation(client, operationId, clientId, "delete_evidence", req.session.user.class_name)
    if (completed) return completed
    const session = await getOwnedSession(client, clientId, req.session.user.class_name)
    await ensureWeekOpen(client, session.week_id)
    const imageResult = await client.query(`SELECT id, file_path FROM duty_evidence_images WHERE id = $1 AND session_id = $2 LIMIT 1`, [imageId, session.id])
    if (imageResult.rows[0]) await enqueueDutyFileDeletion(client, "duty_evidence_image", imageId)
    await client.query(`DELETE FROM duty_evidence_images WHERE id = $1 AND session_id = $2`, [imageId, session.id])
    const result = { success: true, id: imageId }
    await markEdited(client, session, "offline:remove_evidence", req.session.user, { image_id: imageId, operation_id: operationId })
    await completeOperation(client, operationId, clientId, "delete_evidence", result)
    return result
  })
  res.json(response)
}))

router.post(
  "/sessions/:clientId/sign",
  uploadSingle("photo"),
  handleRoute(async (req, res) => {
    const clientId = assertUuid(req.params.clientId, "client_id")
    const operationId = assertUuid(req.body.operation_id, "operation_id")
    const redClass = req.session.user.class_name

    await assertRequestGeneration()
    const existing = await findCompletedOperation(pool, operationId, clientId, "sign", req.session.user.class_name)
    if (existing) return res.json(existing)

    let written = null
    try {
      const signature = parseSignatureInput(req)
      if (req.file) written = await writeDutyImage(DUTY_SIGNATURE_DIRECTORY, "duty", req.file)
      const inspectedPhoto = written ? await inspectDutyFile(written.diskPath) : null
      const response = await transaction(async (client) => {
        const completed = await findCompletedOperation(client, operationId, clientId, "sign", req.session.user.class_name)
        if (completed) return completed
        const session = await getOwnedSession(client, clientId, redClass)
        await ensureWeekOpen(client, session.week_id)
        const scoreResult = await client.query(
          `SELECT COALESCE(${effectiveViolationScoreSql("v", "r")}, 0) AS violation_score,
                  COALESCE((SELECT points FROM daily_bonus WHERE week_id = $1 AND date = $2 AND class_name = $3 LIMIT 1), 0) AS bonus_points
           FROM duty_violations v
           LEFT JOIN rules r ON r.id = v.rule_id
           WHERE v.session_id = $4`,
          [session.week_id, session.date, session.duty_class, session.id],
        )
        const violationScore = Number(scoreResult.rows[0]?.violation_score || 0)
        const bonusPoints = Number(scoreResult.rows[0]?.bonus_points || 0)
        const signedAt = time.now()
        const photoPath = written ? `/assets/duty-signatures/${written.fileName}` : null
        const confirmationMethod = signature ? "hand_signature" : written ? "legacy_photo" : "legacy_unknown"
        const signatureResult = await client.query(
          `INSERT INTO duty_signatures (session_id, photo_path, signature_svg, signature_width, signature_height, confirmation_method, signed_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
          [session.id, photoPath, signature?.svg || null, signature?.width || null, signature?.height || null, confirmationMethod, signedAt],
        )
        if (inspectedPhoto) await registerDutyFile(client, inspectedPhoto, "duty_signature", signatureResult.rows[0].id, currentGenerationEnvelope())
        const hash = await computeViolationHash(client, session.id)
        await client.query(
          `UPDATE duty_sessions SET status = 'signed', signed_at = $1, signed_snapshot_hash = $2 WHERE id = $3`,
          [signedAt, hash, session.id],
        )
        await markEdited(client, session, "offline:sign", req.session.user, { violation_score: violationScore, bonus_points: bonusPoints, total_points: violationScore + bonusPoints, operation_id: operationId, confirmation_method: confirmationMethod, signature_format: signature ? "svg" : (written ? "legacy_photo" : null), signature_id: signatureResult.rows[0].id })
        const result = { success: true, signature_id: signatureResult.rows[0].id, photo_path: photoPath, signature_svg: signature?.svg || null, signature_width: signature?.width || null, signature_height: signature?.height || null, confirmation_method: confirmationMethod, signed_at: signedAt }
        await completeOperation(client, operationId, clientId, "sign", result)
        return result
      })
      res.json(response)
    } catch (error) {
      if (written?.diskPath) await fs.promises.rm(written.diskPath, { force: true })
      throw error
    }
  }),
)

module.exports = router
