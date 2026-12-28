const express = require("express")
const multer = require("multer")
const db = require("../../db")
const { pool } = require("../../config/database")
const bcrypt = require("bcrypt")
const fs = require("fs")
const path = require("path")
const xlsx = require("xlsx")
const ExcelJS = require("exceljs")
const crypto = require("crypto")

const requireLogin = require("../../middleware/requireLogin")
const requireRole = require("../../middleware/requireRole")
const SystemSettingService = require("../system-settings/service")
const {
  effectiveViolationScoreSql,
  effectiveViolationQuantitySql,
  exemptedViolationQuantitySql,
  getWeekScores,
} = require("../../utils/absenceEvidenceScoring")

const time = require("../../utils/time")
const {
  WEEK_STATUSES,
  syncWeekStatus,
  syncAllWeekStatuses,
} = require("../../utils/weekState")
const { getLimitedEditCategories } = require("../../utils/limitedEditCategories")
const {
  DUTY_EVIDENCE_DIRECTORY,
  DUTY_EVIDENCE_LIMIT,
  DUTY_EVIDENCE_MAX_BYTES,
  DUTY_EVIDENCE_TYPES,
  DUTY_SIGNATURE_DIRECTORY,
  sanitizeDutyEvidenceFileName,
} = require("./dutyFiles")
const { verifyClassPin } = require("./pinVerification")

const router = express.Router()
const DUTY_SIGNATURE_MAX_BYTES = 1536 * 1024
router.use((req, res, next) => {
  syncAllWeekStatuses((error) => next(error || undefined))
})

function dutyEvidenceError(status, message) {
  const error = new Error(message)
  error.status = status
  return error
}

function removeDutyEvidenceFiles(files) {
  files.forEach((file) => {
    const filePath = path.join(DUTY_EVIDENCE_DIRECTORY, path.basename(file.filePath || file.filename || ""))
    fs.rmSync(filePath, { force: true })
  })
}

const dutyEvidenceStorage = multer.diskStorage({
  destination: (req, file, callback) => {
    fs.mkdir(DUTY_EVIDENCE_DIRECTORY, { recursive: true }, (error) => {
      callback(error, DUTY_EVIDENCE_DIRECTORY)
    })
  },
  filename: (req, file, callback) => {
    const extension = DUTY_EVIDENCE_TYPES.get(String(file.mimetype || "").toLowerCase())
    callback(null, `${Date.now()}-${crypto.randomUUID()}.${extension || "upload"}`)
  },
})

const dutyEvidenceUpload = multer({
  storage: dutyEvidenceStorage,
  limits: {
    files: DUTY_EVIDENCE_LIMIT,
    fileSize: DUTY_EVIDENCE_MAX_BYTES,
  },
  fileFilter: (req, file, callback) => {
    if (!DUTY_EVIDENCE_TYPES.has(String(file.mimetype || "").toLowerCase())) {
      return callback(dutyEvidenceError(400, "Ảnh minh chứng chỉ hỗ trợ JPG, PNG hoặc WebP."))
    }
    callback(null, true)
  },
})

function uploadDutyEvidenceImages(req, res, next) {
  dutyEvidenceUpload.array("files", DUTY_EVIDENCE_LIMIT)(req, res, (error) => {
    if (!error) {
      if (!req.files?.length) {
        return res.status(400).json({ error: "Vui lòng chọn ít nhất một ảnh minh chứng." })
      }
      console.info("[duty-evidence-upload] received", JSON.stringify({ session_id: req.params.id, role: req.session.user?.role, class_name: req.session.user?.class_name, file_count: req.files.length, files: req.files.map(({ mimetype, size }) => ({ mime_type: mimetype, bytes: size })) }))
      return next()
    }

    removeDutyEvidenceFiles(Array.isArray(req.files) ? req.files : [])
    console.warn("[duty-evidence-upload] rejected", JSON.stringify({ session_id: req.params.id, role: req.session.user?.role, class_name: req.session.user?.class_name, error: error.message, code: error.code || null }))
    if (error instanceof multer.MulterError) {
      if (error.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "Mỗi ảnh minh chứng không được vượt quá 5 MB." })
      }
      if (error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE") {
        return res.status(400).json({ error: `Mỗi lần chỉ được thêm tối đa ${DUTY_EVIDENCE_LIMIT} ảnh minh chứng.` })
      }
    }

    return res.status(error.status || 400).json({ error: error.message || "Không thể tải ảnh minh chứng lên." })
  })
}

const dutySignatureUpload = multer({
  storage: multer.diskStorage({
    destination: (req, file, callback) => {
      fs.mkdir(DUTY_SIGNATURE_DIRECTORY, { recursive: true }, (error) => {
        callback(error, DUTY_SIGNATURE_DIRECTORY)
      })
    },
    filename: (req, file, callback) => {
      const extension = DUTY_EVIDENCE_TYPES.get(String(file.mimetype || "").toLowerCase())
      callback(null, `duty-${Date.now()}-${crypto.randomUUID()}.${extension || "upload"}`)
    },
  }),
  limits: { files: 1, fileSize: DUTY_SIGNATURE_MAX_BYTES },
  fileFilter: (req, file, callback) => {
    if (!DUTY_EVIDENCE_TYPES.has(String(file.mimetype || "").toLowerCase())) {
      return callback(dutyEvidenceError(400, "Ảnh xác nhận chỉ hỗ trợ JPG, PNG hoặc WebP."))
    }
    callback(null, true)
  },
})

function uploadDutySignaturePhoto(req, res, next) {
  dutySignatureUpload.single("photo")(req, res, (error) => {
    if (error) {
      if (req.file?.path) fs.rmSync(req.file.path, { force: true })
      if (error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE") {
        return res.status(400).json({ error: "Ảnh xác nhận không được vượt quá 1.5 MB." })
      }
      return res.status(error.status || 400).json({ error: error.message || "Không thể tải ảnh xác nhận lên." })
    }

    res.once("finish", () => {
      if (res.statusCode >= 400 && req.file?.path) {
        fs.rmSync(req.file.path, { force: true })
      }
    })
    next()
  })
}

const SIGNATURE_MAX_LENGTH = 120000

function parseSignatureInput(req) {
  const raw = String(req.body?.signature_svg || "").trim()
  if (!raw) return null
  if (raw.length > SIGNATURE_MAX_LENGTH || /<\s*(script|foreignObject|iframe|object|image)\b/i.test(raw) || /\bon[a-z]+\s*=|javascript\s*:/i.test(raw)) {
    throw dutyEvidenceError(400, "Chữ ký không hợp lệ.")
  }
  if (!/<svg\b/i.test(raw) || !/<path\b/i.test(raw) || !/\bd\s*=\s*[\"'][^\"']+/i.test(raw)) {
    throw dutyEvidenceError(400, "Chữ ký không hợp lệ.")
  }
  const width = Number(req.body?.signature_width || 600)
  const height = Number(req.body?.signature_height || 240)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 2000 || height > 1200) {
    throw dutyEvidenceError(400, "Kích thước chữ ký không hợp lệ.")
  }
  return { svg: raw, width, height }
}

function signatureMethod({ signature, photo, admin = false }) {
  if (admin) return "admin_override"
  if (signature) return "hand_signature"
  if (photo) return "legacy_photo"
  return "legacy_unknown"
}

/*
PUBLIC: landing stats (no auth)
*/
router.get("/public/landing-stats", (req, res) => {
  db.get(`SELECT COUNT(*) as total FROM duty_sessions`, [], (err, row) => {
    if (err) return res.status(500).json({ error: err.message })
    res.json({ duty_sessions: Number(row?.total || 0) })
  })
})

/*
PUBLIC: landing competition summary (no auth)
*/
router.get("/public/landing-competition", (req, res) => {
  db.get(
    `
      SELECT
        w.id,
        w.week_number,
        w.start_date,
        w.end_date,
        c.closed_at
      FROM schedule_weeks w
      INNER JOIN week_closings c
        ON c.week_id = w.id
      ORDER BY w.week_number DESC
      LIMIT 1
    `,
    [],
    (err, week) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!week) return res.json({ week: null, top_classes: [] })

      computeWeekScores(week.id, (scoreErr, rows) => {
        if (scoreErr) return res.status(500).json({ error: scoreErr.message })

        const scoreMap = new Map(
          (rows || []).map((row) => [String(row.class_name || "").trim().toUpperCase(), Number(row.score || 0)]),
        )

        db.all(
          `
            SELECT name, grade
            FROM classes
            WHERE is_active = 1
            ORDER BY RANDOM()
          `,
          [],
          (classErr, classes) => {
            if (classErr) return res.status(500).json({ error: classErr.message })

            const bestByGrade = new Map()

            for (const item of classes || []) {
              const grade = Number(item.grade || 0)
              if (![10, 11, 12].includes(grade)) continue

              const className = String(item.name || "").trim()
              const score = scoreMap.get(className.toUpperCase()) ?? 0
              const current = bestByGrade.get(grade)

              if (!current || score > current.score) {
                bestByGrade.set(grade, {
                  grade,
                  class_name: className,
                  score,
                })
              }
            }

            const top_classes = [10, 11, 12]
              .map((grade) => bestByGrade.get(grade))
              .filter(Boolean)

            res.json({
              week,
              top_classes,
            })
          },
        )
      })
    },
  )
})

function dutyStatusLabel(status) {
  if (status === "signed") return "Đã ký"
  if (status === "draft") return "Nháp"
  return "Không rõ"
}

function revisionActionLabel(action) {
  const a = String(action || "")
  if (a === "sign") return "Ký xác nhận"
  if (a === "sign:admin") return "Ký (Admin)"
  if (a === "edit:add_violation") return "Chỉnh sửa: thêm vi phạm"
  if (a === "edit:remove_violation") return "Chỉnh sửa: gỡ vi phạm"
  if (a === "bonus:apply_daily_bonus") return "Cộng điểm sổ đầu bài"
  return "Chỉnh sửa"
}

const DEFAULT_BASE_SCORE = 120

async function loadBaseScore() {
  const rawValue = await SystemSettingService.get("base_score", String(DEFAULT_BASE_SCORE))
  const parsedValue = Number(rawValue)
  return Number.isFinite(parsedValue) ? parsedValue : DEFAULT_BASE_SCORE
}

function withBaseScore(cb) {
  loadBaseScore()
    .then((baseScore) => cb(null, baseScore))
    .catch((err) => cb(err))
}

function latestSignatureJoin(alias = "ds") {
  // Join the most recent signature per session (supports re-signing).
  return `
    LEFT JOIN duty_signatures ${alias}
      ON ${alias}.id = (
        SELECT id
        FROM duty_signatures
        WHERE session_id = s.id
        ORDER BY id DESC
        LIMIT 1
      )
  `
}

function getWeekForDate(date, cb) {
  db.get(
    `
      SELECT *
      FROM schedule_weeks
      WHERE COALESCE(start_datetime, start_date || ' 00:00:00') <= ?
        AND COALESCE(end_datetime, end_date || ' 23:59:59') >= ?
      ORDER BY week_number DESC
      LIMIT 1
    `,
    [time.now(), time.now()],
    cb,
  )
}

function isWeekCurrent(week) {
  const now = time.now()
  const start = week?.start_datetime || `${week?.start_date || ""} 00:00:00`
  const end = week?.end_datetime || `${week?.end_date || ""} 23:59:59`
  return Boolean(start && end && start <= now && now <= end)
}

function isSunday(dateStr) {
  // dateStr: YYYY-MM-DD
  // Interpret in local time to match time.today() behavior.
  const dt = new Date(String(dateStr) + "T00:00:00")
  return dt.getDay() === 0
}

function isWeekClosed(weekId, cb) {
  syncWeekStatus(weekId, (err, week) => {
    if (err) return cb(err)
    cb(null, week?.status === WEEK_STATUSES.SUMMARIZED, week?.closed_at || null)
  })
}

function ensureDailySessionsForDate({ weekId, date }, cb) {
  if (!weekId || !date) return cb(null, { created: 0 })

  // Insert for all assignments of the week, but only if missing for that red_class on that date.
  const now = time.now()
  db.serialize(() => {
    db.run("BEGIN", (err) => {
      if (err) return cb(err)
      db.run(
        `
          INSERT INTO duty_sessions(week_id,date,red_class,duty_class,status,created_at)
          SELECT
            ? as week_id,
            ? as date,
            a.red_class,
            a.duty_class,
            'draft' as status,
            ? as created_at
          FROM (
            SELECT item->>'red_class' AS red_class, item->>'duty_class' AS duty_class
            FROM (
              SELECT assignments
              FROM schedule_assignment_versions
              WHERE week_id=?
              ORDER BY id DESC
              LIMIT 1
            ) latest
            CROSS JOIN LATERAL jsonb_array_elements(latest.assignments) item
            JOIN classes red ON red.name = item->>'red_class'
            JOIN classes duty ON duty.name = item->>'duty_class'
            UNION ALL
            SELECT assignment.red_class, assignment.duty_class
            FROM schedule_assignments assignment
            WHERE assignment.week_id=?
              AND NOT EXISTS (
                SELECT 1 FROM schedule_assignment_versions WHERE week_id=?
              )
          ) a
          WHERE NOT EXISTS (
              SELECT 1
              FROM duty_sessions s
              WHERE s.week_id=?
                AND s.date=?
                AND s.red_class=a.red_class
            )
          ON CONFLICT (week_id, date, red_class) DO NOTHING
        `,
        [weekId, date, now, weekId, weekId, weekId, weekId, date],
        function (err) {
          if (err) {
            db.run("ROLLBACK", () => cb(err))
            return
          }
          const created = this.changes || 0
          db.run("COMMIT", (err2) => {
            if (err2) return cb(err2)
            cb(null, { created })
          })
        },
      )
    })
  })
}

function computeWeekScores(weekId, cb) {
  getWeekScores(weekId).then((rows) => cb(null, rows)).catch(cb)
}

function weekSessionCounts(weekId, cb) {
  db.get(
    `
      SELECT
        SUM(CASE WHEN status='signed' THEN 1 ELSE 0 END) as signed_count,
        SUM(CASE WHEN status!='signed' THEN 1 ELSE 0 END) as draft_count,
        COUNT(*) as total_count
      FROM duty_sessions
      WHERE week_id=?
    `,
    [weekId],
    (err, row) => {
      if (err) return cb(err)
      cb(null, {
        signed_count: Number(row?.signed_count || 0),
        draft_count: Number(row?.draft_count || 0),
        total_count: Number(row?.total_count || 0),
      })
    },
  )
}

function weekBreakdowns(weekId, cb) {
  withBaseScore((baseErr, baseScore) => {
    if (baseErr) return cb(baseErr)

    db.all(
      `
        WITH class_list AS (
          SELECT name as class_name, grade
          FROM classes
          WHERE is_active = 1
        ),
        signed_sessions AS (
          SELECT id, duty_class, date
          FROM duty_sessions
          WHERE week_id=?
            AND status='signed'
        ),
        daily_by_class AS (
          SELECT
            s.duty_class as class_name,
            COALESCE(SUM(b.points), 0) as daily_points,
            MIN(b.min_score) as min_score
          FROM signed_sessions s
          LEFT JOIN daily_bonus b
            ON b.week_id = ?
           AND b.date = s.date
           AND b.class_name = s.duty_class
          GROUP BY s.duty_class
        ),
        vio_by_class AS (
          SELECT
            s.duty_class as class_name,
            ${effectiveViolationScoreSql("v", "r")} as violation_sum
          FROM signed_sessions s
          LEFT JOIN duty_violations v
            ON v.session_id = s.id
          LEFT JOIN rules r
            ON r.id = v.rule_id
          GROUP BY s.duty_class
        ),
        weekly_by_class AS (
          SELECT class_name, points as weekly_points, reason
          FROM weekly_bonus
          WHERE week_id=?
        )
        SELECT
          cl.grade,
          cl.class_name,
          ? as base_points,
          COALESCE(db.daily_points, 0) as daily_points,
          COALESCE(wb.weekly_points, 0) as weekly_points,
          COALESCE(vb.violation_sum, 0) as violation_sum,
          (? + COALESCE(db.daily_points, 0) + COALESCE(wb.weekly_points, 0)) as plus_points,
          CASE
            WHEN COALESCE(vb.violation_sum, 0) < 0 THEN -COALESCE(vb.violation_sum, 0)
            ELSE 0
          END as minus_points,
          ROUND((? + COALESCE(db.daily_points, 0) + COALESCE(wb.weekly_points, 0) + COALESCE(vb.violation_sum, 0))::numeric, 1)::double precision as total_score,
          db.min_score as min_score,
          wb.reason as weekly_reason
        FROM class_list cl
        LEFT JOIN daily_by_class db
          ON db.class_name = cl.class_name
        LEFT JOIN vio_by_class vb
          ON vb.class_name = cl.class_name
        LEFT JOIN weekly_by_class wb
          ON wb.class_name = cl.class_name
        ORDER BY cl.grade ASC, total_score DESC, cl.class_name ASC
      `,
      [weekId, weekId, weekId, baseScore, baseScore, baseScore],
      cb,
    )
  })
}

function parseWeekIds(input) {
  if (!input) return []
  if (Array.isArray(input)) {
    return input
      .map((x) => Number(x))
      .filter((n) => Number.isFinite(n) && n > 0)
  }
  const s = String(input)
  return s
    .split(",")
    .map((x) => Number(x.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
}

function isPeriodClosed(table, keyField, key, cb) {
  db.get(
    `SELECT closed_at FROM ${table} WHERE ${keyField}=? LIMIT 1`,
    [key],
    (err, row) => {
      if (err) return cb(err)
      cb(null, !!row?.closed_at, row?.closed_at || null)
    },
  )
}

function upsertPeriodSummary(table, keyField, key, weekIds, closedAt, cb) {
  const now = time.now()
  db.run(
    `
      INSERT INTO ${table}
      (${keyField}, week_ids, closed_at, created_at, updated_at)
      VALUES(?,?,?,?,?)
      ON CONFLICT(${keyField})
      DO UPDATE SET
        week_ids=excluded.week_ids,
        closed_at=excluded.closed_at,
        updated_at=excluded.updated_at
    `,
    [key, JSON.stringify(weekIds || []), closedAt || null, now, now],
    (err) => cb(err),
  )
}

function loadPeriodSummary(table, keyField, key, cb) {
  if (table === "month_summaries") return loadMonthSummary(key, cb)
  if (table === "semester_summaries") return loadSemesterSummary(key, cb)
  if (table === "year_summaries") return loadYearSummary(key, cb)

  db.get(
    `SELECT ${keyField} as period_key, week_ids, closed_at, updated_at FROM ${table} WHERE ${keyField}=? LIMIT 1`,
    [key],
    (err, row) => {
      if (err) return cb(err)
      if (!row) return cb(null, null)
      let weekIds = []
      try {
        weekIds = JSON.parse(String(row.week_ids || "[]"))
      } catch { }
      cb(null, { period_key: row.period_key, week_ids: weekIds, closed_at: row.closed_at || null, updated_at: row.updated_at || null })
    },
  )
}

async function usesElectronicGradebook() {
  const raw = await SystemSettingService.get("use_electronic_gradebook", "1")
  return String(raw || "1") !== "0"
}

function ensureGradebookUploadsForWeek(weekId, cb) {
  usesElectronicGradebook()
    .then((enabled) => {
      if (!enabled) return cb(null)

      db.all(
        `
          SELECT grade, COUNT(*) as upload_count
          FROM bonus_uploads
          WHERE week_id=?
          GROUP BY grade
        `,
        [weekId],
        (err, rows) => {
          if (err) return cb(err)

          const required = ["10", "11", "12"]
          const uploaded = new Set((rows || []).map((r) => String(r.grade)))
          const missing = required.filter((g) => !uploaded.has(g))
          if (missing.length > 0) {
            const error = new Error(`Thiếu Sổ đầu bài điện tử cho khối ${missing.join(", ")}`)
            error.status = 400
            return cb(error)
          }

          cb(null)
        })
    })
    .catch((err) => cb(err))
}

function ensureWeekUnlocked(weekId, cb) {
  syncWeekStatus(weekId, (err, week) => {
    if (err) return cb(err)
    if (!week) return cb(Object.assign(new Error("Week not found"), { status: 404 }))
    if (week.status === WEEK_STATUSES.SUMMARIZED) {
      const error = new Error("Week closed")
      error.status = 403
      return cb(error)
    }
    cb(null)
  })
}

function ensureSessionWeekUnlocked(sessionId, cb) {
  db.get(
    `SELECT id, week_id FROM duty_sessions WHERE id=? LIMIT 1`,
    [sessionId],
    (err, session) => {
      if (err) return cb(err)
      if (!session) {
        const error = new Error("Session not found")
        error.status = 404
        return cb(error)
      }
      ensureWeekUnlocked(session.week_id, (lockErr) => cb(lockErr, session))
    },
  )
}

function ensureAllWeeksClosed(weekIds, cb) {
  const ids = (weekIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0)
  if (!ids.length) return cb(null)

  const placeholders = ids.map(() => "?").join(",")
  db.all(
    `
      SELECT w.id, w.week_number
      FROM schedule_weeks w
      LEFT JOIN week_closings wc
        ON wc.week_id = w.id
      WHERE w.id IN (${placeholders})
        AND wc.closed_at IS NULL
      ORDER BY w.week_number ASC, w.id ASC
    `,
    ids,
    (err, rows) => {
      if (err) return cb(err)
      if ((rows || []).length > 0) {
        const labels = rows.map((r) => r.week_number || r.id).join(", ")
        const error = new Error(`Con tuan chua khoa: ${labels}`)
        error.status = 409
        return cb(error)
      }
      cb(null)
    },
  )
}

function ensureAllMonthsClosed(monthKeys, cb) {
  const keys = (monthKeys || []).map(String).filter(Boolean)
  if (!keys.length) return cb(null)

  const placeholders = keys.map(() => "?").join(",")
  db.all(
    `
      SELECT m.month_key
      FROM months m
      LEFT JOIN month_summaries ms
        ON ms.month_key = m.month_key
      WHERE m.month_key IN (${placeholders})
        AND ms.closed_at IS NULL
      ORDER BY ${monthOrderSql("m")} ASC, m.id ASC
    `,
    keys,
    (err, rows) => {
      if (err) return cb(err)
      if ((rows || []).length > 0) {
        const labels = rows.map((r) => r.month_key).join(", ")
        const error = new Error(`Con thang chua khoa: ${labels}`)
        error.status = 409
        return cb(error)
      }
      cb(null)
    },
  )
}

function ensureAllSemestersClosed(semesterKeys, cb) {
  const keys = (semesterKeys || []).map(String).filter(Boolean)
  if (!keys.length) return cb(null)

  const placeholders = keys.map(() => "?").join(",")
  db.all(
    `
      SELECT (y.name || '-HK' || s.semester_number) as semester_key
      FROM semesters s
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN semester_summaries ss
        ON ss.semester_key = (y.name || '-HK' || s.semester_number)
      WHERE (y.name || '-HK' || s.semester_number) IN (${placeholders})
        AND ss.closed_at IS NULL
      ORDER BY y.name ASC, s.semester_number ASC
    `,
    keys,
    (err, rows) => {
      if (err) return cb(err)
      if ((rows || []).length > 0) {
        const labels = rows.map((r) => r.semester_key).join(", ")
        const error = new Error(`Con hoc ky chua khoa: ${labels}`)
        error.status = 409
        return cb(error)
      }
      cb(null)
    },
  )
}

function loadMonthSummary(key, cb) {
  db.get(
    `
      SELECT
        m.month_key,
        COALESCE(ms.week_ids, '[]') as legacy_week_ids,
        ms.closed_at,
        ms.updated_at
      FROM months m
      LEFT JOIN month_summaries ms
        ON ms.month_key = m.month_key
      WHERE m.month_key=?
      LIMIT 1
    `,
    [key],
    (err, row) => {
      if (err) return cb(err)
      const finish = (fallbackRow) => {
        loadWeekIdsForMonthKey(key, (weekErr, weekIds) => {
          if (weekErr) return cb(weekErr)
          if (!row && !fallbackRow) return cb(null, null)
          cb(null, {
            period_key: key,
            month_key: key,
            week_ids: weekIds.length ? weekIds : parseJsonList(fallbackRow?.week_ids),
            closed_at: (row || fallbackRow)?.closed_at || null,
            updated_at: (row || fallbackRow)?.updated_at || null,
          })
        })
      }

      if (row) return finish(null)

      db.get(
        `SELECT month_key, week_ids, closed_at, updated_at FROM month_summaries WHERE month_key=? LIMIT 1`,
        [key],
        (fallbackErr, fallbackRow) => {
          if (fallbackErr) return cb(fallbackErr)
          finish(fallbackRow)
        },
      )
    },
  )
}

function loadSemesterSummary(key, cb) {
  db.get(
    `
      SELECT
        s.id,
        s.semester_number,
        s.name,
        y.name as school_year_name,
        ss.week_ids as legacy_week_ids,
        ss.month_keys as legacy_month_keys,
        ss.closed_at,
        ss.updated_at
      FROM semesters s
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN semester_summaries ss
        ON ss.semester_key = (y.name || '-HK' || s.semester_number)
      WHERE (y.name || '-HK' || s.semester_number)=?
      LIMIT 1
    `,
    [key],
    (err, row) => {
      if (err) return cb(err)
      const finish = (fallbackRow) => {
        loadMonthKeysForSemesterKey(key, (monthErr, monthKeys) => {
          if (monthErr) return cb(monthErr)
          loadWeekIdsForSemesterKey(key, (weekErr, weekIds) => {
            if (weekErr) return cb(weekErr)
            if (!row && !fallbackRow) return cb(null, null)
            cb(null, {
              period_key: key,
              semester_key: key,
              week_ids: weekIds.length ? weekIds : parseJsonList(fallbackRow?.week_ids),
              month_keys: monthKeys.length ? monthKeys : parseJsonList(fallbackRow?.month_keys),
              closed_at: (row || fallbackRow)?.closed_at || null,
              updated_at: (row || fallbackRow)?.updated_at || null,
            })
          })
        })
      }

      if (row) return finish(null)

      db.get(
        `SELECT semester_key, week_ids, month_keys, closed_at, updated_at FROM semester_summaries WHERE semester_key=? LIMIT 1`,
        [key],
        (fallbackErr, fallbackRow) => {
          if (fallbackErr) return cb(fallbackErr)
          finish(fallbackRow)
        },
      )
    },
  )
}

function loadYearSummary(key, cb) {
  db.get(
    `
      SELECT
        y.name as year_key,
        ys.week_ids as legacy_week_ids,
        ys.semester_keys as legacy_semester_keys,
        ys.closed_at,
        ys.updated_at
      FROM school_years y
      LEFT JOIN year_summaries ys
        ON ys.year_key = y.name
      WHERE y.name=?
      LIMIT 1
    `,
    [key],
    (err, row) => {
      if (err) return cb(err)
      const finish = (fallbackRow) => {
        loadSemesterKeysForYearKey(key, (semesterErr, semesterKeys) => {
          if (semesterErr) return cb(semesterErr)
          loadWeekIdsForYearKey(key, (weekErr, weekIds) => {
            if (weekErr) return cb(weekErr)
            if (!row && !fallbackRow) return cb(null, null)
            cb(null, {
              period_key: key,
              year_key: key,
              week_ids: weekIds.length ? weekIds : parseJsonList(fallbackRow?.week_ids),
              semester_keys: semesterKeys.length ? semesterKeys : parseJsonList(fallbackRow?.semester_keys),
              closed_at: (row || fallbackRow)?.closed_at || null,
              updated_at: (row || fallbackRow)?.updated_at || null,
            })
          })
        })
      }

      if (row) return finish(null)

      db.get(
        `SELECT year_key, week_ids, semester_keys, closed_at, updated_at FROM year_summaries WHERE year_key=? LIMIT 1`,
        [key],
        (fallbackErr, fallbackRow) => {
          if (fallbackErr) return cb(fallbackErr)
          finish(fallbackRow)
        },
      )
    },
  )
}

function loadWeekIdsForMonthKey(monthKey, cb) {
  db.all(
    `
      SELECT w.id
      FROM schedule_weeks w
      JOIN months m
        ON m.id = w.month_id
      WHERE m.month_key=?
      ORDER BY w.week_number ASC, w.start_date ASC, w.id ASC
    `,
    [monthKey],
    (err, rows) => {
      if (err) return cb(err)
      cb(null, (rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0))
    },
  )
}

function loadMonthKeysForSemesterKey(semesterKey, cb) {
  db.all(
    `
      SELECT m.month_key
      FROM months m
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      WHERE (y.name || '-HK' || s.semester_number)=?
      ORDER BY ${monthOrderSql("m")} ASC, m.id ASC
    `,
    [semesterKey],
    (err, rows) => {
      if (err) return cb(err)
      cb(null, (rows || []).map((r) => String(r.month_key)).filter(Boolean))
    },
  )
}

function loadSemesterKeysForYearKey(yearKey, cb) {
  db.all(
    `
      SELECT (y.name || '-HK' || s.semester_number) as semester_key
      FROM semesters s
      JOIN school_years y
        ON y.id = s.school_year_id
      WHERE y.name=?
      ORDER BY s.semester_number ASC
    `,
    [yearKey],
    (err, rows) => {
      if (err) return cb(err)
      cb(null, (rows || []).map((r) => String(r.semester_key)).filter(Boolean))
    },
  )
}

function loadWeekIdsForSemesterKey(semesterKey, cb) {
  db.all(
    `
      SELECT w.id
      FROM schedule_weeks w
      JOIN months m
        ON m.id = w.month_id
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      WHERE (y.name || '-HK' || s.semester_number)=?
      ORDER BY ${monthOrderSql("m")} ASC, w.week_number ASC, w.start_date ASC, w.id ASC
    `,
    [semesterKey],
    (err, rows) => {
      if (err) return cb(err)
      cb(null, (rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0))
    },
  )
}

function loadWeekIdsForYearKey(yearKey, cb) {
  db.all(
    `
      SELECT w.id
      FROM schedule_weeks w
      JOIN months m
        ON m.id = w.month_id
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      WHERE y.name=?
      ORDER BY s.semester_number ASC, ${monthOrderSql("m")} ASC, w.week_number ASC, w.start_date ASC, w.id ASC
    `,
    [yearKey],
    (err, rows) => {
      if (err) return cb(err)
      cb(null, (rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0))
    },
  )
}

function parseJsonList(val) {
  try {
    const arr = JSON.parse(String(val || "[]"))
    return Array.isArray(arr) ? arr : []
  } catch {
    return []
  }
}

function loadWeekIdsForMonths(monthKeys, cb) {
  const keys = (monthKeys || []).map(String).filter(Boolean)
  if (keys.length === 0) return cb(null, [])
  const placeholders = keys.map(() => "?").join(",")
  db.all(
    `
      SELECT w.id
      FROM schedule_weeks w
      JOIN months m
        ON m.id = w.month_id
      WHERE m.month_key IN (${placeholders})
      ORDER BY ${monthOrderSql("m")} ASC, w.week_number ASC, w.start_date ASC, w.id ASC
    `,
    keys,
    (err, rows) => {
      if (err) return cb(err)
      const ids = (rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0)
      if (ids.length) return cb(null, ids)

      db.all(
        `
          SELECT month_key, week_ids
          FROM month_summaries
          WHERE month_key IN (${placeholders})
        `,
        keys,
        (fallbackErr, fallbackRows) => {
          if (fallbackErr) return cb(fallbackErr)
          const weekSet = new Set()
            ; (fallbackRows || []).forEach((r) => {
              parseJsonList(r.week_ids).forEach((id) => weekSet.add(Number(id)))
            })
          cb(null, Array.from(weekSet).filter((n) => Number.isFinite(n) && n > 0))
        },
      )
    },
  )
}

function loadWeekIdsForSemesters(semesterKeys, cb) {
  const keys = (semesterKeys || []).map(String).filter(Boolean)
  if (keys.length === 0) return cb(null, [])
  const placeholders = keys.map(() => "?").join(",")
  db.all(
    `
      SELECT w.id
      FROM schedule_weeks w
      JOIN months m
        ON m.id = w.month_id
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      WHERE (y.name || '-HK' || s.semester_number) IN (${placeholders})
      ORDER BY y.name ASC, s.semester_number ASC, ${monthOrderSql("m")} ASC, w.week_number ASC, w.id ASC
    `,
    keys,
    (err, rows) => {
      if (err) return cb(err)
      const ids = (rows || []).map((r) => Number(r.id)).filter((n) => Number.isFinite(n) && n > 0)
      if (ids.length) return cb(null, ids)

      db.all(
        `
          SELECT semester_key, week_ids
          FROM semester_summaries
          WHERE semester_key IN (${placeholders})
        `,
        keys,
        (fallbackErr, fallbackRows) => {
          if (fallbackErr) return cb(fallbackErr)
          const weekSet = new Set()
            ; (fallbackRows || []).forEach((r) => {
              parseJsonList(r.week_ids).forEach((id) => weekSet.add(Number(id)))
            })
          cb(null, Array.from(weekSet).filter((n) => Number.isFinite(n) && n > 0))
        },
      )
    },
  )
}

function upsertAdjustment(adjTable, keyField, key, className, plusPoints, minusPoints, reason, cb) {
  const now = time.now()
  db.run(
    `
      INSERT INTO ${adjTable}
      (${keyField}, class_name, plus_points, minus_points, reason, created_at, updated_at)
      VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(${keyField}, class_name)
      DO UPDATE SET
        plus_points=excluded.plus_points,
        minus_points=excluded.minus_points,
        reason=excluded.reason,
        updated_at=excluded.updated_at
    `,
    [key, className, plusPoints, minusPoints, reason || "", now, now],
    (err) => cb(err),
  )
}

function loadAdjustments(adjTable, keyField, key, cb) {
  db.all(
    `
      SELECT class_name, plus_points, minus_points, reason, updated_at
      FROM ${adjTable}
      WHERE ${keyField}=?
    `,
    [key],
    (err, rows) => {
      if (err) return cb(err)
      const map = new Map()
        ; (rows || []).forEach((r) => {
          map.set(String(r.class_name), {
            class_name: String(r.class_name),
            plus_points: Number(r.plus_points || 0),
            minus_points: Number(r.minus_points || 0),
            reason: String(r.reason || ""),
            updated_at: r.updated_at || null,
          })
        })
      cb(null, map)
    },
  )
}

function deleteAdjustment(adjTable, keyField, key, className, cb) {
  db.run(
    `
      DELETE FROM ${adjTable}
      WHERE ${keyField}=?
        AND class_name=?
    `,
    [key, className],
    function (err) {
      cb(err, this?.changes || 0)
    },
  )
}

function annotateNotesAndRanks(sortedByScore) {
  let prevScore = null
  let prevRank = 0
  const ranked = sortedByScore.map((r, idx) => {
    const s = Number(r.total_score || 0)
    const rank = prevScore != null && s === prevScore ? prevRank : idx + 1
    prevScore = s
    prevRank = rank
    return { ...r, rank }
  })

  const rankCounts = new Map()
  ranked.forEach((r) => {
    const rk = Number(r.rank || 0)
    if (!rk) return
    rankCounts.set(rk, (rankCounts.get(rk) || 0) + 1)
  })

  const lastRank = ranked.reduce((m, r) => Math.max(m, Number(r.rank || 0)), 0)

  function label(base, rk) {
    const c = rankCounts.get(rk) || 0
    if (c > 1) return `ĐỒNG ${base}`
    return base
  }

  return ranked.map((r) => {
    const rk = Number(r.rank || 0)
    let note = ""
    if (rk === 1) note = label("HẠNG NHẤT", rk)
    else if (rk === 2) note = label("HẠNG NHÌ", rk)
    else if (rk === 3) note = label("HẠNG BA", rk)
    else if (rk === lastRank) note = label("HẠNG CHÓT", rk)
    return { ...r, note }
  })
}

function computePeriodFromWeeks(weekIds, adjustmentsMap, cb) {
  const ids = (weekIds || []).filter((x) => Number.isFinite(x) && x > 0)
  if (!ids.length) return cb(null, [])

  const acc = new Map()

  function mergeRows(rows) {
    ; (rows || []).forEach((r) => {
      const key = String(r.class_name)
      const cur =
        acc.get(key) || {
          grade: Number(r.grade || 0),
          class_name: key,
          base_points: 0,
          daily_points: 0,
          weekly_points: 0,
          violation_sum: 0,
          plus_points: 0,
          minus_points: 0,
          total_score: 0,
        }

      cur.base_points += Number(r.base_points || 0)
      cur.daily_points += Number(r.daily_points || 0)
      cur.weekly_points += Number(r.weekly_points || 0)
      cur.violation_sum += Number(r.violation_sum || 0)

      cur.plus_points += Number(r.plus_points || 0)
      cur.minus_points += Number(r.minus_points || 0)
      cur.total_score += Number(r.total_score || 0)

      acc.set(key, cur)
    })
  }

  // Sequentially compute per-week breakdowns (weeks per period are small).
  const next = (i) => {
    if (i >= ids.length) {
      // Apply adjustments after summing.
      acc.forEach((cur, key) => {
        const adj = adjustmentsMap?.get(key)
        const adjPlus = Number(adj?.plus_points || 0)
        const adjMinus = Number(adj?.minus_points || 0)
        cur.plus_points += adjPlus
        cur.minus_points += adjMinus
        cur.total_score += adjPlus - adjMinus
        cur.adjust_plus = adjPlus
        cur.adjust_minus = adjMinus
        cur.adjust_reason = adj?.reason || ""
      })
      cb(null, Array.from(acc.values()))
      return
    }
    weekBreakdowns(ids[i], (err, rows) => {
      if (err) return cb(err)
      mergeRows(rows)
      next(i + 1)
    })
  }

  next(0)
}

function toMonthRows(rows) {
  return (rows || []).map((r) => {
    const adjPlus = Number(r.adjust_plus || 0)
    const adjMinus = Number(r.adjust_minus || 0)
    const weekTotal = Number(r.total_score || 0) - adjPlus + adjMinus
    const monthAdjust = adjPlus - adjMinus
    const totalScore = weekTotal + monthAdjust
    return {
      ...r,
      week_total: weekTotal,
      month_adjust_points: monthAdjust,
      total_score: totalScore,
      adjust_plus: adjPlus,
      adjust_minus: adjMinus,
    }
  })
}

function normalizeMonthKey(input) {
  const s = String(input || "").trim()
  const m1 = s.match(/^(\d{2})\/(\d{4})$/)
  if (m1) {
    const month = Number(m1[1])
    if (month < 1 || month > 12) return null
    return `${m1[1]}/${m1[2]}`
  }
  const m2 = s.match(/^(\d{4})-(\d{2})$/)
  if (m2) {
    const month = Number(m2[2])
    if (month < 1 || month > 12) return null
    return `${m2[2]}/${m2[1]}`
  }
  return null
}

function monthOrderSql(alias = "m") {
  return `
    CASE
      WHEN ${alias}.month_key ~ '^\\d{2}/\\d{4}$' THEN to_date(${alias}.month_key, 'MM/YYYY')
      WHEN ${alias}.month_key ~ '^\\d{4}-\\d{2}$' THEN to_date(${alias}.month_key, 'YYYY-MM')
      ELSE NULL
    END
  `
}

function monthPeriodLabel(monthKey) {
  const normalized = normalizeMonthKey(monthKey)
  if (normalized) return `Tháng ${normalized}`
  return `Tháng ${monthKey}`
}

function romanNumeral(number) {
  const romanByNumber = {
    1: "I",
    2: "II",
    3: "III",
    4: "IV",
    5: "V",
    6: "VI",
    7: "VII",
    8: "VIII",
    9: "IX",
  }
  return romanByNumber[Number(number)] || String(number || "")
}

function normalizeYearKey(input) {
  const s = String(input || "").trim()
  const m = s.match(/^(\d{4})-(\d{4})$/)
  if (!m) return null
  return `${m[1]}-${m[2]}`
}

function normalizeSemesterKey(input) {
  const s = String(input || "").trim()
  // Expect formats like "2025-2026-HK1" / "2025-2026-HK3" / "2025-2026_HK4"
  const m = s.match(/^(\d{4}-\d{4})[-_ ]?HK([1-9])$/i)
  if (!m) return null
  return `${m[1]}-HK${m[2]}`
}

function parseClassNatural(name) {
  const n = String(name || "").toUpperCase()
  const g = parseInt(n, 10) || 0
  const aPos = n.indexOf("A")
  const num = aPos >= 0 ? parseInt(n.slice(aPos + 1), 10) || 0 : 0
  return { g, num, name: n }
}

function formatVietnameseDate(date) {
  const [year, month, day] = String(date || "").split("-")
  return year && month && day ? `${day}/${month}/${year}` : String(date || "")
}

function shortDaySheetName(date) {
  const day = new Date(`${date}T00:00:00`)
  const labels = ["CN", "T2", "T3", "T4", "T5", "T6", "T7"]
  const label = Number.isNaN(day.getTime()) ? "Ngày" : labels[day.getDay()]
  return `${label} ${formatVietnameseDate(date).replace(/\//g, "-")}`.slice(0, 31)
}

function excelColumnName(columnNumber) {
  let value = Number(columnNumber || 0)
  let result = ""
  while (value > 0) {
    const remainder = (value - 1) % 26
    result = String.fromCharCode(65 + remainder) + result
    value = Math.floor((value - 1) / 26)
  }
  return result || "A"
}

function makeViolationMatrix(rows, classes) {
  const classNames = classes.map((item) => item.class_name)
  const byRule = new Map()

  for (const item of rows) {
    const key = Number(item.rule_id)
    if (!byRule.has(key)) {
      byRule.set(key, {
        rule_id: key,
        category: String(item.category || "Khác"),
        rule_name: String(item.rule_name || "Lỗi không xác định"),
        values: Object.fromEntries(classNames.map((name) => [name, 0])),
        total_quantity: 0,
      })
    }
    const matrixRow = byRule.get(key)
    const quantity = Number(item.quantity || 0)
    matrixRow.values[item.class_name] = Number(matrixRow.values[item.class_name] || 0) + quantity
    matrixRow.total_quantity += quantity
  }

  const matrixRows = Array.from(byRule.values()).sort((a, b) =>
    b.total_quantity - a.total_quantity
    || a.category.localeCompare(b.category, "vi")
    || a.rule_name.localeCompare(b.rule_name, "vi"),
  )
  const classTotals = Object.fromEntries(classNames.map((name) => [name, 0]))
  matrixRows.forEach((row) => {
    classNames.forEach((name) => {
      classTotals[name] += Number(row.values[name] || 0)
    })
  })

  return { rows: matrixRows, class_totals: classTotals }
}

async function loadViolationStatistics(weekId) {
  const weekResult = await pool.query(
    `SELECT id, week_number, start_date, end_date FROM schedule_weeks WHERE id = $1 LIMIT 1`,
    [weekId],
  )
  const week = weekResult.rows[0]
  if (!week) {
    const error = new Error("Week not found")
    error.status = 404
    throw error
  }

  const previousWeekResult = await pool.query(
    `SELECT id, week_number, start_date, end_date
     FROM schedule_weeks
     WHERE start_date < $1
     ORDER BY start_date DESC, id DESC
     LIMIT 1`,
    [week.start_date],
  )
  const previousWeek = previousWeekResult.rows[0] || null

  const [classesResult, rowsResult, signedSessionsResult, previousTotalResult] = await Promise.all([
    pool.query(
      `
        SELECT name AS class_name, grade
        FROM classes
        WHERE is_active = 1
           OR name IN (
             SELECT DISTINCT duty_class
             FROM duty_sessions
             WHERE week_id = $1 AND status = 'signed'
           )
        ORDER BY grade ASC, name ASC
      `,
      [weekId],
    ),
    pool.query(
      `
        SELECT
          s.date,
          s.duty_class AS class_name,
          COALESCE(c.grade, 0) AS grade,
          v.rule_id,
          COALESCE(r.category, 'Khác') AS category,
          COALESCE(r.name, 'Lỗi không xác định') AS rule_name,
          SUM(${effectiveViolationQuantitySql("v")}) AS quantity
        FROM duty_sessions s
        JOIN duty_violations v ON v.session_id = s.id
        LEFT JOIN rules r ON r.id = v.rule_id
        LEFT JOIN classes c ON c.name = s.duty_class
        WHERE s.week_id = $1
          AND s.status = 'signed'
        GROUP BY s.date, s.duty_class, c.grade, v.rule_id, r.category, r.name
        HAVING SUM(${effectiveViolationQuantitySql("v")}) > 0
        ORDER BY s.date ASC, category ASC, rule_name ASC, s.duty_class ASC
      `,
      [weekId],
    ),
    pool.query(
      `
        SELECT date, COUNT(*)::int AS count
        FROM duty_sessions
        WHERE week_id = $1 AND status = 'signed'
        GROUP BY date
        ORDER BY date ASC
      `,
      [weekId],
    ),
    previousWeek
      ? pool.query(
          `
            SELECT COALESCE(SUM(${effectiveViolationQuantitySql("v")}), 0) AS total_quantity
            FROM duty_sessions s
            JOIN duty_violations v ON v.session_id = s.id
            WHERE s.week_id = $1 AND s.status = 'signed'
          `,
          [previousWeek.id],
        )
      : Promise.resolve({ rows: [{ total_quantity: 0 }] }),
  ])

  const classes = classesResult.rows.map((item) => ({
    class_name: String(item.class_name),
    grade: Number(item.grade || 0),
  })).sort((a, b) => {
    const aa = parseClassNatural(a.class_name)
    const bb = parseClassNatural(b.class_name)
    return aa.g - bb.g || aa.num - bb.num || aa.name.localeCompare(bb.name, "vi")
  })
  const rows = rowsResult.rows.map((item) => ({ ...item, quantity: Number(item.quantity || 0), grade: Number(item.grade || 0) }))
  const matrix = makeViolationMatrix(rows, classes)
  const totalQuantity = rows.reduce((sum, item) => sum + item.quantity, 0)
  const byClass = classes.map((item) => ({
    ...item,
    total_quantity: Number(matrix.class_totals[item.class_name] || 0),
  })).sort((a, b) => b.total_quantity - a.total_quantity || a.class_name.localeCompare(b.class_name, "vi"))
  const gradeMap = new Map()
  byClass.forEach((item) => {
    if (!gradeMap.has(item.grade)) gradeMap.set(item.grade, 0)
    gradeMap.set(item.grade, gradeMap.get(item.grade) + item.total_quantity)
  })
  const byGrade = [10, 11, 12].map((grade) => ({ grade, total_quantity: Number(gradeMap.get(grade) || 0) }))
  const byRule = matrix.rows.map((item) => ({
    rule_id: item.rule_id,
    category: item.category,
    rule_name: item.rule_name,
    total_quantity: item.total_quantity,
  })).sort((a, b) => b.total_quantity - a.total_quantity || a.rule_name.localeCompare(b.rule_name, "vi"))
  const dayMap = new Map(signedSessionsResult.rows.map((item) => [String(item.date), 0]))
  rows.forEach((item) => dayMap.set(item.date, Number(dayMap.get(item.date) || 0) + item.quantity))
  const byDay = Array.from(dayMap, ([date, total_quantity]) => ({ date, total_quantity })).sort((a, b) => a.date.localeCompare(b.date))
  const rowsByDay = new Map()
  rows.forEach((item) => {
    if (!rowsByDay.has(item.date)) rowsByDay.set(item.date, [])
    rowsByDay.get(item.date).push(item)
  })
  const previousTotal = Number(previousTotalResult.rows[0]?.total_quantity || 0)

  return {
    week,
    previous_week: previousWeek ? { ...previousWeek, total_quantity: previousTotal } : null,
    classes,
    summary: {
      total_quantity: totalQuantity,
      affected_class_count: byClass.filter((item) => item.total_quantity > 0).length,
      rule_count: byRule.length,
      signed_session_count: signedSessionsResult.rows.reduce((sum, item) => sum + Number(item.count || 0), 0),
      peak_date: byDay.length ? byDay.reduce((top, item) => item.total_quantity > top.total_quantity ? item : top) : null,
      previous_delta: previousWeek ? totalQuantity - previousTotal : null,
    },
    by_grade: byGrade,
    by_class: byClass,
    by_rule: byRule,
    by_day: byDay,
    matrix,
    days: byDay.map((item) => ({
      ...item,
      matrix: makeViolationMatrix(rowsByDay.get(item.date) || [], classes),
    })),
  }
}

function addViolationMatrixSheet(workbook, title, subtitle, matrix, classes) {
  const sheet = workbook.addWorksheet(title)
  const baseFont = { name: "Times New Roman", size: 11 }
  const header = ["STT", "Nhóm lỗi", "Tên lỗi", "Tổng", ...classes.map((item) => item.class_name)]
  sheet.columns = [
    { width: 7 },
    { width: 20 },
    { width: 38 },
    { width: 11 },
    ...classes.map(() => ({ width: 10 })),
  ]
  const finalColumn = excelColumnName(header.length)
  sheet.mergeCells(`A1:${finalColumn}1`)
  sheet.getCell("A1").value = "THỐNG KÊ VI PHẠM NỀ NẾP"
  sheet.getCell("A1").font = { ...baseFont, size: 14, bold: true }
  sheet.getCell("A1").alignment = { horizontal: "center", vertical: "middle" }
  sheet.mergeCells(`A2:${finalColumn}2`)
  sheet.getCell("A2").value = subtitle
  sheet.getCell("A2").font = { ...baseFont, bold: true }
  sheet.getCell("A2").alignment = { horizontal: "center", vertical: "middle" }
  const headerRow = sheet.getRow(4)
  headerRow.values = header
  headerRow.font = { ...baseFont, bold: true }
  headerRow.alignment = { horizontal: "center", vertical: "middle", wrapText: true }
  headerRow.height = 32
  headerRow.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9EAF7" } }
  })
  const largestTotal = Math.max(1, ...matrix.rows.map((item) => Number(item.total_quantity || 0)))
  matrix.rows.forEach((item, index) => {
    const row = sheet.getRow(index + 5)
    row.values = [index + 1, item.category, item.rule_name, item.total_quantity, ...classes.map((entry) => Number(item.values[entry.class_name] || 0))]
    row.height = 20
    const ratio = Number(item.total_quantity || 0) / largestTotal
    const totalCell = row.getCell(4)
    totalCell.font = { ...baseFont, bold: true }
    totalCell.fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: ratio >= 0.7 ? "FFF4CCCC" : ratio >= 0.35 ? "FFFFE699" : "FFE2F0D9" },
    }
  })
  const totalRow = sheet.getRow(matrix.rows.length + 5)
  totalRow.values = ["", "", "TỔNG", matrix.rows.reduce((sum, item) => sum + item.total_quantity, 0), ...classes.map((entry) => Number(matrix.class_totals[entry.class_name] || 0))]
  totalRow.font = { ...baseFont, bold: true }
  totalRow.eachCell((cell) => {
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF2CC" } }
  })
  sheet.eachRow({ includeEmpty: false }, (row) => {
    row.eachCell((cell, columnNumber) => {
      cell.font = cell.font ? { ...baseFont, bold: Boolean(cell.font.bold) } : { ...baseFont }
      cell.alignment = { horizontal: columnNumber <= 3 ? "left" : "center", vertical: "middle", wrapText: true }
      cell.border = {
        top: { style: "thin", color: { argb: "FFB7C9D6" } },
        left: { style: "thin", color: { argb: "FFB7C9D6" } },
        bottom: { style: "thin", color: { argb: "FFB7C9D6" } },
        right: { style: "thin", color: { argb: "FFB7C9D6" } },
      }
    })
  })
  sheet.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 0 }
  return sheet
}

function styleReportTable(sheet, startRow, startColumn, headers, rows, widths) {
  widths.forEach((width, index) => {
    sheet.getColumn(startColumn + index).width = width
  })
  const headerRow = sheet.getRow(startRow)
  headers.forEach((header, index) => {
    const cell = headerRow.getCell(startColumn + index)
    cell.value = header
    cell.font = { name: "Times New Roman", size: 11, bold: true }
    cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true }
    cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9EAF7" } }
  })
  rows.forEach((values, rowIndex) => {
    const row = sheet.getRow(startRow + rowIndex + 1)
    values.forEach((value, columnIndex) => {
      const cell = row.getCell(startColumn + columnIndex)
      cell.value = value
      cell.font = { name: "Times New Roman", size: 11 }
      cell.alignment = { horizontal: columnIndex === 0 ? "left" : "center", vertical: "middle", wrapText: true }
    })
  })
  for (let rowIndex = startRow; rowIndex < startRow + Math.max(1, rows.length + 1); rowIndex += 1) {
    for (let columnIndex = startColumn; columnIndex < startColumn + headers.length; columnIndex += 1) {
      sheet.getRow(rowIndex).getCell(columnIndex).border = {
        top: { style: "thin", color: { argb: "FFB7C9D6" } },
        left: { style: "thin", color: { argb: "FFB7C9D6" } },
        bottom: { style: "thin", color: { argb: "FFB7C9D6" } },
        right: { style: "thin", color: { argb: "FFB7C9D6" } },
      }
    }
  }
}

function addViolationReportSheet(workbook, statistics) {
  const sheet = workbook.addWorksheet("Báo cáo")
  const baseFont = { name: "Times New Roman", size: 11 }
  const weekTitle = `Tuần ${statistics.week.week_number}: ${formatVietnameseDate(statistics.week.start_date)} - ${formatVietnameseDate(statistics.week.end_date)}`
  sheet.columns = [{ width: 29 }, { width: 14 }, { width: 4 }, { width: 20 }, { width: 14 }, { width: 4 }, { width: 34 }, { width: 14 }]
  sheet.mergeCells("A1:H1")
  sheet.getCell("A1").value = "BÁO CÁO"
  sheet.getCell("A1").font = { ...baseFont, size: 15, bold: true }
  sheet.getCell("A1").alignment = { horizontal: "center", vertical: "middle" }
  sheet.mergeCells("A2:H2")
  sheet.getCell("A2").value = weekTitle
  sheet.getCell("A2").font = { ...baseFont, bold: true }
  sheet.getCell("A2").alignment = { horizontal: "center", vertical: "middle" }

  const metrics = [
    ["Tổng lượt vi phạm", statistics.summary.total_quantity],
    ["Lớp có phát sinh", statistics.summary.affected_class_count],
    ["Lỗi đã phát sinh", statistics.summary.rule_count],
    ["Phiếu đã ký", statistics.summary.signed_session_count],
  ]
  metrics.forEach(([label, value], index) => {
    const column = index * 2 + 1
    const labelCell = sheet.getRow(4).getCell(column)
    const valueCell = sheet.getRow(5).getCell(column)
    sheet.mergeCells(4, column, 4, column + 1)
    sheet.mergeCells(5, column, 5, column + 1)
    labelCell.value = label
    labelCell.font = { ...baseFont, bold: true }
    labelCell.alignment = { horizontal: "center", vertical: "middle" }
    labelCell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9EAF7" } }
    valueCell.value = value
    valueCell.font = { ...baseFont, size: 14, bold: true }
    valueCell.alignment = { horizontal: "center", vertical: "middle" }
  })

  styleReportTable(sheet, 8, 1, ["Khối", "Tổng lượt"], statistics.by_grade.map((item) => [`Khối ${item.grade}`, item.total_quantity]), [29, 14])
  styleReportTable(sheet, 8, 4, ["Lớp cần lưu ý", "Tổng lượt"], statistics.by_class.filter((item) => item.total_quantity > 0).slice(0, 10).map((item) => [item.class_name, item.total_quantity]), [20, 14])
  styleReportTable(sheet, 8, 7, ["Lỗi cần quán triệt", "Tổng lượt"], statistics.by_rule.slice(0, 10).map((item) => [item.rule_name, item.total_quantity]), [34, 14])
  styleReportTable(sheet, 21, 1, ["Ngày", "Tổng lượt"], statistics.by_day.map((item) => [formatVietnameseDate(item.date), item.total_quantity]), [29, 14])
  const comparisonText = statistics.previous_week
    ? `So với tuần ${statistics.previous_week.week_number}: ${statistics.summary.previous_delta > 0 ? "+" : ""}${statistics.summary.previous_delta} lượt vi phạm.`
    : "Chưa có dữ liệu tuần trước để đối chiếu."
  sheet.mergeCells("D21:H21")
  sheet.getCell("D21").value = "Nhận định nhanh"
  sheet.getCell("D21").font = { ...baseFont, bold: true }
  sheet.getCell("D21").alignment = { horizontal: "center", vertical: "middle" }
  sheet.getCell("D21").fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFD9EAF7" } }
  sheet.mergeCells("D22:H24")
  sheet.getCell("D22").value = comparisonText
  sheet.getCell("D22").font = baseFont
  sheet.getCell("D22").alignment = { horizontal: "left", vertical: "middle", wrapText: true }
  ;["D21", "D22"].forEach((address) => {
    sheet.getCell(address).border = {
      top: { style: "thin", color: { argb: "FFB7C9D6" } },
      left: { style: "thin", color: { argb: "FFB7C9D6" } },
      bottom: { style: "thin", color: { argb: "FFB7C9D6" } },
      right: { style: "thin", color: { argb: "FFB7C9D6" } },
    }
  })
  sheet.getRow(1).height = 25
  sheet.getRow(2).height = 20
  sheet.getRow(5).height = 28
  sheet.pageSetup = { orientation: "landscape", fitToPage: true, fitToWidth: 1, fitToHeight: 1 }
}

async function exportViolationStatisticsWorkbook(res, statistics) {
  const workbook = new ExcelJS.Workbook()
  const weekTitle = `Tuần ${statistics.week.week_number}: ${formatVietnameseDate(statistics.week.start_date)} - ${formatVietnameseDate(statistics.week.end_date)}`
  addViolationReportSheet(workbook, statistics)
  addViolationMatrixSheet(workbook, "Tổng hợp", weekTitle, statistics.matrix, statistics.classes)
  statistics.days.forEach((day) => {
    addViolationMatrixSheet(workbook, shortDaySheetName(day.date), `Ngày ${formatVietnameseDate(day.date)} | ${weekTitle}`, day.matrix, statistics.classes)
  })
  const buffer = await workbook.xlsx.writeBuffer()
  res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
  res.setHeader("Content-Disposition", `attachment; filename="thong_ke_vi_pham_tuan_${statistics.week.week_number || statistics.week.id}.xlsx"`)
  res.send(Buffer.from(buffer))
}

function exportExcelWorkbookForPeriod(res, opts) {
  const { fileName, periodTitleByGrade, periodLine2, rowsByGrade } = opts
  const workbook = new ExcelJS.Workbook()
  const baseFont = { name: "Times New Roman", size: 12 }

    ; ([10, 11, 12]).forEach((g) => {
      const list = (rowsByGrade[g] || []).slice()

      // Order rows by class name (10A1..), but keep rank/note computed by score.
      list.sort((a, b) => {
        const aa = parseClassNatural(a.class_name)
        const bb = parseClassNatural(b.class_name)
        if (aa.g !== bb.g) return aa.g - bb.g
        if (aa.num !== bb.num) return aa.num - bb.num
        return aa.name.localeCompare(bb.name)
      })

      const ws = workbook.addWorksheet(`Khoi ${g}`)

      ws.columns = [
        { header: "Lớp", key: "class_name", width: 10 },
        { header: "Điểm cộng", key: "plus_points", width: 14 },
        { header: "Điểm trừ", key: "minus_points", width: 14 },
        { header: "Tổng điểm", key: "total_score", width: 14 },
        { header: "Xếp hạng", key: "rank", width: 10 },
        { header: "Ghi chú", key: "note", width: 20 },
      ]

      const title = String(periodTitleByGrade(g))
      const line2 = String(periodLine2)

      ws.mergeCells("A1:F2")
      ws.getCell("A1").value = title
      ws.getCell("A1").font = { ...baseFont, bold: true }
      ws.getCell("A1").alignment = { horizontal: "center", vertical: "middle" }

      ws.mergeCells("A3:F3")
      ws.getCell("A3").value = line2
      ws.getCell("A3").font = { ...baseFont, bold: true }
      ws.getCell("A3").alignment = { horizontal: "center", vertical: "middle" }

      const headerRow = ws.getRow(4)
      headerRow.values = ["Lớp", "Điểm cộng", "Điểm trừ", "Tổng điểm", "Xếp hạng", "Ghi chú"]
      headerRow.font = { ...baseFont, bold: true }
      headerRow.alignment = { horizontal: "center", vertical: "middle" }
      headerRow.height = 18

      let rowIndex = 5
      list.forEach((r) => {
        const row = ws.getRow(rowIndex++)
        row.getCell(1).value = String(r.class_name)
        row.getCell(2).value = Number(r.plus_points || 0)
        row.getCell(3).value = Number(r.minus_points || 0)
        row.getCell(4).value = Number(r.total_score || 0)
        row.getCell(5).value = Number(r.rank || 0)
        const note = String(r.note || "")
        row.getCell(6).value = note
        if (note) row.getCell(6).font = { ...baseFont, bold: true }
        row.height = 16
      })

      ws.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell((cell) => {
          if (!cell.font) cell.font = { ...baseFont }
          if (!cell.alignment)
            cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true }
          cell.border = {
            top: { style: "thin", color: { argb: "FFD9E2F3" } },
            left: { style: "thin", color: { argb: "FFD9E2F3" } },
            bottom: { style: "thin", color: { argb: "FFD9E2F3" } },
            right: { style: "thin", color: { argb: "FFD9E2F3" } },
          }
        })
      })
    })

  workbook.xlsx
    .writeBuffer()
    .then((buf) => {
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      )
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`)
      res.send(Buffer.from(buf))
    })
    .catch((err) => {
      res.status(500).json({ error: err?.message || "Export failed" })
    })
}

function exportExcelWorkbookForWeek(res, { fileName, week, rowsByGrade }) {
  const workbook = new ExcelJS.Workbook()
  const baseFont = { name: "Times New Roman", size: 13 }
  const formatDDMM = (iso) => {
    const parts = String(iso || "").split("-")
    return parts.length === 3 ? `${parts[2]}/${parts[1]}` : ""
  }

  ;[10, 11, 12].forEach((grade) => {
    const rows = (rowsByGrade[grade] || []).slice().sort((a, b) => {
      const aa = parseClassNatural(a.class_name)
      const bb = parseClassNatural(b.class_name)
      if (aa.g !== bb.g) return aa.g - bb.g
      if (aa.num !== bb.num) return aa.num - bb.num
      return aa.name.localeCompare(bb.name)
    })

    const ws = workbook.addWorksheet(`Khối ${grade}`)
    ws.columns = [
      { width: 10 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 10 },
      { width: 20 },
    ]

    ws.mergeCells("A1:F2")
    ws.getCell("A1").value = `KẾT QUẢ THI ĐUA CỜ ĐỎ KHỐI ${grade}`
    ws.getCell("A1").font = { ...baseFont, bold: true }
    ws.getCell("A1").alignment = { horizontal: "center", vertical: "middle" }
    ws.getCell("A1").fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFFFA500" },
    }

    ws.mergeCells("A3:F3")
    ws.getCell("A3").value = `Tuần ${week.week_number}: Từ ngày ${formatDDMM(week.start_date)} đến ngày ${formatDDMM(week.end_date)}`
    ws.getCell("A3").font = { ...baseFont, bold: true }
    ws.getCell("A3").alignment = { horizontal: "center", vertical: "middle" }
    ws.getCell("A3").fill = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FF91D14E" },
    }

    const headerRow = ws.getRow(4)
    headerRow.values = ["Lớp", "Điểm cộng", "Điểm trừ", "Tổng điểm", "Xếp hạng", "Ghi chú"]
    headerRow.font = { ...baseFont, bold: true }
    headerRow.alignment = { horizontal: "center", vertical: "middle" }
    headerRow.height = 18

    let rowIndex = 5
    for (const item of rows) {
      const row = ws.getRow(rowIndex++)
      row.getCell(1).value = String(item.class_name || "")
      row.getCell(2).value = Number(item.plus_points || 0)
      row.getCell(3).value = Number(item.minus_points || 0)
      row.getCell(4).value = Number(item.total_score || 0)
      row.getCell(5).value = Number(item.rank || 0)
      const note = String(item.note || "")
      row.getCell(6).value = note
      row.height = 16

      const noteUpper = note.toUpperCase()
      let fill = null
      if (noteUpper.includes("HẠNG NHẤT")) {
        fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFF0000" } }
      } else if (noteUpper.includes("HẠNG NHÌ")) {
        fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0170C1" } }
      } else if (noteUpper.includes("HẠNG BA")) {
        fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0FAFED" } }
      } else if (noteUpper.includes("HẠNG CHÓT")) {
        fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } }
      }
      if (fill) {
        for (let column = 1; column <= 6; column += 1) {
          row.getCell(column).fill = fill
          row.getCell(column).font = { ...baseFont, bold: true }
        }
      }
    }

    ws.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell((cell) => {
        if (!cell.font) cell.font = { ...baseFont }
        else cell.font = { ...baseFont, bold: Boolean(cell.font.bold) }
        if (!cell.alignment) {
          cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true }
        } else {
          cell.alignment = { ...cell.alignment, wrapText: true }
        }
        cell.border = {
          top: { style: "thin", color: { argb: "FF000000" } },
          left: { style: "thin", color: { argb: "FF000000" } },
          bottom: { style: "thin", color: { argb: "FF000000" } },
          right: { style: "thin", color: { argb: "FF000000" } },
        }
      })
    })
  })

  workbook.xlsx
    .writeBuffer()
    .then((buffer) => {
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      )
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`)
      res.send(Buffer.from(buffer))
    })
    .catch((err) => res.status(500).json({ error: err?.message || "Export failed" }))
}

function exportExcelWorkbookForMonth(res, opts) {
  const { fileName, periodTitleByGrade, periodLine2, rowsByGrade } = opts
  const workbook = new ExcelJS.Workbook()
  const baseFont = { name: "Times New Roman", size: 12 }

    ; ([10, 11, 12]).forEach((g) => {
      const list = (rowsByGrade[g] || []).slice()

      list.sort((a, b) => {
        const aa = parseClassNatural(a.class_name)
        const bb = parseClassNatural(b.class_name)
        if (aa.g !== bb.g) return aa.g - bb.g
        if (aa.num !== bb.num) return aa.num - bb.num
        return aa.name.localeCompare(bb.name)
      })

      const ws = workbook.addWorksheet(`Khoi ${g}`)
      ws.columns = [
        { header: "Lớp", key: "class_name", width: 10 },
        { header: "Tổng tuần", key: "week_total", width: 14 },
        { header: "Điểm phong trào tháng", key: "month_adjust_points", width: 22 },
        { header: "Tổng điểm", key: "total_score", width: 14 },
        { header: "Xếp hạng", key: "rank", width: 10 },
        { header: "Ghi chú", key: "note", width: 20 },
      ]

      const title = String(periodTitleByGrade(g))
      const line2 = String(periodLine2)

      ws.mergeCells("A1:F2")
      ws.getCell("A1").value = title
      ws.getCell("A1").font = { ...baseFont, bold: true }
      ws.getCell("A1").alignment = { horizontal: "center", vertical: "middle" }
      ws.getCell("A1").fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FFFFA500" },
      }

      ws.mergeCells("A3:F3")
      ws.getCell("A3").value = line2
      ws.getCell("A3").font = { ...baseFont, bold: true }
      ws.getCell("A3").alignment = { horizontal: "center", vertical: "middle" }
      ws.getCell("A3").fill = {
        type: "pattern",
        pattern: "solid",
        fgColor: { argb: "FF91D14E" },
      }

      const headerRow = ws.getRow(4)
      headerRow.values = ["Lớp", "Tổng tuần", "Điểm phong trào tháng", "Tổng điểm", "Xếp hạng", "Ghi chú"]
      headerRow.font = { ...baseFont, bold: true }
      headerRow.alignment = { horizontal: "center", vertical: "middle" }
      headerRow.height = 18

      let rowIndex = 5
      list.forEach((r) => {
        const row = ws.getRow(rowIndex++)
        row.getCell(1).value = String(r.class_name)
        row.getCell(2).value = r.week_total == null ? null : Number(r.week_total)
        row.getCell(3).value = r.month_adjust_points == null ? null : Number(r.month_adjust_points)
        row.getCell(4).value = Number(r.total_score || 0)
        row.getCell(5).value = Number(r.rank || 0)
        const note = String(r.note || "").toUpperCase()
        row.getCell(6).value = note
        if (note) row.getCell(6).font = { ...baseFont, bold: true }

        const noteUpper = note
        let fill = null
        if (noteUpper.includes("HẠNG NHẤT")) {
          fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFF0000" } }
        } else if (noteUpper.includes("HẠNG NHÌ")) {
          fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0170C1" } }
        } else if (noteUpper.includes("HẠNG BA")) {
          fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF0FAFED" } }
        } else if (noteUpper.includes("HẠNG CHÓT")) {
          fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFF00" } }
        }
        if (fill) {
          for (let c = 1; c <= 6; c += 1) {
            const cell = row.getCell(c)
            cell.fill = fill
            cell.font = { ...baseFont, bold: true }
          }
        }
        row.height = 16
      })

      ws.eachRow({ includeEmpty: false }, (row) => {
        row.eachCell((cell) => {
          if (!cell.font) cell.font = { ...baseFont }
          if (!cell.alignment) {
            cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true }
          }
          cell.border = {
            top: { style: "thin" },
            left: { style: "thin" },
            bottom: { style: "thin" },
            right: { style: "thin" },
          }
        })
      })
    })

  workbook.xlsx
    .writeBuffer()
    .then((buf) => {
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      )
      res.setHeader("Content-Disposition", `attachment; filename="${fileName}"`)
      res.send(Buffer.from(buf))
    })
    .catch((err) => {
      res.status(500).json({ error: err?.message || "Export failed" })
    })
}

function writeWeeklyScores(weekId, rows, cb) {
  ; (async () => {
    try {
      await db.withTransaction(async () => {
        await db.run("DELETE FROM weekly_scores WHERE week_id=?", [weekId])
        for (const r of rows || []) {
          await db.run(
            `
              INSERT INTO weekly_scores
              (week_id,class_name,score,updated_at)
              VALUES(?,?,?,?)
            `,
            [weekId, r.class_name, r.score, time.now()],
          )
        }
      })
      cb(null)
    } catch (err) {
      cb(err)
    }
  })()
}

function periodToRowsByGrade(rows) {
  const grouped = { 10: [], 11: [], 12: [] }

  for (const row of rows || []) {
    const grade = Number(row.grade || 0)
    if (!grouped[grade]) grouped[grade] = []
    grouped[grade].push({
      ...row,
      total_score: Number(row.total_score || 0),
      plus_points: Number(row.plus_points || 0),
      minus_points: Number(row.minus_points || 0),
    })
  }

  Object.keys(grouped).forEach((grade) => {
    const sorted = grouped[grade].sort((a, b) => {
      const ds = Number(b.total_score || 0) - Number(a.total_score || 0)
      if (ds !== 0) return ds
      const aa = parseClassNatural(a.class_name)
      const bb = parseClassNatural(b.class_name)
      if (aa.g !== bb.g) return aa.g - bb.g
      if (aa.num !== bb.num) return aa.num - bb.num
      return aa.name.localeCompare(bb.name)
    })
    grouped[grade] = annotateNotesAndRanks(sorted)
  })

  return grouped
}

function writePeriodScores(table, keyField, key, rowsByGrade, cb) {
  ; (async () => {
    try {
      await db.withTransaction(async () => {
        await db.run(`DELETE FROM ${table} WHERE ${keyField}=?`, [key])

        const grades = Object.keys(rowsByGrade || {})
          .map((value) => Number(value))
          .filter((value) => Number.isFinite(value))
          .sort((a, b) => a - b)

        for (const grade of grades) {
          for (const row of rowsByGrade[grade] || []) {
            await db.run(
              `
                INSERT INTO ${table}
                (${keyField}, class_name, grade, plus_points, minus_points, total_score, rank, note, updated_at)
                VALUES(?,?,?,?,?,?,?,?,?)
                ON CONFLICT(${keyField}, class_name)
                DO UPDATE SET
                  grade=excluded.grade,
                  plus_points=excluded.plus_points,
                  minus_points=excluded.minus_points,
                  total_score=excluded.total_score,
                  rank=excluded.rank,
                  note=excluded.note,
                  updated_at=excluded.updated_at
              `,
              [
                key,
                row.class_name,
                Number(row.grade || grade || 0),
                Number(row.plus_points || 0),
                Number(row.minus_points || 0),
                Number(row.total_score || 0),
                Number(row.rank || 0),
                String(row.note || ""),
                time.now(),
              ],
            )
          }
        }
      })
      cb(null)
    } catch (err) {
      cb(err)
    }
  })()
}

function loadPeriodScores(table, keyField, key, cb) {
  db.all(
    `
      SELECT
        ${keyField} as period_key,
        class_name,
        grade,
        plus_points,
        minus_points,
        total_score,
        rank,
        note,
        updated_at
      FROM ${table}
      WHERE ${keyField}=?
      ORDER BY grade ASC, rank ASC, total_score DESC, class_name ASC
    `,
    [key],
    (err, rows) => {
      if (err) return cb(err)
      cb(null, rows || [])
    },
  )
}

function classGrade(className) {
  const grade = parseInt(String(className || "").trim(), 10)
  return Number.isFinite(grade) ? grade : 0
}

function findClassSummary(scoresByGrade, className) {
  const normalized = String(className || "").trim().toUpperCase()
  const grade = classGrade(normalized)
  const rows = scoresByGrade?.[grade] || []
  return rows.find((row) => String(row.class_name || "").trim().toUpperCase() === normalized) || null
}

function buildClassPeriodPayload({ periodType, key, meta, scoresByGrade, className }) {
  const grade = classGrade(className)
  const ranking = scoresByGrade?.[grade] || []
  const mySummary = findClassSummary(scoresByGrade, className)

  return {
    period_type: periodType,
    period_key: key,
    closed_at: meta?.closed_at || null,
    week_ids: meta?.week_ids || [],
    month_keys: meta?.month_keys || [],
    semester_keys: meta?.semester_keys || [],
    scores_by_grade: scoresByGrade,
    ranking,
    my_summary: mySummary,
    stats: {
      class_count: ranking.length,
      week_count: (meta?.week_ids || []).length,
      month_count: (meta?.month_keys || []).length,
      semester_count: (meta?.semester_keys || []).length,
      my_rank: mySummary?.rank || null,
    },
  }
}

function loadComputedPeriodSummary(periodType, key, cb) {
  const configByType = {
    month: {
      keyField: "month_key",
      scoreTable: "month_scores",
      adjustmentTable: "month_adjustments",
      loadSummary: loadMonthSummary,
      transformRows: toMonthRows,
    },
    semester: {
      keyField: "semester_key",
      scoreTable: "semester_scores",
      adjustmentTable: "semester_adjustments",
      loadSummary: loadSemesterSummary,
      transformRows: (rows) => rows || [],
    },
    year: {
      keyField: "year_key",
      scoreTable: "year_scores",
      adjustmentTable: "year_adjustments",
      loadSummary: loadYearSummary,
      transformRows: (rows) => rows || [],
    },
  }
  const config = configByType[periodType]
  if (!config) return cb(Object.assign(new Error("Invalid period"), { status: 400 }))

  config.loadSummary(key, (metaErr, meta) => {
    if (metaErr) return cb(metaErr)
    if (!meta) return cb(Object.assign(new Error("Period not found"), { status: 404 }))

    if (meta.closed_at) {
      return loadAdjustments(config.adjustmentTable, config.keyField, key, (adjustErr, adjustments) => {
        if (adjustErr) return cb(adjustErr)
        computePeriodForDisplay(periodType, key, meta, adjustments, (scoreErr, scores) => {
          if (scoreErr) return cb(scoreErr)
          cb(null, { meta, scores_by_grade: periodToRowsByGrade(scores || []) })
        })
      })
    }

    const weekIds = meta.week_ids || []
    if (!weekIds.length) {
      return cb(null, { meta, scores_by_grade: periodToRowsByGrade([]) })
    }

    loadAdjustments(config.adjustmentTable, config.keyField, key, (adjustErr, adjustments) => {
      if (adjustErr) return cb(adjustErr)
      const compute = periodType === "month"
        ? (done) => computePeriodFromWeeks(weekIds, adjustments, done)
        : (done) => computeFromChildPeriods(periodType, meta, adjustments, done)
      compute((computeErr, rawRows) => {
        if (computeErr) return cb(computeErr)
        const rows = config.transformRows(rawRows || [])
        cb(null, { meta, scores_by_grade: periodToRowsByGrade(rows) })
      })
    })
  })
}

function computeFromChildPeriods(periodType, meta, adjustments, cb) {
  const childType = periodType === "semester" ? "month" : "semester"
  const keys = [...new Set(periodType === "semester" ? meta.month_keys || [] : meta.semester_keys || [])]
  if (!keys.length) return cb(new Error(periodType === "semester" ? "Học kỳ chưa có tháng để tính điểm" : "Năm học chưa có học kỳ để tính điểm"))
  const totals = new Map()
  const next = (index) => {
    if (index === keys.length) {
      for (const row of totals.values()) {
        const adjustment = adjustments?.get(row.class_name)
        row.adjust_plus = Number(adjustment?.plus_points || 0)
        row.adjust_minus = Number(adjustment?.minus_points || 0)
        row.adjust_reason = adjustment?.reason || ""
        row.plus_points += row.adjust_plus
        row.minus_points += row.adjust_minus
        row.total_score = row.child_total + row.adjust_plus - row.adjust_minus
      }
      return cb(null, [...totals.values()])
    }
    loadComputedPeriodSummary(childType, keys[index], (err, result) => {
      if (err) return cb(err)
      for (const rows of Object.values(result.scores_by_grade)) {
        for (const child of rows) {
          let row = totals.get(child.class_name)
          if (!row) {
            row = { class_name: child.class_name, grade: Number(child.grade), child_total: 0, plus_points: 0, minus_points: 0, child_details: [] }
            totals.set(child.class_name, row)
          }
          row.child_total += Number(child.total_score || 0)
          row.plus_points += Number(child.plus_points || 0)
          row.minus_points += Number(child.minus_points || 0)
          row.child_details.push({ period_key: keys[index], total_score: Number(child.total_score || 0) })
        }
      }
      next(index + 1)
    })
  }
  next(0)
}

function computePeriodForDisplay(periodType, key, meta, adjustments, cb) {
  if (meta?.closed_at) {
    return loadPeriodScores(`${periodType}_scores`, `${periodType}_key`, key, (err, scores) => {
      if (err) return cb(err)
      const childKeys = periodType === "month" ? meta.week_ids : periodType === "semester" ? meta.month_keys : meta.semester_keys
      if (!childKeys?.length) return cb(null, scores)
      const compute = periodType === "month"
        ? (done) => computePeriodFromWeeks(meta.week_ids || [], adjustments, done)
        : (done) => computeFromChildPeriods(periodType, meta, adjustments, done)
      compute((computeErr, currentRows) => {
        if (computeErr) return cb(computeErr)
        const current = new Map((periodType === "month" ? toMonthRows(currentRows) : currentRows).map((row) => [row.class_name, row]))
        cb(null, scores.map((score) => {
          const detail = current.get(score.class_name)
          if (!detail || Math.abs(Number(detail.total_score) - Number(score.total_score)) > 1e-9) return score
          return { ...detail, ...score }
        }))
      })
    })
  }
  if (periodType === "month") {
    return computePeriodFromWeeks(meta.week_ids || [], adjustments, cb)
  }
  return computeFromChildPeriods(periodType, meta, adjustments, cb)
}

function loadComputedWeekSummary(weekId, cb) {
  db.get(`SELECT * FROM schedule_weeks WHERE id=? LIMIT 1`, [weekId], (weekErr, week) => {
    if (weekErr) return cb(weekErr)
    if (!week) return cb(Object.assign(new Error("Week not found"), { status: 404 }))

    isWeekClosed(weekId, (closedErr, closed, closedAt) => {
      if (closedErr) return cb(closedErr)
      weekBreakdowns(weekId, (breakdownErr, rows) => {
        if (breakdownErr) return cb(breakdownErr)
        const scoresByGrade = periodToRowsByGrade(rows || [])
        const scores = []
        Object.keys(scoresByGrade).forEach((grade) => {
          ; (scoresByGrade[grade] || []).forEach((row) => {
            scores.push({
              class_name: row.class_name,
              score: Number(row.total_score || 0),
              rank: row.rank,
              updated_at: null,
            })
          })
        })
        cb(null, {
          week,
          closed_at: closed ? closedAt || null : null,
          scores_by_grade: scoresByGrade,
          scores: closed ? scores : [],
        })
      })
    })
  })
}

async function loadCurrentPeriodTree() {
  const configuredYear =
    normalizeYearKey(await SystemSettingService.get("school_year", "2026-2027")) || "2026-2027"

  const schoolYear =
    (await db.get(
      `
        SELECT id, name as year_key, start_year, end_year
        FROM school_years
        WHERE name=?
        LIMIT 1
      `,
      [configuredYear],
    )) || { id: null, year_key: configuredYear }

  const semesters = await db.all(
    `
      SELECT
        s.id,
        s.school_year_id,
        s.semester_number,
        s.name,
        (y.name || '-HK' || s.semester_number) as semester_key,
        ss.closed_at
      FROM semesters s
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN semester_summaries ss
        ON ss.semester_key = (y.name || '-HK' || s.semester_number)
      WHERE y.name=?
      ORDER BY s.semester_number ASC, s.id ASC
    `,
    [configuredYear],
  )

  const months = await db.all(
    `
      SELECT
        m.id,
        m.semester_id,
        m.month_number,
        m.month_key,
        m.name,
        (y.name || '-HK' || s.semester_number) as semester_key,
        ms.closed_at
      FROM months m
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN month_summaries ms
        ON ms.month_key = m.month_key
      WHERE y.name=?
      ORDER BY s.semester_number ASC, ${monthOrderSql("m")} ASC, m.id ASC
    `,
    [configuredYear],
  )

  const weeks = await db.all(
    `
      SELECT
        w.id,
        w.week_number,
        w.start_date,
        w.end_date,
        w.month_id,
        m.month_key,
        (y.name || '-HK' || s.semester_number) as semester_key,
        wc.closed_at
      FROM schedule_weeks w
      JOIN months m
        ON m.id = w.month_id
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN week_closings wc
        ON wc.week_id = w.id
      WHERE y.name=?
      ORDER BY s.semester_number ASC, ${monthOrderSql("m")} ASC, w.week_number ASC, w.start_date ASC, w.id ASC
    `,
    [configuredYear],
  )

  const weeksByMonth = new Map()
    ; (weeks || []).forEach((week) => {
      const key = String(week.month_key)
      if (!weeksByMonth.has(key)) weeksByMonth.set(key, [])
      weeksByMonth.get(key).push(week)
    })

  const monthsBySemester = new Map()
    ; (months || []).forEach((month) => {
      const key = String(month.semester_key)
      if (!monthsBySemester.has(key)) monthsBySemester.set(key, [])
      monthsBySemester.get(key).push({
        ...month,
        weeks: weeksByMonth.get(String(month.month_key)) || [],
      })
    })

  return {
    school_year: schoolYear,
    semesters: (semesters || []).map((semester) => ({
      ...semester,
      months: monthsBySemester.get(String(semester.semester_key)) || [],
    })),
  }
}

function computeViolationHash(sessionId, cb) {
  db.all(
    `
      SELECT rule_id, score_delta_snapshot, quantity, note
      FROM duty_violations
      WHERE session_id=?
      ORDER BY rule_id ASC, note ASC, id ASC
    `,
    [sessionId],
    (err, rows) => {
      if (err) return cb(err)
      const normalized = rows.map((r) => ({
        rule_id: Number(r.rule_id),
        score_delta_snapshot: Number(r.score_delta_snapshot || 0),
        quantity: Number(r.quantity || 0),
        note: String(r.note || ""),
      }))
      db.all(
        `SELECT file_path, file_name, mime_type, byte_size, sort_order FROM duty_evidence_images WHERE session_id=? ORDER BY sort_order ASC, id ASC`,
        [sessionId],
        (evidenceErr, evidenceRows) => {
          if (evidenceErr) return cb(evidenceErr)
          const snapshot = {
            violations: normalized,
            evidences: (evidenceRows || []).map((item) => ({
              file_path: String(item.file_path || ""),
              file_name: String(item.file_name || ""),
              mime_type: String(item.mime_type || ""),
              byte_size: Number(item.byte_size || 0),
              sort_order: Number(item.sort_order || 0),
            })),
          }
          cb(null, crypto.createHash("sha256").update(JSON.stringify(snapshot)).digest("hex"))
        },
      )
    },
  )
}

function ensureSignedSnapshot(sessionId, cb) {
  db.get(
    `SELECT status, signed_snapshot_hash FROM duty_sessions WHERE id=? LIMIT 1`,
    [sessionId],
    (err, row) => {
      if (err) return cb(err)
      if (!row) return cb(null, { ensured: false })
      if (row.status !== "signed" || row.signed_snapshot_hash) {
        return cb(null, { ensured: false, hash: row.signed_snapshot_hash || null })
      }

      computeViolationHash(sessionId, (err, hash) => {
        if (err) return cb(err)
        db.run(
          `UPDATE duty_sessions SET signed_snapshot_hash=? WHERE id=?`,
          [hash, sessionId],
          (err) => {
            if (err) return cb(err)
            cb(null, { ensured: true, hash })
          },
        )
      })
    },
  )
}

function syncSignedStatusAfterChange(sessionId, action, cb) {
  db.get(
    `SELECT status, signed_snapshot_hash FROM duty_sessions WHERE id=? LIMIT 1`,
    [sessionId],
    (err, row) => {
      if (err) return cb(err)
      if (!row || !row.signed_snapshot_hash) return cb(null, { changed: false })

      computeViolationHash(sessionId, (err, hash) => {
        if (err) return cb(err)

        if (hash === row.signed_snapshot_hash) {
          if (row.status === "signed") return cb(null, { changed: false })
          db.get(
            `
              SELECT signed_at
              FROM duty_signatures
              WHERE session_id=?
              ORDER BY id DESC
              LIMIT 1
            `,
            [sessionId],
            (err, sig) => {
              if (err) return cb(err)
              const signedAt = sig?.signed_at || time.now()
              db.run(
                `UPDATE duty_sessions SET status='signed', signed_at=? WHERE id=?`,
                [signedAt, sessionId],
                (err) => {
                  if (err) return cb(err)
                  cb(null, { changed: true, restored: true })
                },
              )
            },
          )
          return
        }

        if (row.status !== "signed") return cb(null, { changed: false })
        db.run(
          `UPDATE duty_sessions SET status='draft', signed_at=NULL WHERE id=?`,
          [sessionId],
          (err) => {
            if (err) return cb(err)
            cb(null, { changed: true, previousStatus: "signed", nextStatus: "draft" })
          },
        )
      })
    },
  )
}

function aggregateSessions(whereSql, params, cb) {

  db.all(
    `
      SELECT
        s.id,
        s.week_id,
        s.date,
        s.red_class,
        s.duty_class,
        s.status,
        s.created_at,
        s.signed_at,
        ds.photo_path as signature_photo_path,
        ds.signature_svg,
        ds.signature_width,
        ds.signature_height,
        COALESCE(ds.confirmation_method, CASE WHEN ds.photo_path IS NOT NULL THEN 'legacy_photo' WHEN EXISTS (SELECT 1 FROM duty_revision_logs log WHERE log.session_id = s.id AND log.action = 'sign:admin') THEN 'admin_override' ELSE 'legacy_unknown' END) as confirmation_method,
        ${effectiveViolationScoreSql("v", "r")} as violation_score,
        COALESCE(MAX(b.points), 0) as bonus_points,
        ROUND((${effectiveViolationScoreSql("v", "r")} + COALESCE(MAX(b.points), 0))::numeric, 1)::double precision as total_score
      FROM duty_sessions s
      LEFT JOIN duty_violations v
        ON v.session_id = s.id
      LEFT JOIN rules r
        ON r.id = v.rule_id
      LEFT JOIN daily_bonus b
        ON b.week_id = s.week_id
       AND b.date = s.date
       AND b.class_name = s.duty_class
      ${latestSignatureJoin("ds")}
      ${whereSql}
      GROUP BY
        s.id,
        s.week_id,
        s.date,
        s.red_class,
        s.duty_class,
        s.status,
        s.created_at,
        s.signed_at,
        ds.photo_path,
        ds.signature_svg,
        ds.signature_width,
        ds.signature_height,
        ds.confirmation_method
      ORDER BY s.date DESC, s.id DESC
    `,
    params,
    cb
  )

}


/*
GET CURRENT DUTY SESSION
*/
router.get(
  "/current",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {

    const today = time.today()
    const redClass = req.session.user?.class_name

    getWeekForDate(today, (err, week) => {

      if (err) return res.status(500).json({ error: err.message })
      if (!week) return res.json({})

      isWeekClosed(week.id, (err, closed) => {
        if (err) return res.status(500).json({ error: err.message })
        // Auto-create today's sessions for all assignments (non-Sunday) when the new day starts.
        if (!closed && !isSunday(today)) {
          ensureDailySessionsForDate({ weekId: week.id, date: today }, () => { })
        }
      })

      db.get(`
      SELECT
        s.*,
        COALESCE(b.points, 0) as bonus_points,
        b.min_score as bonus_min_score,
        b.source as bonus_source,
        ds.photo_path as signature_photo_path,
        ds.signature_svg,
        ds.signature_width,
        ds.signature_height,
        COALESCE(ds.confirmation_method, CASE WHEN ds.photo_path IS NOT NULL THEN 'legacy_photo' WHEN EXISTS (SELECT 1 FROM duty_revision_logs log WHERE log.session_id = s.id AND log.action = 'sign:admin') THEN 'admin_override' ELSE 'legacy_unknown' END) as confirmation_method,
        ds.signed_at as signature_signed_at
      FROM duty_sessions s
      LEFT JOIN daily_bonus b
        ON b.week_id = s.week_id
       AND b.date = s.date
       AND b.class_name = s.duty_class
      ${latestSignatureJoin("ds")}
      WHERE s.date=?
        AND s.red_class=?
        AND s.week_id=?
      ORDER BY s.id DESC
      LIMIT 1
    `,
        [today, redClass, week.id],
        (err, session) => {

          if (err) return res.status(500).json({ error: err.message })

          if (!session) {
            return res.json({})
          }

          db.all(`
        SELECT v.id,v.rule_id,v.quantity,v.note,
               ${exemptedViolationQuantitySql("v")} AS exempted_quantity,
               ${effectiveViolationQuantitySql("v")} AS effective_quantity,
               r.name,COALESCE(v.score_delta_snapshot, r.score_delta) AS score_delta
        FROM duty_violations v
        LEFT JOIN rules r
        ON r.id=v.rule_id
        WHERE v.session_id=?
        ORDER BY v.id DESC
      `,
            [session.id],
            (err, violations) => {

              res.json({
                session,
                violations
              })

            })

        })

    })

  })


/*
CREATE DUTY SESSION
*/
router.post(
  "/create",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {

    const today = time.today()
    const redClass = req.session.user?.class_name
    if (!redClass) return res.status(400).json({ error: "Missing class" })

    getWeekForDate(today, (err, week) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!week) return res.status(400).json({ error: "No active week" })

      isWeekClosed(week.id, (err, closed) => {
        if (err) return res.status(500).json({ error: err.message })
        if (closed) return res.status(403).json({ error: "Week closed" })

        // Enforce schedule assignment for this week.
        db.get(
          `
          SELECT duty_class
          FROM schedule_assignments_for_date(?, ?)
          WHERE red_class=?
          LIMIT 1
        `,
          [week.id, today, redClass],
          (err, row) => {
            if (err) return res.status(500).json({ error: err.message })
            const dutyClass = row?.duty_class
            if (!dutyClass) {
              return res.status(400).json({ error: "No assignment" })
            }

            // Idempotent create: a class can only have one duty session per day.
            db.get(
              `
      SELECT id
      FROM duty_sessions
      WHERE date=?
        AND red_class=?
        AND week_id=?
      ORDER BY id DESC
      LIMIT 1
    `,
              [today, redClass, week.id],
              (err, existing) => {

                if (err) {
                  return res.status(500).json({ error: err.message })
                }

                if (existing?.id) {
                  return res.json({
                    success: true,
                    existing: true,
                    session_id: existing.id
                  })
                }

                db.run(`
        INSERT INTO duty_sessions
        (week_id,date,red_class,duty_class,status,created_at)
        VALUES(?,?,?,?,?,?)
      `,
                  [
                    week.id,
                    today,
                    redClass,
                    dutyClass,
                    "draft",
                    time.now()
                  ],
                  function (err) {

                    if (err) {
                      return res.status(500).json({ error: err.message })
                    }

                    res.json({
                      success: true,
                      existing: false,
                      session_id: this.lastID
                    })

                  })

              }
            )
          }
        )
      })
    })
  })

/*
CO_DO: sessions of my duty_class in current week
*/
router.get(
  "/my/week",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {

    const today = time.today()
    const redClass = req.session.user?.class_name
    if (!redClass) return res.status(400).json({ error: "Missing class" })

    getWeekForDate(today, (err, week) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!week) return res.status(400).json({ error: "No active week" })

      isWeekClosed(week.id, (err, closed) => {
        if (!err && !closed && !isSunday(today)) {
          ensureDailySessionsForDate({ weekId: week.id, date: today }, () => { })
        }
      })

      db.get(
        `
          SELECT duty_class
          FROM schedule_assignments_for_date(?, ?)
          WHERE red_class=?
          LIMIT 1
        `,
        [week.id, today, redClass],
        (err2, row) => {
          if (err2) return res.status(500).json({ error: err2.message })
          const dutyClass = row?.duty_class || null
          aggregateSessions(
            "WHERE s.week_id=? AND (s.red_class=? OR s.duty_class=?)",
            [week.id, redClass, dutyClass],
            (err3, rows) => {
              if (err3) return res.status(500).json({ error: err3.message })
              res.json({ week, duty_class: dutyClass, sessions: rows })
            },
          )
        },
      )
    })

  }
)

/*
CO_DO: list all weeks (for selection)
*/
router.get(
  "/co_do/weeks",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {
    db.all(
      `
        SELECT w.id, w.week_number, w.start_date, w.end_date, w.start_datetime, w.end_datetime, w.status, c.closed_at
        FROM schedule_weeks w
        LEFT JOIN week_closings c
          ON c.week_id = w.id
        ORDER BY w.week_number DESC
      `,
      [],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message })
        res.json({ weeks: rows || [] })
      },
    )
  },
)

/*
CO_DO: sessions of my duty_class in a specific week
*/
router.get(
  "/co_do/week/:weekId",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {
    const weekId = Number(req.params.weekId)
    const redClass = req.session.user?.class_name
    if (!weekId) return res.status(400).json({ error: "Invalid week" })
    if (!redClass) return res.status(400).json({ error: "Missing class" })

    db.get(
      `SELECT * FROM schedule_weeks WHERE id=? LIMIT 1`,
      [weekId],
      (err, week) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!week) return res.status(404).json({ error: "Week not found" })

        const today = time.today()
        const isCurrentWeek = isWeekCurrent(week)

        isWeekClosed(week.id, (err, closed) => {
          if (!err && !closed && isCurrentWeek && !isSunday(today)) {
            ensureDailySessionsForDate({ weekId: week.id, date: today }, () => { })
          }

          db.get(
            `
              SELECT duty_class
              FROM schedule_assignments_for_date(?, ?)
              WHERE red_class=?
              LIMIT 1
            `,
            [week.id, today < week.start_date ? week.start_date : today > week.end_date ? week.end_date : today, redClass],
            (err2, row) => {
              if (err2) return res.status(500).json({ error: err2.message })
              const dutyClass = row?.duty_class || null
              aggregateSessions(
                "WHERE s.week_id=? AND (s.red_class=? OR s.duty_class=?)",
                [week.id, redClass, dutyClass],
                (err3, rows) => {
                  if (err3) return res.status(500).json({ error: err3.message })
                  res.json({ week, duty_class: dutyClass, sessions: rows || [] })
                },
              )
            },
          )
        })
      },
    )
  },
)

/*
CO_DO: session detail for my duty_class (any day in my week history)
*/
router.get(
  "/my/session/:id",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {

    const id = req.params.id
    const redClass = req.session.user?.class_name

    db.get(
      `
        SELECT
          s.*,
          COALESCE(b.points, 0) as bonus_points,
          b.min_score as bonus_min_score,
          b.source as bonus_source,
          b.periods_json as bonus_periods_json,
          ds.photo_path as signature_photo_path,
          ds.signature_svg,
          ds.signature_width,
          ds.signature_height,
          COALESCE(ds.confirmation_method, CASE WHEN ds.photo_path IS NOT NULL THEN 'legacy_photo' WHEN EXISTS (SELECT 1 FROM duty_revision_logs log WHERE log.session_id = s.id AND log.action = 'sign:admin') THEN 'admin_override' ELSE 'legacy_unknown' END) as confirmation_method,
          ds.signed_at as signature_signed_at
        FROM duty_sessions s
        LEFT JOIN daily_bonus b
          ON b.week_id = s.week_id
         AND b.date = s.date
         AND b.class_name = s.duty_class
        ${latestSignatureJoin("ds")}
        WHERE s.id=? AND (s.red_class=? OR EXISTS (
          SELECT 1 FROM schedule_weeks sw
          CROSS JOIN LATERAL schedule_assignments_for_date(sw.id, LEAST(GREATEST(?, sw.start_date), sw.end_date)) a
          WHERE sw.id=s.week_id AND a.red_class=? AND a.duty_class=s.duty_class
        ))
        LIMIT 1
      `,
      [id, redClass, time.today(), redClass],
      (err, session) => {

        if (err) return res.status(500).json({ error: err.message })
        if (!session) return res.status(404).json({ error: "Session not found" })

        db.get(
          `SELECT id,week_number,start_date,end_date,start_datetime,end_datetime,status FROM schedule_weeks WHERE id=? LIMIT 1`,
          [session.week_id],
          (err, week) => {
            if (err) return res.status(500).json({ error: err.message })

            db.all(
              `
                SELECT v.id,v.rule_id,v.quantity,v.note,
                       ${exemptedViolationQuantitySql("v")} AS exempted_quantity,
                       ${effectiveViolationQuantitySql("v")} AS effective_quantity,
                       r.category,r.name,COALESCE(v.score_delta_snapshot, r.score_delta) AS score_delta
                FROM duty_violations v
                LEFT JOIN rules r
                  ON r.id=v.rule_id
                WHERE v.session_id=?
                ORDER BY v.id DESC
              `,
              [id],
              (err, violations) => {
                if (err) return res.status(500).json({ error: err.message })
                db.all(`SELECT id, action, created_at, actor_id, actor_role, metadata FROM duty_revision_logs WHERE session_id=? ORDER BY id DESC`, [id], (logErr, revisions) => {
                  if (logErr) return res.status(500).json({ error: logErr.message })
                  res.json({ session, week: week || null, violations, revisions: revisions || [] })
                })
              }
            )
          },
        )

      }
    )

  }
)

/*
CO_DO: duty-session evidence images
*/
router.get(
  "/session/:id/evidences",
  requireLogin,
  requireRole(["co_do", "admin"]),
  async (req, res) => {
    try {
      const sessionId = Number(req.params.id)
      const user = req.session.user
      const sessionResult = user?.role === "admin"
        ? await pool.query(`SELECT id FROM duty_sessions WHERE id = $1 LIMIT 1`, [sessionId])
        : await pool.query(
          `SELECT s.id FROM duty_sessions s JOIN schedule_weeks w ON w.id=s.week_id
           WHERE s.id=$1 AND (s.red_class=$2 OR EXISTS (
             SELECT 1 FROM schedule_assignments_for_date(s.week_id, LEAST(GREATEST($3, w.start_date), w.end_date)) a
             WHERE a.red_class=$2 AND a.duty_class=s.duty_class)) LIMIT 1`,
          [sessionId, user?.class_name, time.today()],
        )
      if (!sessionResult.rows[0]) throw dutyEvidenceError(404, "Không tìm thấy Phiếu trực.")

      const evidenceResult = await pool.query(
        `
          SELECT id, file_name, mime_type, byte_size, sort_order, created_at
          FROM duty_evidence_images
          WHERE session_id = $1
          ORDER BY sort_order ASC, id ASC
        `,
        [sessionId],
      )
      res.json({
        images: evidenceResult.rows.map((image) => ({
          ...image,
          url: `/api/duty/evidence/${image.id}/file`,
        })),
      })
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || "Không thể tải ảnh minh chứng." })
    }
  },
)

router.post(
  "/session/:id/evidences",
  requireLogin,
  requireRole(["co_do"]),
  uploadDutyEvidenceImages,
  async (req, res) => {
    const uploadedFiles = Array.isArray(req.files) ? req.files : []
    let client = null

    try {
      const sessionId = Number(req.params.id)
      const redClass = req.session.user?.class_name
      const owner = await pool.query(`SELECT id FROM duty_sessions WHERE id = $1 AND red_class = $2 LIMIT 1`, [sessionId, redClass])
      if (!owner.rows[0]) throw dutyEvidenceError(404, "Không tìm thấy Phiếu trực.")
      await ensureSignedSnapshotAsync(sessionId)
      client = await pool.connect()
      await client.query("BEGIN")

      const sessionResult = await client.query(
        `
          SELECT s.id, s.week_id
          FROM duty_sessions s
          WHERE s.id = $1 AND s.red_class = $2
          FOR UPDATE
        `,
        [sessionId, redClass],
      )
      const session = sessionResult.rows[0]
      if (!session) throw dutyEvidenceError(404, "Không tìm thấy Phiếu trực.")

      const closingResult = await client.query(
        `SELECT 1 FROM week_closings WHERE week_id = $1 AND closed_at IS NOT NULL LIMIT 1`,
        [session.week_id],
      )
      if (closingResult.rows[0]) throw dutyEvidenceError(403, "Tuần đã được khóa.")

      const countResult = await client.query(
        `SELECT COUNT(*)::int AS count FROM duty_evidence_images WHERE session_id = $1`,
        [sessionId],
      )
      const existingCount = Number(countResult.rows[0]?.count || 0)
      if (existingCount + uploadedFiles.length > DUTY_EVIDENCE_LIMIT) {
        throw dutyEvidenceError(400, `Mỗi Phiếu trực chỉ được lưu tối đa ${DUTY_EVIDENCE_LIMIT} ảnh minh chứng.`)
      }

      const now = time.now()
      const images = []
      for (const [index, file] of uploadedFiles.entries()) {
        const imageResult = await client.query(
          `
            INSERT INTO duty_evidence_images
            (session_id, file_path, file_name, mime_type, byte_size, sort_order, created_at)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING id, file_name, mime_type, byte_size, sort_order, created_at
          `,
          [
            sessionId,
            file.filename,
            sanitizeDutyEvidenceFileName(file.originalname),
            file.mimetype,
            file.size,
            existingCount + index,
            now,
          ],
        )
        const image = imageResult.rows[0]
        images.push({ ...image, url: `/api/duty/evidence/${image.id}/file` })
      }

      await client.query(
        `INSERT INTO duty_revision_logs (session_id, action, created_at, actor_id, actor_role, metadata) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [sessionId, "edit:add_evidence", now, req.session.user?.class_id || null, req.session.user?.role || null, JSON.stringify({ actor_name: req.session.user?.username || req.session.user?.class_name || null, count: uploadedFiles.length })],
      )
      await client.query("COMMIT")
      const statusResult = await syncSignedStatusAfterChangeAsync(sessionId, "edit:add_evidence")
      await pool.query(
        `
          UPDATE duty_revision_logs
          SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb
          WHERE id = (
            SELECT id FROM duty_revision_logs
            WHERE session_id = $2 AND action = 'edit:add_evidence' AND metadata ->> 'count' = $3
            ORDER BY id DESC LIMIT 1
          )
        `,
        [JSON.stringify({ status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus || null, new_status: statusResult?.nextStatus || null }), sessionId, String(uploadedFiles.length)],
      )
      const currentSession = await pool.query(
        `SELECT status, signed_at FROM duty_sessions WHERE id = $1 LIMIT 1`,
        [sessionId],
      )
      res.status(201).json({
        images,
        status: currentSession.rows[0]?.status || null,
        signed_at: currentSession.rows[0]?.signed_at || null,
        status_changed: Boolean(statusResult?.changed),
        previous_status: statusResult?.previousStatus || null,
        next_status: statusResult?.nextStatus || currentSession.rows[0]?.status || null,
      })
    } catch (error) {
      if (client) await client.query("ROLLBACK")
      if (uploadedFiles.length) removeDutyEvidenceFiles(uploadedFiles)
      res.status(error.status || 500).json({ error: error.message || "Không thể thêm ảnh minh chứng." })
    } finally {
      client?.release()
    }
  },
)

router.delete(
  "/evidence/:id",
  requireLogin,
  requireRole(["co_do"]),
  async (req, res) => {
    let client = null
    try {
      const imageId = Number(req.params.id)
      const redClass = req.session.user?.class_name
      const ownerImage = await pool.query(`SELECT image.session_id FROM duty_evidence_images image JOIN duty_sessions session ON session.id = image.session_id WHERE image.id = $1 AND session.red_class = $2 LIMIT 1`, [imageId, redClass])
      if (ownerImage.rows[0]) await ensureSignedSnapshotAsync(ownerImage.rows[0].session_id)
      client = await pool.connect()
      await client.query("BEGIN")

      const imageResult = await client.query(
        `
          SELECT image.id, image.file_path, image.session_id, session.week_id
          FROM duty_evidence_images image
          JOIN duty_sessions session ON session.id = image.session_id
          WHERE image.id = $1 AND session.red_class = $2
          FOR UPDATE
        `,
        [imageId, redClass],
      )
      const image = imageResult.rows[0]
      if (!image) throw dutyEvidenceError(404, "Không tìm thấy ảnh minh chứng.")

      const closingResult = await client.query(
        `SELECT 1 FROM week_closings WHERE week_id = $1 AND closed_at IS NOT NULL LIMIT 1`,
        [image.week_id],
      )
      if (closingResult.rows[0]) throw dutyEvidenceError(403, "Tuần đã được khóa.")

      await client.query(`DELETE FROM duty_evidence_images WHERE id = $1`, [imageId])
      await client.query(
        `INSERT INTO duty_revision_logs (session_id, action, created_at, actor_id, actor_role, metadata) VALUES ($1, $2, $3, $4, $5, $6::jsonb)`,
        [image.session_id, "edit:remove_evidence", time.now(), req.session.user?.class_id || null, req.session.user?.role || null, JSON.stringify({ actor_name: req.session.user?.username || req.session.user?.class_name || null, image_id: imageId })],
      )
      await client.query("COMMIT")
      const statusResult = await syncSignedStatusAfterChangeAsync(image.session_id, "edit:remove_evidence")
      await pool.query(
        `
          UPDATE duty_revision_logs
          SET metadata = COALESCE(metadata, '{}'::jsonb) || $1::jsonb
          WHERE id = (
            SELECT id FROM duty_revision_logs
            WHERE session_id = $2 AND action = 'edit:remove_evidence' AND metadata ->> 'image_id' = $3
            ORDER BY id DESC LIMIT 1
          )
        `,
        [JSON.stringify({ status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus || null, new_status: statusResult?.nextStatus || null }), image.session_id, String(imageId)],
      )
      removeDutyEvidenceFiles([{ filePath: image.file_path }])
      const currentSession = await pool.query(`SELECT status, signed_at FROM duty_sessions WHERE id = $1 LIMIT 1`, [image.session_id])
      res.json({ success: true, status: currentSession.rows[0]?.status || null, signed_at: currentSession.rows[0]?.signed_at || null, status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus || null, next_status: statusResult?.nextStatus || currentSession.rows[0]?.status || null })
    } catch (error) {
      if (client) await client.query("ROLLBACK")
      res.status(error.status || 500).json({ error: error.message || "Không thể xóa ảnh minh chứng." })
    } finally {
      client?.release()
    }
  },
)

router.get("/evidence/:id/file", requireLogin, async (req, res) => {
  try {
    const imageId = Number(req.params.id)
    const user = req.session.user
    const imageResult = await pool.query(
      `
        SELECT image.file_path, image.file_name, image.mime_type, session.red_class,
          EXISTS (SELECT 1 FROM schedule_weeks w
            CROSS JOIN LATERAL schedule_assignments_for_date(w.id, LEAST(GREATEST($2, w.start_date), w.end_date)) a
            WHERE w.id=session.week_id AND a.red_class=$3 AND a.duty_class=session.duty_class) AS assigned
        FROM duty_evidence_images image
        JOIN duty_sessions session ON session.id = image.session_id
        WHERE image.id = $1
        LIMIT 1
      `,
      [imageId, time.today(), user?.class_name || ""],
    )
    const image = imageResult.rows[0]
    if (!image) throw dutyEvidenceError(404, "Không tìm thấy ảnh minh chứng.")
    if (user?.role !== "admin" && !(user?.role === "co_do" && (image.red_class === user?.class_name || image.assigned))) {
      throw dutyEvidenceError(403, "Bạn không có quyền xem ảnh minh chứng này.")
    }

    const diskPath = path.join(DUTY_EVIDENCE_DIRECTORY, path.basename(image.file_path))
    if (!fs.existsSync(diskPath)) throw dutyEvidenceError(404, "Tệp ảnh minh chứng không còn tồn tại.")
    res.type(image.mime_type)
    res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(image.file_name)}`)
    res.sendFile(diskPath)
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message || "Không thể mở ảnh minh chứng." })
  }
})


/*
ADD VIOLATION
*/
router.post(
  "/violation",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {

    const { session_id, rule_id, quantity, note } = req.body

    const redClass = req.session.user?.class_name

    if (!session_id || !rule_id) {
      return res.status(400).json({ error: "Missing fields" })
    }

    db.get(
      `
      SELECT id, week_id
      FROM duty_sessions
      WHERE id=?
        AND red_class=?
      LIMIT 1
    `,
      [session_id, redClass],
      (err, row) => {

        if (err) return res.status(500).json({ error: err.message })
        if (!row) return res.status(404).json({ error: "Session not found" })

        ensureCoDoViolationPermission(row.week_id, rule_id, null, (permissionErr) => {
          if (permissionErr) return res.status(permissionErr.status || 500).json({ error: permissionErr.message })
          const q = Number(quantity || 1)
          const n = String(note || "").trim()

          if (!n) {
            return res.status(400).json({ error: "Ghi tên học sinh vi phạm hoặc ghi 'Không'" })
          }

          ensureSignedSnapshot(session_id, (err) => {
            if (err) return res.status(500).json({ error: err.message })

            // Smart merge: same rule_id + same note => increase quantity instead of new row.
            db.get(
              `
              SELECT v.id, v.quantity, r.name AS rule_name, r.score_delta
              FROM rules r
              LEFT JOIN duty_violations v
                ON v.rule_id = r.id
               AND v.session_id = ?
               AND v.note = ?
               AND COALESCE(v.score_delta_snapshot, r.score_delta) = r.score_delta
              WHERE r.id = ? AND r.is_active = 1
              ORDER BY v.id DESC
              LIMIT 1
            `,
              [session_id, n, rule_id],
              (err, existing) => {

                if (err) return res.status(500).json({ error: err.message })

                const finalize = (payload) => {
                  syncSignedStatusAfterChange(session_id, "edit:add_violation", (statusErr, statusResult) => {
                    if (statusErr) return res.status(500).json({ error: statusErr.message })
                    recordRevision(session_id, "edit:add_violation", req, { rule_id, rule_name: existing?.rule_name, quantity: q, note: n, merged: Boolean(payload.merged), old_quantity: payload.old_quantity, new_quantity: payload.new_quantity, status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus, new_status: statusResult?.nextStatus }, (revisionErr) => {
                      if (revisionErr) return res.status(500).json({ error: revisionErr.message })
                      res.json(payload)
                    })
                  })
                }

                if (existing?.id) {
                  db.run(
                    `UPDATE duty_violations SET quantity=? WHERE id=?`,
                    [Number(existing.quantity || 0) + q, existing.id],
                    (err) => {
                      if (err) return res.status(500).json({ error: err.message })
                      finalize({ success: true, merged: true, id: existing.id, old_quantity: Number(existing.quantity || 0), new_quantity: Number(existing.quantity || 0) + q })
                    },
                  )
                  return
                }

                db.run(
                  `
                  INSERT INTO duty_violations
                  (session_id,rule_id,score_delta_snapshot,quantity,note)
                  VALUES(?,?,?,?,?)
                `,
                  [session_id, rule_id, existing.score_delta, q, n],
                  function (err) {
                    if (err) return res.status(500).json({ error: err.message })
                    finalize({ success: true, merged: false, id: this.lastID })
                  },
                )

              }
            )
          })
        })

      }
    )

  })


/*
DELETE VIOLATION
*/
router.delete(
  "/violation/:id",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {

    const id = req.params.id
    const redClass = req.session.user?.class_name

    db.get(
      `
      SELECT v.id, v.session_id, v.rule_id, v.quantity, v.note, r.name AS rule_name, s.week_id
      FROM duty_violations v
      JOIN duty_sessions s
        ON s.id = v.session_id
      LEFT JOIN rules r ON r.id = v.rule_id
      WHERE v.id=?
        AND s.red_class=?
      LIMIT 1
    `,
      [id, redClass],
      (err, row) => {

        if (err) return res.status(500).json({ error: err.message })
        if (!row) return res.status(404).json({ error: "Violation not found" })

        ensureCoDoViolationPermission(row.week_id, row.rule_id, null, (permissionErr) => {
          if (permissionErr) return res.status(permissionErr.status || 500).json({ error: permissionErr.message })
          ensureSignedSnapshot(row.session_id, (err) => {
            if (err) return res.status(500).json({ error: err.message })

            db.run(
              "DELETE FROM duty_violations WHERE id=?",
              [id],
              (err) => {
                if (err) return res.status(500).json({ error: err.message })

                syncSignedStatusAfterChange(row.session_id, "edit:remove_violation", (statusErr, statusResult) => {
                  if (statusErr) return res.status(500).json({ error: statusErr.message })
                  recordRevision(row.session_id, "edit:remove_violation", req, { violation_id: row.id, rule_id: row.rule_id, rule_name: row.rule_name, quantity: row.quantity, note: row.note, status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus, new_status: statusResult?.nextStatus }, (revisionErr) => {
                    if (revisionErr) return res.status(500).json({ error: revisionErr.message })
                    res.json({ success: true })
                  })
                })
              },
            )
          })
        })

      }
    )

  })

/*
ADMIN: add violation (no status change)
*/
router.post(
  "/admin/violation",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const { session_id, rule_id, quantity, note } = req.body
    if (!session_id || !rule_id) {
      return res.status(400).json({ error: "Missing fields" })
    }

    const q = Number(quantity || 1)
    const n = String(note || "").trim()

    db.get(
      `SELECT id, week_id FROM duty_sessions WHERE id=? LIMIT 1`,
      [session_id],
      (err, session) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!session) return res.status(404).json({ error: "Session not found" })

        ensureWeekUnlocked(session.week_id, (lockErr) => {
          if (lockErr) return res.status(lockErr.status || 500).json({ error: lockErr.message })
          ensureSignedSnapshot(session_id, (snapshotErr) => {
            if (snapshotErr) return res.status(500).json({ error: snapshotErr.message })
          db.run(
            `
            INSERT INTO duty_violations
            (session_id, rule_id, score_delta_snapshot, quantity, note)
            SELECT ?, id, score_delta, ?, ?
            FROM rules
            WHERE id=? AND is_active=1
          `,
            [session_id, q, n, rule_id],
            function (err) {
              if (err) return res.status(500).json({ error: err.message })
              if (!this.changes) return res.status(400).json({ error: "Lỗi vi phạm không còn được sử dụng." })
              const violationId = this.lastID
              db.get(`SELECT name FROM rules WHERE id=? LIMIT 1`, [rule_id], (ruleErr, rule) => {
                if (ruleErr) return res.status(500).json({ error: ruleErr.message })
                syncSignedStatusAfterChange(session_id, "edit:add_violation", (statusErr, statusResult) => {
                  if (statusErr) return res.status(500).json({ error: statusErr.message })
                  db.run(
                    `INSERT INTO duty_revision_logs (session_id, action, created_at, actor_role, metadata) VALUES(?,?,?, ?, ?::jsonb)`,
                    [session_id, "edit:add_violation", time.now(), req.session.user?.role || "admin", JSON.stringify({ actor_name: req.session.user?.username || null, violation_id: violationId, rule_id, rule_name: rule?.name, quantity: q, note: n, status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus, new_status: statusResult?.nextStatus })],
                    (revisionErr) => {
                      if (revisionErr) return res.status(500).json({ error: revisionErr.message })
                      res.json({ success: true, id: violationId })
                    },
                  )
                })
              })
            },
          )
          })
        })
      },
    )
  },
)

router.put(
  "/violation/:id",
  requireLogin,
  requireRole(["co_do"]),
  (req, res) => {
    const id = Number(req.params.id)
    const ruleId = Number(req.body?.rule_id || 0)
    const quantity = Number(req.body?.quantity || 0)
    const note = String(req.body?.note || "").trim()
    if (!id || !ruleId || !Number.isInteger(quantity) || quantity < 1 || !note) {
      return res.status(400).json({ error: "Invalid violation" })
    }
    const redClass = req.session.user?.class_name
    db.get(
      `SELECT v.id, v.session_id, v.rule_id AS old_rule_id, old_rule.name AS old_rule_name, v.quantity AS old_quantity, v.note AS old_note, new_rule.name AS new_rule_name, new_rule.score_delta AS new_rule_score_delta, new_rule.is_active AS new_rule_active, s.week_id FROM duty_violations v JOIN duty_sessions s ON s.id=v.session_id LEFT JOIN rules old_rule ON old_rule.id=v.rule_id LEFT JOIN rules new_rule ON new_rule.id=? WHERE v.id=? AND s.red_class=? LIMIT 1`,
      [ruleId, id, redClass],
      (err, row) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!row) return res.status(404).json({ error: "Violation not found" })
        if (!row.new_rule_name || !row.new_rule_active) return res.status(400).json({ error: "Lỗi vi phạm không còn được sử dụng." })
        ensureCoDoViolationPermission(row.week_id, ruleId, row.old_rule_id, (permissionErr) => {
          if (permissionErr) return res.status(permissionErr.status || 500).json({ error: permissionErr.message })
          db.run(`UPDATE duty_violations SET rule_id=?, score_delta_snapshot=?, quantity=?, note=? WHERE id=?`, [ruleId, row.new_rule_score_delta, quantity, note, id], (updateErr) => {
            if (updateErr) return res.status(500).json({ error: updateErr.message })
            syncSignedStatusAfterChange(row.session_id, "edit:update_violation", (statusErr, statusResult) => {
              if (statusErr) return res.status(500).json({ error: statusErr.message })
              recordRevision(row.session_id, "edit:update_violation", req, { violation_id: id, old_rule_id: row.old_rule_id, old_rule_name: row.old_rule_name, new_rule_id: ruleId, new_rule_name: row.new_rule_name, old_quantity: row.old_quantity, new_quantity: quantity, old_note: row.old_note, new_note: note, status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus, new_status: statusResult?.nextStatus }, (revisionErr) => {
                if (revisionErr) return res.status(500).json({ error: revisionErr.message })
                res.json({ success: true, id })
              })
            })
          })
        })
      },
    )
  },
)

/*
ADMIN: update violation (no status change)
*/
router.put(
  "/admin/violation/:id",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const id = req.params.id
    const { rule_id, quantity, note } = req.body
    const q = Number(quantity || 1)
    const n = String(note || "").trim()

    db.get(
      `
        SELECT v.id, v.session_id, v.rule_id AS old_rule_id, old_rule.name AS old_rule_name, v.quantity AS old_quantity, v.note AS old_note, new_rule.name AS new_rule_name, new_rule.score_delta AS new_rule_score_delta, new_rule.is_active AS new_rule_active, s.week_id
        FROM duty_violations v
        JOIN duty_sessions s
          ON s.id = v.session_id
        LEFT JOIN rules old_rule ON old_rule.id = v.rule_id
        LEFT JOIN rules new_rule ON new_rule.id = ?
        WHERE v.id=?
        LIMIT 1
      `,
      [rule_id, id],
      (err, row) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!row) return res.status(404).json({ error: "Violation not found" })
        if (!row.new_rule_name || !row.new_rule_active) return res.status(400).json({ error: "Lỗi vi phạm không còn được sử dụng." })

        ensureWeekUnlocked(row.week_id, (lockErr) => {
          if (lockErr) return res.status(lockErr.status || 500).json({ error: lockErr.message })
          ensureSignedSnapshot(row.session_id, (snapshotErr) => {
            if (snapshotErr) return res.status(500).json({ error: snapshotErr.message })
          db.run(
            `
            UPDATE duty_violations
            SET rule_id=?, score_delta_snapshot=?, quantity=?, note=?
            WHERE id=?
          `,
            [rule_id, row.new_rule_score_delta, q, n, id],
            (err) => {
              if (err) return res.status(500).json({ error: err.message })
              syncSignedStatusAfterChange(row.session_id, "edit:update_violation", (statusErr, statusResult) => {
                if (statusErr) return res.status(500).json({ error: statusErr.message })
                db.run(
                  `INSERT INTO duty_revision_logs (session_id, action, created_at, actor_role, metadata) VALUES(?,?,?, ?, ?::jsonb)`,
                  [row.session_id, "edit:update_violation", time.now(), req.session.user?.role || "admin", JSON.stringify({ actor_name: req.session.user?.username || null, violation_id: id, old_rule_id: row.old_rule_id, old_rule_name: row.old_rule_name, new_rule_id: rule_id, new_rule_name: row.new_rule_name, old_quantity: row.old_quantity, new_quantity: q, old_note: row.old_note, new_note: n, status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus, new_status: statusResult?.nextStatus })],
                  (revisionErr) => {
                    if (revisionErr) return res.status(500).json({ error: revisionErr.message })
                    res.json({ success: true })
                  },
                )
              })
            },
          )
          })
        })
      },
    )
  },
)

/*
ADMIN: delete violation (no status change)
*/
router.delete(
  "/admin/violation/:id",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const id = req.params.id
    db.get(
      `
        SELECT v.id, v.session_id, v.rule_id, v.quantity, v.note, r.name AS rule_name, s.week_id
        FROM duty_violations v
        JOIN duty_sessions s
          ON s.id = v.session_id
        LEFT JOIN rules r ON r.id = v.rule_id
        WHERE v.id=?
        LIMIT 1
      `,
      [id],
      (err, row) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!row) return res.status(404).json({ error: "Violation not found" })

        ensureWeekUnlocked(row.week_id, (lockErr) => {
          if (lockErr) return res.status(lockErr.status || 500).json({ error: lockErr.message })
          ensureSignedSnapshot(row.session_id, (snapshotErr) => {
            if (snapshotErr) return res.status(500).json({ error: snapshotErr.message })
          db.run(
            `DELETE FROM duty_violations WHERE id=?`,
            [id],
            (err) => {
              if (err) return res.status(500).json({ error: err.message })
              syncSignedStatusAfterChange(row.session_id, "edit:remove_violation", (statusErr, statusResult) => {
                if (statusErr) return res.status(500).json({ error: statusErr.message })
                db.run(
                  `INSERT INTO duty_revision_logs (session_id, action, created_at, actor_role, metadata) VALUES(?,?,?, ?, ?::jsonb)`,
                  [row.session_id, "edit:remove_violation", time.now(), req.session.user?.role || "admin", JSON.stringify({ actor_name: req.session.user?.username || null, violation_id: id, rule_id: row.rule_id, rule_name: row.rule_name, quantity: row.quantity, note: row.note, status_changed: Boolean(statusResult?.changed), previous_status: statusResult?.previousStatus, new_status: statusResult?.nextStatus })],
                  (revisionErr) => {
                    if (revisionErr) return res.status(500).json({ error: revisionErr.message })
                    res.json({ success: true })
                  },
                )
              })
            },
          )
          })
        })
      },
    )
  },
)


/*
SIGN DUTY
*/
router.post(
  "/sign",
  requireLogin,
  requireRole(["co_do"]),
  uploadDutySignaturePhoto,
  (req, res) => {
    const { session_id, pin } = req.body

    // The confirmation photo is optional; the PIN is the authorization factor.
    if (!session_id || !pin) {
      return res.status(400).json({ error: "Missing fields" })
    }

    const redClass = req.session.user?.class_name
    const provided = String(pin || "").trim()

    if (!/^\d{6}$/.test(provided)) {
      return res.status(400).json({ error: "Invalid pin" })
    }

    db.get(
      `
        SELECT s.*,
          COALESCE((
            SELECT ${effectiveViolationScoreSql("v", "r")}
            FROM duty_violations v
            LEFT JOIN rules r ON r.id = v.rule_id
            WHERE v.session_id = s.id
          ), 0) AS violation_score,
          COALESCE((
            SELECT points FROM daily_bonus
            WHERE week_id = s.week_id AND date = s.date AND class_name = s.duty_class
            LIMIT 1
          ), 0) AS bonus_points
        FROM duty_sessions s
        WHERE s.id=?
          AND red_class=?
        LIMIT 1
      `,
      [session_id, redClass],
      (err, session) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!session) return res.status(404).json({ error: "Session not found" })

        const dutyClass = session.duty_class
        const weekId = session.week_id

        isWeekClosed(weekId, (closedErr, closed) => {
          if (closedErr) return res.status(500).json({ error: closedErr.message })
          if (closed) return res.status(403).json({ error: "Week closed" })

          let signature
          try {
            signature = parseSignatureInput(req)
          } catch (error) {
            return res.status(error.status || 400).json({ error: error.message })
          }

          const proceedWithSignature = () => {
                const photoPath = req.file ? `/assets/duty-signatures/${req.file.filename}` : null
                const method = signatureMethod({ signature, photo: req.file })

                db.run(
                  `
                    INSERT INTO duty_signatures
                    (session_id,photo_path,signature_svg,signature_width,signature_height,confirmation_method,signed_at)
                    VALUES(?,?,?,?,?,?,?)
                  `,
                  [session_id, photoPath, signature?.svg || null, signature?.width || null, signature?.height || null, method, time.now()],
                  function onSignatureInserted(signatureErr) {
                    if (signatureErr) {
                      return res.status(500).json({ error: signatureErr.message })
                    }
                    const signatureId = this.lastID || null

                    computeViolationHash(session_id, (hashErr, hash) => {
                      if (hashErr) return res.status(500).json({ error: hashErr.message })

                      db.run(
                        `
                          UPDATE duty_sessions
                          SET status='signed',
                              signed_at=?,
                              signed_snapshot_hash=?
                          WHERE id=?
                        `,
                        [time.now(), hash, session_id],
                        (updateErr) => {
                          if (updateErr) {
                            return res.status(500).json({ error: updateErr.message })
                          }

                          db.run(
                            `
                              INSERT INTO duty_revision_logs
                              (session_id,action,created_at,actor_id,actor_role,metadata)
                              VALUES(?,?,?,?,?,?::jsonb)
                            `,
                            [session_id, "sign", time.now(), req.session.user?.class_id || null, req.session.user?.role || null, JSON.stringify({ actor_name: req.session.user?.class_name || null, confirmation_method: method, signature_format: signature ? "svg" : (req.file ? "legacy_photo" : null), signature_id: signatureId, violation_score: Number(session.violation_score || 0), bonus_points: Number(session.bonus_points || 0), total_points: Number(session.violation_score || 0) + Number(session.bonus_points || 0) })],
                            () => {
                              res.json({ success: true, signature_id: signatureId, photo_path: photoPath, signature_svg: signature?.svg || null, signature_width: signature?.width || null, signature_height: signature?.height || null, confirmation_method: method, signed_at: time.now() })
                            },
                          )
                        },
                      )
                    })
                  },
                )
          }

          verifyClassPin(dutyClass, provided)
            .then(proceedWithSignature)
            .catch((pinError) => {
              res.status(pinError.status || 500).json({ error: pinError.message || "Invalid pin" })
            })
        })
      },
    )
  },
)

router.get(
  "/admin/week/:id/violation-statistics",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const weekId = Number(req.params.id)
    if (!Number.isInteger(weekId) || weekId <= 0) return res.status(400).json({ error: "Invalid week" })
    try {
      res.json(await loadViolationStatistics(weekId))
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message || "Không thể tải thống kê vi phạm" })
    }
  },
)

router.get(
  "/admin/week/:id/violation-statistics/export",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const weekId = Number(req.params.id)
    if (!Number.isInteger(weekId) || weekId <= 0) return res.status(400).json({ error: "Invalid week" })
    try {
      await exportViolationStatisticsWorkbook(res, await loadViolationStatistics(weekId))
    } catch (error) {
      if (!res.headersSent) res.status(error.status || 500).json({ error: error.message || "Không thể xuất thống kê vi phạm" })
    }
  },
)

router.get(
  "/admin/week/:id",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const weekId = Number(req.params.id)
    if (!weekId) return res.status(400).json({ error: "Invalid week" })

    db.get(`SELECT * FROM schedule_weeks WHERE id=? LIMIT 1`, [weekId], (err, week) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!week) return res.status(404).json({ error: "Week not found" })

      aggregateSessions("WHERE s.week_id=?", [weekId], (sessionErr, sessions) => {
        if (sessionErr) return res.status(500).json({ error: sessionErr.message })
        withBaseScore((baseErr, baseScore) => {
          if (baseErr) return res.status(500).json({ error: baseErr.message })
          res.json({ week, sessions: sessions || [], base_points: baseScore })
        })
      })
    })
  },
)

router.get(
  "/admin/session/:id",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const sessionId = Number(req.params.id)
    if (!sessionId) return res.status(400).json({ error: "Invalid session" })

    db.get(
      `
        SELECT
          s.*,
          w.week_number,
          w.start_date,
          w.end_date,
          COALESCE(b.points, 0) as bonus_points,
          b.min_score as bonus_min_score,
          b.source as bonus_source,
          b.periods_json as bonus_periods_json,
          ds.photo_path as signature_photo_path,
          ds.signature_svg,
          ds.signature_width,
          ds.signature_height,
          COALESCE(ds.confirmation_method, CASE WHEN ds.photo_path IS NOT NULL THEN 'legacy_photo' WHEN EXISTS (SELECT 1 FROM duty_revision_logs log WHERE log.session_id = s.id AND log.action = 'sign:admin') THEN 'admin_override' ELSE 'legacy_unknown' END) as confirmation_method,
          ds.signed_at as signature_signed_at
        FROM duty_sessions s
        JOIN schedule_weeks w
          ON w.id = s.week_id
        LEFT JOIN daily_bonus b
          ON b.week_id = s.week_id
         AND b.date = s.date
         AND b.class_name = s.duty_class
        ${latestSignatureJoin("ds")}
        WHERE s.id=?
        LIMIT 1
      `,
      [sessionId],
      (err, session) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!session) return res.status(404).json({ error: "Session not found" })

        db.all(
          `
            SELECT v.id, v.rule_id, v.quantity, v.note,
                   ${exemptedViolationQuantitySql("v")} AS exempted_quantity,
                   ${effectiveViolationQuantitySql("v")} AS effective_quantity,
                   r.category, r.name, COALESCE(v.score_delta_snapshot, r.score_delta) AS score_delta
            FROM duty_violations v
            LEFT JOIN rules r
              ON r.id = v.rule_id
            WHERE v.session_id=?
            ORDER BY v.id DESC
          `,
          [sessionId],
          (violationErr, violations) => {
            if (violationErr) return res.status(500).json({ error: violationErr.message })

            db.all(
              `
                SELECT id, action, created_at, actor_id, actor_role, metadata
                FROM duty_revision_logs
                WHERE session_id=?
                ORDER BY id DESC
              `,
              [sessionId],
              (revisionErr, revisions) => {
                if (revisionErr) return res.status(500).json({ error: revisionErr.message })

                db.all(
                  `
                    SELECT id, photo_path, signature_svg, signature_width, signature_height,
                           COALESCE(confirmation_method, CASE WHEN photo_path IS NOT NULL THEN 'legacy_photo' WHEN EXISTS (SELECT 1 FROM duty_revision_logs log WHERE log.session_id = duty_signatures.session_id AND log.action = 'sign:admin') THEN 'admin_override' ELSE 'legacy_unknown' END) as confirmation_method,
                           signed_at
                    FROM duty_signatures
                    WHERE session_id=?
                    ORDER BY id DESC
                  `,
                  [sessionId],
                  (signatureErr, signatures) => {
                    if (signatureErr) return res.status(500).json({ error: signatureErr.message })
                    res.json({
                      session,
                      week: {
                        id: session.week_id,
                        week_number: session.week_number,
                        start_date: session.start_date,
                        end_date: session.end_date,
                      },
                      violations: violations || [],
                      revisions: revisions || [],
                      signatures: signatures || [],
                    })
                  },
                )
              },
            )
          },
        )
      },
    )
  },
)

router.get(
  "/admin/week/:id/stats",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const weekId = Number(req.params.id)
    if (!weekId) return res.status(400).json({ error: "Invalid week" })

    weekSessionCounts(weekId, (err, stats) => {
      if (err) return res.status(500).json({ error: err.message })
      res.json(stats)
    })
  },
)

router.get(
  "/admin/week/:id/summary",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const weekId = Number(req.params.id)
    if (!weekId) return res.status(400).json({ error: "Invalid week" })

    db.get(`SELECT * FROM schedule_weeks WHERE id=? LIMIT 1`, [weekId], (err, week) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!week) return res.status(404).json({ error: "Week not found" })

      isWeekClosed(weekId, (closedErr, closed, closedAt) => {
        if (closedErr) return res.status(500).json({ error: closedErr.message })
        if (closed) {
          return db.all(
            `
              SELECT class_name, score, updated_at
              FROM weekly_scores
              WHERE week_id=?
              ORDER BY score DESC, class_name ASC
            `,
            [weekId],
            (scoreErr, scores) => {
              if (scoreErr) return res.status(500).json({ error: scoreErr.message })
          syncWeekStatus(weekId, (stateErr, state) => {
            if (stateErr) return res.status(500).json({ error: stateErr.message })
            res.json({ week: { ...week, status: state?.status || WEEK_STATUSES.SUMMARIZED }, status: state?.status || WEEK_STATUSES.SUMMARIZED, closed_at: closedAt || null, scores: scores || [] })
          })
            },
          )
        }

        computeWeekScores(weekId, (scoreErr, scores) => {
          if (scoreErr) return res.status(500).json({ error: scoreErr.message })
          syncWeekStatus(weekId, (stateErr, state) => {
            if (stateErr) return res.status(500).json({ error: stateErr.message })
            res.json({ week: { ...week, status: state?.status || WEEK_STATUSES.NOT_SUMMARIZED }, status: state?.status || WEEK_STATUSES.NOT_SUMMARIZED, closed_at: null, scores: scores || [] })
          })
        })
      })
    })
  },
)

router.post(
  "/admin/week/:id/close",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const weekId = Number(req.params.id)
    if (!weekId) return res.status(400).json({ error: "Invalid week" })

    isWeekClosed(weekId, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(409).json({ error: "Week already closed" })

      ensureGradebookUploadsForWeek(weekId, (gradebookErr) => {
        if (gradebookErr) {
          return res.status(gradebookErr.status || 500).json({ error: gradebookErr.message })
        }

        computeWeekScores(weekId, (scoreErr, scores) => {
          if (scoreErr) return res.status(500).json({ error: scoreErr.message })
          writeWeeklyScores(weekId, scores || [], (writeErr) => {
            if (writeErr) return res.status(500).json({ error: writeErr.message })
            const closedAt = time.now()
            db.run(
              `
                INSERT INTO week_closings (week_id, closed_at)
                VALUES(?,?)
                ON CONFLICT(week_id)
                DO UPDATE SET closed_at=excluded.closed_at
              `,
              [weekId, closedAt],
              (closeErr) => {
                if (closeErr) return res.status(500).json({ error: closeErr.message })
                db.run(`UPDATE schedule_weeks SET status=? WHERE id=?`, [WEEK_STATUSES.SUMMARIZED, weekId], (statusErr) => {
                  if (statusErr) return res.status(500).json({ error: statusErr.message })
                  res.json({ success: true, week_id: weekId, status: WEEK_STATUSES.SUMMARIZED, closed_at: closedAt })
                })
              },
            )
          })
        })
      })
    })
  },
)

router.post(
  "/admin/week/:id/reopen",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const weekId = Number(req.params.id)
    if (!weekId) return res.status(400).json({ error: "Invalid week" })

    db.run(
      `UPDATE week_closings SET closed_at=NULL WHERE week_id=?`,
      [weekId],
      function (err) {
        if (err) return res.status(500).json({ error: err.message })
        db.run(`UPDATE schedule_weeks SET status=? WHERE id=?`, [WEEK_STATUSES.LIMITED_EDIT, weekId], (statusErr) => {
          if (statusErr) return res.status(500).json({ error: statusErr.message })
          res.json({ success: true, status: WEEK_STATUSES.LIMITED_EDIT, reopened: this.changes })
        })
      },
    )
  },
)

router.get(
  "/admin/week/:id/class/:className/breakdown",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const weekId = Number(req.params.id)
    const className = String(req.params.className || "").trim().toUpperCase()
    if (!weekId || !className) return res.status(400).json({ error: "Invalid request" })

    weekBreakdowns(weekId, (err, rows) => {
      if (err) return res.status(500).json({ error: err.message })
      const rankedRows = annotateNotesAndRanks(
        (rows || []).sort((a, b) => Number(b.total_score || 0) - Number(a.total_score || 0)),
      )
      const row = rankedRows.find((item) => String(item.class_name || "").toUpperCase() === className)
      if (!row) return res.status(404).json({ error: "Class not found" })

      db.all(
        `
          SELECT
            s.id,
            s.date,
            s.status,
            COALESCE(b.points, 0) as bonus_points
          FROM duty_sessions s
          LEFT JOIN daily_bonus b
            ON b.week_id = s.week_id
           AND b.date = s.date
           AND b.class_name = s.duty_class
          WHERE s.week_id=?
            AND s.duty_class=?
          ORDER BY s.date ASC, s.id ASC
        `,
        [weekId, className],
        (dayErr, days) => {
          if (dayErr) return res.status(500).json({ error: dayErr.message })
          db.get(
            `
              SELECT
                (SELECT MIN(min_score) FROM daily_bonus WHERE week_id=? AND class_name=?) AS gradebook_min_score,
                (SELECT COUNT(*) FROM daily_bonus WHERE week_id=? AND class_name=?) AS gradebook_day_count,
                (SELECT points FROM weekly_bonus WHERE week_id=? AND class_name=? LIMIT 1) AS weekly_bonus_points,
                (SELECT reason FROM weekly_bonus WHERE week_id=? AND class_name=? LIMIT 1) AS weekly_bonus_reason,
                (SELECT setting_value FROM system_settings WHERE setting_key='weekly_bonus_points' LIMIT 1) AS weekly_bonus_cap,
                (SELECT setting_value FROM system_settings WHERE setting_key='weekly_bonus_score_threshold' LIMIT 1) AS weekly_bonus_threshold
            `,
            [weekId, className, weekId, className, weekId, className, weekId, className],
            (bonusErr, bonusMeta) => {
              if (bonusErr) return res.status(500).json({ error: bonusErr.message })
              const breakdown = {
                ...row,
                gradebook_min_score:
                  bonusMeta?.gradebook_min_score == null ? null : Number(bonusMeta.gradebook_min_score),
                gradebook_day_count: Number(bonusMeta?.gradebook_day_count || 0),
                weekly_bonus_points:
                  bonusMeta?.weekly_bonus_points == null ? 0 : Number(bonusMeta.weekly_bonus_points),
                weekly_bonus_reason: bonusMeta?.weekly_bonus_reason || null,
                weekly_bonus_cap: Number(bonusMeta?.weekly_bonus_cap || 30),
                weekly_bonus_threshold: Number(bonusMeta?.weekly_bonus_threshold || 10),
              }
              const sessionIds = (days || []).map((day) => Number(day.id)).filter(Boolean)
              if (!sessionIds.length) {
                return res.json({ week_id: weekId, class_name: className, breakdown, days: [] })
              }

              const placeholders = sessionIds.map(() => "?").join(",")
              db.all(
                `
                  SELECT v.session_id, v.id, v.rule_id, v.quantity, v.note,
                         ${exemptedViolationQuantitySql("v")} AS exempted_quantity,
                         ${effectiveViolationQuantitySql("v")} AS effective_quantity,
                         r.category, r.name, COALESCE(v.score_delta_snapshot, r.score_delta) AS score_delta
                  FROM duty_violations v
                  LEFT JOIN rules r
                    ON r.id = v.rule_id
                  WHERE v.session_id IN (${placeholders})
                  ORDER BY v.id ASC
                `,
                sessionIds,
                (violationErr, violations) => {
                  if (violationErr) return res.status(500).json({ error: violationErr.message })
                  const bySession = new Map()
                  for (const violation of violations || []) {
                    const key = Number(violation.session_id)
                    if (!bySession.has(key)) bySession.set(key, [])
                    bySession.get(key).push(violation)
                  }
                  res.json({
                    week_id: weekId,
                    class_name: className,
                    breakdown,
                    days: (days || []).map((day) => ({
                      ...day,
                      violations: bySession.get(Number(day.id)) || [],
                    })),
                  })
                },
              )
            },
          )
        },
      )
    })
  },
)

router.get(
  "/admin/week/:id/export",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const weekId = Number(req.params.id)
    if (!weekId) return res.status(400).json({ error: "Invalid week" })

    db.get(`SELECT * FROM schedule_weeks WHERE id=? LIMIT 1`, [weekId], (weekErr, week) => {
      if (weekErr) return res.status(500).json({ error: weekErr.message })
      if (!week) return res.status(404).json({ error: "Week not found" })

      weekBreakdowns(weekId, (breakdownErr, rows) => {
        if (breakdownErr) return res.status(500).json({ error: breakdownErr.message })
        exportExcelWorkbookForWeek(res, {
          fileName: `ket_qua_thi_dua_tuan_${week.week_number || weekId}.xlsx`,
          week,
          rowsByGrade: periodToRowsByGrade(rows || []),
        })
      })
    })
  },
)

/*
ADMIN: sign a duty session (no PIN), re-auth by admin password
body: { admin_password }
*/
router.post(
  "/admin/session/:id/sign",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const sessionId = Number(req.params.id)
    const adminPassword = String(req.body?.admin_password || "")
    const username = req.session.user?.username

    if (!sessionId) return res.status(400).json({ error: "Invalid session" })
    if (!adminPassword) return res.status(400).json({ error: "Missing password" })
    if (!username) return res.status(401).json({ error: "Not authenticated" })

    db.get(
      `SELECT password FROM admins WHERE username=? LIMIT 1`,
      [username],
      (err, admin) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!admin) return res.status(401).json({ error: "Not authenticated" })

        bcrypt.compare(adminPassword, String(admin.password || ""), (err2, ok) => {
          if (err2) return res.status(500).json({ error: err2.message })
          if (!ok) return res.status(403).json({ error: "Invalid password" })

          db.get(
            `SELECT s.id, s.week_id, s.date, s.duty_class, s.status,
                    COALESCE((SELECT ${effectiveViolationScoreSql("v", "r")} FROM duty_violations v LEFT JOIN rules r ON r.id = v.rule_id WHERE v.session_id = s.id), 0) AS violation_score,
                    COALESCE((SELECT points FROM daily_bonus WHERE week_id = s.week_id AND date = s.date AND class_name = s.duty_class LIMIT 1), 0) AS bonus_points
             FROM duty_sessions s WHERE s.id=? LIMIT 1`,
            [sessionId],
            (err3, session) => {
              if (err3) return res.status(500).json({ error: err3.message })
              if (!session) return res.status(404).json({ error: "Session not found" })

              isWeekClosed(session.week_id, (err4, closed) => {
                if (err4) return res.status(500).json({ error: err4.message })
                if (closed) return res.status(403).json({ error: "Week closed" })

                const now = time.now()
                db.serialize(() => {
                  db.run(
                    `
                      INSERT INTO duty_signatures
                      (session_id,photo_path,confirmation_method,signed_at)
                      VALUES(?,?,?,?)
                    `,
                    [sessionId, null, "admin_override", now],
                    (err5) => {
                      if (err5) return res.status(500).json({ error: err5.message })

                      computeViolationHash(sessionId, (err6, hash) => {
                        if (err6) return res.status(500).json({ error: err6.message })

                        db.run(
                          `
                            UPDATE duty_sessions
                            SET status='signed',
                                signed_at=?,
                                signed_snapshot_hash=?
                            WHERE id=?
                          `,
                          [now, hash, sessionId],
                          (err7) => {
                            if (err7) return res.status(500).json({ error: err7.message })

                            db.run(
                              `
                                INSERT INTO duty_revision_logs
                                (session_id,action,created_at,actor_id,actor_role,metadata)
                                VALUES(?,?,?,?,?,?::jsonb)
                              `,
                              [sessionId, "sign:admin", now, req.session.user?.class_id || null, req.session.user?.role || null, JSON.stringify({ actor_name: req.session.user?.username || null, confirmation_method: "admin_override", signature_format: null, violation_score: Number(session.violation_score || 0), bonus_points: Number(session.bonus_points || 0), total_points: Number(session.violation_score || 0) + Number(session.bonus_points || 0) })],
                              (revisionErr) => {
                                if (revisionErr) return res.status(500).json({ error: revisionErr.message })
                                res.json({ success: true })
                              },
                            )
                          },
                        )
                      })
                    },
                  )
                })
              })
            })
        })
      })
  },
)
/*
ADMIN: month preview/adjust/close/reopen/summary/breakdown/export
*/
router.get(
  "/admin/month/list",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    db.all(
      `
        SELECT
          m.id,
          m.semester_id,
          m.month_number,
          m.month_key,
          m.name,
          s.name as semester_name,
          s.semester_number,
          y.name as school_year_name,
          ms.closed_at,
          ms.updated_at,
          COALESCE(
            json_agg(w.id ORDER BY w.week_number ASC, w.start_date ASC, w.id ASC)
              FILTER (WHERE w.id IS NOT NULL),
            '[]'
          )::text as week_ids
        FROM months m
        JOIN semesters s
          ON s.id = m.semester_id
        JOIN school_years y
          ON y.id = s.school_year_id
        LEFT JOIN schedule_weeks w
          ON w.month_id = m.id
        LEFT JOIN month_summaries ms
          ON ms.month_key = m.month_key
        GROUP BY
          m.id,
          m.semester_id,
          m.month_number,
          m.month_key,
          m.name,
          s.name,
          s.semester_number,
          y.name,
          ms.closed_at,
          ms.updated_at
        ORDER BY ${monthOrderSql("m")} DESC NULLS LAST, m.id DESC
      `,
      [],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message })
        res.json({
          months: (rows || []).map((row) => ({
            ...row,
            week_ids: parseJsonList(row.week_ids),
            closed_at: row.closed_at || null,
          })),
        })
      },
    )
  },
)

router.post(
  "/admin/month/preview",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.body.month_key)
    if (!monthKey) return res.status(400).json({ error: "Invalid month_key" })

    isPeriodClosed("month_summaries", "month_key", monthKey, (err, closed, closedAt) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) {
        return loadPeriodScores("month_scores", "month_key", monthKey, (scoreErr, scores) => {
          if (scoreErr) return res.status(500).json({ error: scoreErr.message })
          res.json({
            month_key: monthKey,
            week_ids: [],
            closed_at: closedAt,
            scores_by_grade: periodToRowsByGrade(scores || []),
          })
        })
      }

      loadWeekIdsForMonthKey(monthKey, (weekErr, weekIds) => {
        if (weekErr) return res.status(500).json({ error: weekErr.message })
        if (!weekIds.length) return res.status(400).json({ error: "No weeks in month" })

        const now = time.now()
        upsertPeriodSummary("month_summaries", "month_key", monthKey, weekIds, null, (summaryErr) => {
          if (summaryErr) return res.status(500).json({ error: summaryErr.message })

          loadAdjustments("month_adjustments", "month_key", monthKey, (adjErr, adjMap) => {
            if (adjErr) return res.status(500).json({ error: adjErr.message })
            computePeriodFromWeeks(weekIds, adjMap, (computeErr, rawRows) => {
              if (computeErr) return res.status(500).json({ error: computeErr.message })
              const rows = toMonthRows(rawRows)
              res.json({
                month_key: monthKey,
                week_ids: weekIds,
                closed_at: null,
                updated_at: now,
                scores_by_grade: periodToRowsByGrade(rows),
              })
            })
          })
        })
      })
    })
  },
)

router.post(
  "/admin/month/adjustment",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.body.month_key)
    const className = String(req.body.class_name || "").trim().toUpperCase()
    const plusPoints = Number(req.body.plus_points || 0)
    const minusPoints = Number(req.body.minus_points || 0)
    const reason = String(req.body.reason || "").trim()
    if (!monthKey || !className) return res.status(400).json({ error: "Missing fields" })

    isPeriodClosed("month_summaries", "month_key", monthKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Month closed" })
      upsertAdjustment(
        "month_adjustments",
        "month_key",
        monthKey,
        className,
        Number.isFinite(plusPoints) ? plusPoints : 0,
        Number.isFinite(minusPoints) ? minusPoints : 0,
        reason,
        (adjustErr) => {
          if (adjustErr) return res.status(500).json({ error: adjustErr.message })
          res.json({ success: true })
        },
      )
    })
  },
)

router.delete(
  "/admin/month/adjustment",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.body.month_key || req.query.month_key)
    const className = String(req.body.class_name || req.query.class_name || "").trim().toUpperCase()
    if (!monthKey || !className) return res.status(400).json({ error: "Missing fields" })

    isPeriodClosed("month_summaries", "month_key", monthKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Month closed" })
      deleteAdjustment("month_adjustments", "month_key", monthKey, className, (deleteErr, deleted) => {
        if (deleteErr) return res.status(500).json({ error: deleteErr.message })
        res.json({ success: true, deleted })
      })
    })
  },
)

// Shared import and bulk deletion for period-specific adjustments.
const adjustmentPeriods = {
  month: { key: "month_key", table: "month_adjustments", summaries: "month_summaries", normalize: normalizeMonthKey },
  semester: { key: "semester_key", table: "semester_adjustments", summaries: "semester_summaries", normalize: normalizeSemesterKey },
  year: { key: "year_key", table: "year_adjustments", summaries: "year_summaries", normalize: normalizeYearKey },
}

function parseAdjustmentFile(fileData, fileName) {
  const workbook = xlsx.read(Buffer.from(fileData, "base64"), { type: "buffer" })
  const ws = workbook.Sheets[workbook.SheetNames?.[0]]
  if (!ws || !ws["!ref"]) throw new Error("File Excel không có dữ liệu")
  const range = xlsx.utils.decode_range(ws["!ref"])
  const rows = new Map()
  let skipped = 0
  for (let r = 2; r <= range.e.r; r += 1) {
    const cell = (c) => ws[xlsx.utils.encode_cell({ c, r })]?.v
    const className = String(cell(0) || "").trim().toUpperCase()
    const delta = Number(cell(1) || 0)
    if (!className || !Number.isFinite(delta)) { skipped += 1; continue }
    rows.set(className, { class_name: className, delta, reason: String(cell(2) || `Nhập từ Excel: ${fileName}`).trim() })
  }
  if (!rows.size) throw new Error("Không có dữ liệu hợp lệ từ hàng 3")
  return { rows: [...rows.values()], skipped }
}

for (const [period, config] of Object.entries(adjustmentPeriods)) {
  router.post(`/admin/${period}/adjustment/import`, requireLogin, requireRole(["admin"]), (req, res) => {
    const key = config.normalize(req.body[config.key])
    if (!key || !req.body.file_data) return res.status(400).json({ error: "Thiếu kỳ hoặc file Excel" })
    isPeriodClosed(config.summaries, config.key, key, async (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Kỳ đã khóa" })
      let result
      try { result = parseAdjustmentFile(req.body.file_data, String(req.body.file_name || "file.xlsx")) }
      catch (error) { return res.status(400).json({ error: error.message || "Không đọc được file Excel" }) }
      if (!req.body.confirm) return res.json(result)
      try {
        await db.withTransaction(async () => {
          for (const row of result.rows) {
            const now = time.now()
            await db.run(`INSERT INTO ${config.table} (${config.key}, class_name, plus_points, minus_points, reason, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (${config.key}, class_name) DO UPDATE SET
              plus_points=excluded.plus_points, minus_points=excluded.minus_points, reason=excluded.reason, updated_at=excluded.updated_at`,
              [key, row.class_name, Math.max(row.delta, 0), Math.max(-row.delta, 0), row.reason, now, now])
          }
        })
        res.json({ success: true, imported: result.rows.length })
      } catch (error) { res.status(500).json({ error: error.message }) }
    })
  })
  router.delete(`/admin/${period}/adjustment/all`, requireLogin, requireRole(["admin"]), (req, res) => {
    const key = config.normalize(req.body[config.key])
    if (!key) return res.status(400).json({ error: "Thiếu kỳ" })
    isPeriodClosed(config.summaries, config.key, key, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Kỳ đã khóa" })
      db.run(`DELETE FROM ${config.table} WHERE ${config.key}=?`, [key], function (deleteErr) {
        if (deleteErr) return res.status(500).json({ error: deleteErr.message })
        res.json({ success: true, deleted: this?.changes || 0 })
      })
    })
  })
  if (period !== "month") router.get(`/admin/${period}/adjustment/template`, requireLogin, requireRole(["admin"]), (req, res) => res.redirect("/api/duty/admin/month/adjustment/template"))
}

router.post(
  "/admin/month/adjustment/upload",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.body.month_key)
    const fileData = String(req.body.file_data || "")
    const fileName = String(req.body.file_name || "month_adjustments.xlsx")
    if (!monthKey || !fileData) return res.status(400).json({ error: "Missing fields" })

    isPeriodClosed("month_summaries", "month_key", monthKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Month closed" })

      let workbook
      try {
        workbook = xlsx.read(Buffer.from(fileData, "base64"), { type: "buffer" })
      } catch (readErr) {
        return res.status(400).json({ error: readErr?.message || "Cannot read Excel file" })
      }

      const firstSheetName = workbook.SheetNames?.[0]
      if (!firstSheetName) return res.status(400).json({ error: "Excel has no sheet" })
      const ws = workbook.Sheets[firstSheetName]
      if (!ws || !ws["!ref"]) return res.status(400).json({ error: "Excel sheet is empty" })

      const range = xlsx.utils.decode_range(ws["!ref"])
      const rows = []
      for (let rowIndex = 2; rowIndex <= range.e.r; rowIndex += 1) {
        const classCell = ws[xlsx.utils.encode_cell({ c: 0, r: rowIndex })]
        const deltaCell = ws[xlsx.utils.encode_cell({ c: 1, r: rowIndex })]
        const reasonCell = ws[xlsx.utils.encode_cell({ c: 2, r: rowIndex })]
        const className = String(classCell?.v || "").trim().toUpperCase()
        const delta = Number(deltaCell?.v || 0)
        if (!className || !Number.isFinite(delta)) continue
        rows.push({
          class_name: className,
          plus_points: delta > 0 ? delta : 0,
          minus_points: delta < 0 ? -delta : 0,
          reason: String(reasonCell?.v || `Nhập từ Excel: ${fileName}`).trim(),
        })
      }

      if (!rows.length) {
        return res.status(400).json({ error: "No valid data rows from row 3 (A=class, B=points)" })
      }

      ; (async () => {
        try {
          const now = time.now()
          await db.withTransaction(async () => {
            for (const row of rows) {
              await db.run(
                `
                  INSERT INTO month_adjustments
                  (month_key, class_name, plus_points, minus_points, reason, created_at, updated_at)
                  VALUES(?,?,?,?,?,?,?)
                  ON CONFLICT(month_key, class_name)
                  DO UPDATE SET
                    plus_points=excluded.plus_points,
                    minus_points=excluded.minus_points,
                    reason=excluded.reason,
                    updated_at=excluded.updated_at
                `,
                [
                  monthKey,
                  row.class_name,
                  row.plus_points,
                  row.minus_points,
                  row.reason,
                  now,
                  now,
                ],
              )
            }
          })
          res.json({ success: true, imported: rows.length })
        } catch (importErr) {
          res.status(500).json({ error: importErr.message })
        }
      })()
    })
  },
)

router.get(
  "/admin/month/adjustment/template",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    try {
      const workbook = new ExcelJS.Workbook()
      const ws = workbook.addWorksheet("Month Adjustments")
      ws.columns = [
        { header: "Lớp", key: "class_name", width: 18 },
        { header: "Điểm phong trào", key: "delta", width: 18 },
        { header: "Lý do", key: "reason", width: 36 },
      ]
      ws.addRow(["Nhập dữ liệu từ hàng 3", "Số dương: cộng; số âm: trừ", "Lý do (không bắt buộc)"])
      ws.addRow({ class_name: "10A1", delta: 10, reason: "Điểm cộng phong trào tháng" })
      ws.addRow({ class_name: "11A1", delta: -5, reason: "Điểm trừ vi phạm cấp tháng" })
      ws.getRow(1).font = { bold: true }

      const buffer = await workbook.xlsx.writeBuffer()
      res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
      res.setHeader("Content-Disposition", 'attachment; filename="template_month_adjustments.xlsx"')
      res.send(Buffer.from(buffer))
    } catch (err) {
      res.status(500).json({ error: err?.message || "Cannot create template" })
    }
  },
)

router.post(
  "/admin/month/close",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.body.month_key)
    const weekIds = parseWeekIds(req.body.week_ids)
    if (!monthKey) return res.status(400).json({ error: "Invalid month_key" })

    isPeriodClosed("month_summaries", "month_key", monthKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(409).json({ error: "Month already closed" })

      const ensureWeeks = (ids) => {
        if (!ids.length) return res.status(400).json({ error: "Missing week_ids" })
        ensureAllWeeksClosed(ids, (lockErr) => {
          if (lockErr) {
            const message =
              lockErr.message && String(lockErr.message).includes("Con tuan chua khoa")
                ? "Tất cả các tuần trong tháng phải được tổng kết trước."
                : lockErr.message
            return res.status(lockErr.status || 500).json({ error: message })
          }
          loadAdjustments("month_adjustments", "month_key", monthKey, (err2, adjMap) => {
            if (err2) return res.status(500).json({ error: err2.message })
            computePeriodFromWeeks(ids, adjMap, (err3, rawRows) => {
              if (err3) return res.status(500).json({ error: err3.message })
              const rows = toMonthRows(rawRows)
              const rowsByGrade = periodToRowsByGrade(rows)
              writePeriodScores("month_scores", "month_key", monthKey, rowsByGrade, (err4) => {
                if (err4) return res.status(500).json({ error: err4.message })
                const closedAt = time.now()
                upsertPeriodSummary(
                  "month_summaries",
                  "month_key",
                  monthKey,
                  ids,
                  closedAt,
                  (err5) => {
                    if (err5) return res.status(500).json({ error: err5.message })
                    res.json({
                      success: true,
                      month_key: monthKey,
                      closed_at: closedAt,
                      week_ids: ids,
                    })
                  },
                )
              })
            })
          })
        })
      }

      if (weekIds.length) return ensureWeeks(weekIds)
      loadPeriodSummary("month_summaries", "month_key", monthKey, (err2, meta) => {
        if (err2) return res.status(500).json({ error: err2.message })
        return ensureWeeks(meta?.week_ids || [])
      })
    })
  },
)

router.post(
  "/admin/month/reopen",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.body.month_key)
    if (!monthKey) return res.status(400).json({ error: "Invalid month_key" })
    db.run(
      `UPDATE month_summaries SET closed_at=NULL, updated_at=? WHERE month_key=?`,
      [time.now(), monthKey],
      function (err) {
        if (err) return res.status(500).json({ error: err.message })
        res.json({ success: true, reopened: this.changes })
      },
    )
  },
)

router.get(
  "/admin/month/:monthKey/summary",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.params.monthKey)
    if (!monthKey) return res.status(400).json({ error: "Invalid month_key" })

    loadPeriodSummary("month_summaries", "month_key", monthKey, (err, meta) => {
      if (err) return res.status(500).json({ error: err.message })

      isPeriodClosed("month_summaries", "month_key", monthKey, (err, closed, closedAt) => {
        if (err) return res.status(500).json({ error: err.message })
        if (closed) {
          loadPeriodScores("month_scores", "month_key", monthKey, (err, scores) => {
            if (err) return res.status(500).json({ error: err.message })
            res.json({ month_key: monthKey, week_ids: meta?.week_ids || [], closed_at: closedAt, scores })
          })
          return
        }
        res.json({ month_key: monthKey, week_ids: meta?.week_ids || [], closed_at: closedAt, scores: [] })
      })
    })
  },
)

router.get(
  "/admin/month/:monthKey/class/:className/breakdown",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.params.monthKey)
    const className = String(req.params.className || "").trim().toUpperCase()
    if (!monthKey || !className) return res.status(400).json({ error: "Invalid request" })

    loadPeriodSummary("month_summaries", "month_key", monthKey, (err, meta) => {
      if (err) return res.status(500).json({ error: err.message })
      const weekIds = meta?.week_ids || []
      if (!weekIds.length) return res.status(400).json({ error: "No weeks selected" })

      loadAdjustments("month_adjustments", "month_key", monthKey, (err, adjMap) => {
        if (err) return res.status(500).json({ error: err.message })
        computePeriodForDisplay("month", monthKey, meta, adjMap, (err, rawRows) => {
          if (err) return res.status(500).json({ error: err.message })
          const rows = meta?.closed_at ? rawRows : toMonthRows(rawRows)
          const row = (rows || []).find((r) => String(r.class_name).toUpperCase() === className)
          if (!row) return res.status(404).json({ error: "Class not found" })

          if (meta?.closed_at && row.week_total == null) return res.json({ month_key: monthKey, week_ids: weekIds, breakdown: row, week_details: [] })

          const placeholders = weekIds.map(() => "?").join(",")
          db.all(
            `
              SELECT id, week_number
              FROM schedule_weeks
              WHERE id IN (${placeholders})
            `,
            weekIds,
            (err2, weekMetaRows) => {
              if (err2) return res.status(500).json({ error: err2.message })

              const weekMetaById = new Map()
                ; (weekMetaRows || []).forEach((w) => {
                  weekMetaById.set(Number(w.id), Number(w.week_number))
                })

              const details = []
              const sortedWeekIds = [...weekIds].sort((a, b) => {
                const wa = weekMetaById.get(Number(a)) || 0
                const wb = weekMetaById.get(Number(b)) || 0
                return wa - wb
              })

              const next = (idx) => {
                if (idx >= sortedWeekIds.length) {
                  return res.json({
                    month_key: monthKey,
                    week_ids: weekIds,
                    breakdown: row,
                    week_details: meta?.closed_at && Math.abs(details.reduce((sum, item) => sum + item.score, 0) - row.week_total) > 1e-9 ? [] : details,
                  })
                }

                const wid = Number(sortedWeekIds[idx])
                weekBreakdowns(wid, (err3, weekRows) => {
                  if (err3) return res.status(500).json({ error: err3.message })
                  const classWeekRow = (weekRows || []).find(
                    (r) => String(r.class_name).toUpperCase() === className,
                  )
                  details.push({
                    week_id: wid,
                    week_number: weekMetaById.get(wid) || null,
                    score: Number(classWeekRow?.total_score || 0),
                  })
                  next(idx + 1)
                })
              }

              next(0)
            },
          )
        })
      })
    })
  },
)

router.get(
  "/admin/month/:monthKey/export",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const monthKey = normalizeMonthKey(req.params.monthKey)
    if (!monthKey) return res.status(400).json({ error: "Invalid month_key" })

    loadPeriodSummary("month_summaries", "month_key", monthKey, (err, meta) => {
      if (err) return res.status(500).json({ error: err.message })
      const weekIds = meta?.week_ids || []
      if (!weekIds.length) return res.status(400).json({ error: "No weeks selected" })

      loadAdjustments("month_adjustments", "month_key", monthKey, (err, adjMap) => {
        if (err) return res.status(500).json({ error: err.message })
        computePeriodForDisplay("month", monthKey, meta, adjMap, (err, rawRows) => {
          if (err) return res.status(500).json({ error: err.message })
          const rows = meta?.closed_at ? rawRows : toMonthRows(rawRows)
          const byGrade = periodToRowsByGrade(rows)
          exportExcelWorkbookForMonth(res, {
            fileName: `ket_qua_thi_dua_thang_${monthKey.replace(/[\\/]/g, "-")}.xlsx`,
            periodTitleByGrade: (g) => `KẾT QUẢ THI ĐUA CỜ ĐỎ KHỐI ${g}`,
            periodLine2: monthPeriodLabel(monthKey),
            rowsByGrade: byGrade,
          })
        })
      })
    })
  },
)

/*
ADMIN: semester preview/adjust/close/reopen/summary/breakdown/export
semester_key format: 2025-2026-HK1 or 2025-2026-HK2
*/
router.get(
  "/admin/semester/list",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    db.all(
      `
        SELECT
          s.id,
          s.school_year_id,
          y.name as school_year_name,
          s.semester_number,
          s.name,
          (y.name || '-HK' || s.semester_number) as semester_key,
          ss.closed_at,
          ss.updated_at,
          COALESCE(
            json_agg(DISTINCT m.month_key) FILTER (WHERE m.month_key IS NOT NULL),
            '[]'
          )::text as month_keys,
          COALESCE(
            json_agg(w.id ORDER BY w.week_number ASC, w.start_date ASC, w.id ASC)
              FILTER (WHERE w.id IS NOT NULL),
            '[]'
          )::text as week_ids
        FROM semesters s
        JOIN school_years y
          ON y.id = s.school_year_id
        LEFT JOIN semester_summaries ss
          ON ss.semester_key = (y.name || '-HK' || s.semester_number)
        LEFT JOIN months m
          ON m.semester_id = s.id
        LEFT JOIN schedule_weeks w
          ON w.month_id = m.id
        GROUP BY
          s.id,
          s.school_year_id,
          y.name,
          s.semester_number,
          s.name,
          ss.closed_at,
          ss.updated_at
        ORDER BY y.name DESC, s.semester_number DESC
      `,
      [],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message })
        const out = (rows || []).map((r) => ({
          id: r.id,
          school_year_id: r.school_year_id,
          school_year_name: r.school_year_name,
          semester_number: r.semester_number,
          name: r.name,
          semester_key: r.semester_key,
          week_ids: parseJsonList(r.week_ids),
          month_keys: parseJsonList(r.month_keys),
          closed_at: r.closed_at || null,
          updated_at: r.updated_at || null,
        }))
        res.json({ semesters: out })
      },
    )
  },
)

router.post(
  "/admin/semester/save",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.body.semester_key)
    const monthKeys = parseJsonList(req.body.month_keys)
    if (!semesterKey) return res.status(400).json({ error: "Invalid semester_key" })
    if (!monthKeys.length) return res.status(400).json({ error: "Missing month_keys" })

    isPeriodClosed("semester_summaries", "semester_key", semesterKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(409).json({ error: "Semester closed" })

      loadWeekIdsForMonths(monthKeys, (err2, weekIds) => {
        if (err2) return res.status(500).json({ error: err2.message })
        if (!weekIds.length) return res.status(400).json({ error: "No weeks from months" })
        const now = time.now()
        db.run(
          `
            INSERT INTO semester_summaries
            (semester_key, week_ids, month_keys, closed_at, created_at, updated_at)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(semester_key)
            DO UPDATE SET
              week_ids=excluded.week_ids,
              month_keys=excluded.month_keys,
              closed_at=excluded.closed_at,
              updated_at=excluded.updated_at
          `,
          [semesterKey, JSON.stringify(weekIds), JSON.stringify(monthKeys), null, now, now],
          (err3) => {
            if (err3) return res.status(500).json({ error: err3.message })
            res.json({ success: true, semester_key: semesterKey, month_keys: monthKeys, week_ids: weekIds })
          },
        )
      })
    })
  },
)

router.post(
  "/admin/semester/preview",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.body.semester_key)
    if (!semesterKey) return res.status(400).json({ error: "Invalid semester_key" })

    isPeriodClosed("semester_summaries", "semester_key", semesterKey, (err, closed, closedAt) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) {
        return loadSemesterSummary(semesterKey, (err2, meta) => {
          if (err2) return res.status(500).json({ error: err2.message })
          loadPeriodScores("semester_scores", "semester_key", semesterKey, (err3, scores) => {
            if (err3) return res.status(500).json({ error: err3.message })
            const byGrade = { 10: [], 11: [], 12: [] }
              ; (scores || []).forEach((r) => {
                const g = Number(r.grade)
                if (g === 10 || g === 11 || g === 12) byGrade[g].push(r)
              })
            res.json({
              semester_key: semesterKey,
              week_ids: meta?.week_ids || [],
              closed_at: closedAt,
              scores_by_grade: byGrade,
            })
          })
        })
      }

      const ensureWeeks = (ids, monthKeys) => {
        if (!ids.length) return res.status(400).json({ error: "Missing week_ids" })
        const now = time.now()
        db.run(
          `
            INSERT INTO semester_summaries
            (semester_key, week_ids, month_keys, closed_at, created_at, updated_at)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(semester_key)
            DO UPDATE SET
              week_ids=excluded.week_ids,
              month_keys=excluded.month_keys,
              closed_at=excluded.closed_at,
              updated_at=excluded.updated_at
          `,
          [semesterKey, JSON.stringify(ids), JSON.stringify(monthKeys || []), null, now, now],
          (err2) => {
            if (err2) return res.status(500).json({ error: err2.message })
            loadAdjustments("semester_adjustments", "semester_key", semesterKey, (err3, adjMap) => {
              if (err3) return res.status(500).json({ error: err3.message })
              computeFromChildPeriods("semester", { month_keys: monthKeys }, adjMap, (err4, rows) => {
                if (err4) return res.status(500).json({ error: err4.message })
                res.json({
                  semester_key: semesterKey,
                  week_ids: ids,
                  closed_at: null,
                  scores_by_grade: periodToRowsByGrade(rows),
                })
              })
            })
          },
        )
      }

      const monthKeys = parseJsonList(req.body.month_keys)
      if (monthKeys.length) {
        return loadWeekIdsForMonths(monthKeys, (err2, ids) => {
          if (err2) return res.status(500).json({ error: err2.message })
          return ensureWeeks(ids, monthKeys)
        })
      }

      loadSemesterSummary(semesterKey, (err2, meta) => {
        if (err2) return res.status(500).json({ error: err2.message })
        const savedMonthKeys = meta?.month_keys || []
        return ensureWeeks(meta?.week_ids || [], savedMonthKeys)
      })
    })
  },
)

router.post(
  "/admin/semester/adjustment",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.body.semester_key)
    const className = String(req.body.class_name || "").trim().toUpperCase()
    const plusPoints = Number(req.body.plus_points || 0)
    const minusPoints = Number(req.body.minus_points || 0)
    const reason = String(req.body.reason || "").trim()
    if (!semesterKey || !className) return res.status(400).json({ error: "Missing fields" })

    isPeriodClosed("semester_summaries", "semester_key", semesterKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Semester closed" })
      upsertAdjustment(
        "semester_adjustments",
        "semester_key",
        semesterKey,
        className,
        plusPoints,
        minusPoints,
        reason,
        (err) => {
          if (err) return res.status(500).json({ error: err.message })
          res.json({ success: true })
        },
      )
    })
  },
)

router.delete(
  "/admin/semester/adjustment",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.body.semester_key || req.query.semester_key)
    const className = String(req.body.class_name || req.query.class_name || "").trim().toUpperCase()
    if (!semesterKey || !className) return res.status(400).json({ error: "Missing fields" })

    isPeriodClosed("semester_summaries", "semester_key", semesterKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Semester closed" })
      deleteAdjustment("semester_adjustments", "semester_key", semesterKey, className, (deleteErr, deleted) => {
        if (deleteErr) return res.status(500).json({ error: deleteErr.message })
        res.json({ success: true, deleted })
      })
    })
  },
)

router.post(
  "/admin/semester/close",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.body.semester_key)
    if (!semesterKey) return res.status(400).json({ error: "Invalid semester_key" })

    isPeriodClosed("semester_summaries", "semester_key", semesterKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(409).json({ error: "Semester already closed" })

      const ensureWeeks = (ids, monthKeys) => {
        if (!ids.length) return res.status(400).json({ error: "Missing week_ids" })
        ensureAllMonthsClosed(monthKeys || [], (monthLockErr) => {
          if (monthLockErr) {
            const message =
              monthLockErr.message && String(monthLockErr.message).includes("Con thang chua khoa")
                ? "Tất cả các tháng trong học kỳ phải được tổng kết trước."
                : monthLockErr.message
            return res.status(monthLockErr.status || 500).json({ error: message })
          }
          ensureAllWeeksClosed(ids, (weekLockErr) => {
            if (weekLockErr) {
              const message =
                weekLockErr.message && String(weekLockErr.message).includes("Con tuan chua khoa")
                  ? "Tất cả các tuần trong học kỳ phải được tổng kết trước."
                  : weekLockErr.message
              return res.status(weekLockErr.status || 500).json({ error: message })
            }
            loadAdjustments("semester_adjustments", "semester_key", semesterKey, (err2, adjMap) => {
              if (err2) return res.status(500).json({ error: err2.message })
              computeFromChildPeriods("semester", { month_keys: monthKeys }, adjMap, (err3, rows) => {
                if (err3) return res.status(500).json({ error: err3.message })
                const rowsByGrade = periodToRowsByGrade(rows)
                writePeriodScores("semester_scores", "semester_key", semesterKey, rowsByGrade, (err4) => {
                  if (err4) return res.status(500).json({ error: err4.message })
                  const closedAt = time.now()
                  db.run(
                    `
                  INSERT INTO semester_summaries
                  (semester_key, week_ids, month_keys, closed_at, created_at, updated_at)
                  VALUES(?,?,?,?,?,?)
                  ON CONFLICT(semester_key)
                  DO UPDATE SET
                    week_ids=excluded.week_ids,
                    month_keys=excluded.month_keys,
                    closed_at=excluded.closed_at,
                    updated_at=excluded.updated_at
                `,
                    [semesterKey, JSON.stringify(ids), JSON.stringify(monthKeys || []), closedAt, closedAt, closedAt],
                    (err5) => {
                      if (err5) return res.status(500).json({ error: err5.message })
                      res.json({
                        success: true,
                        semester_key: semesterKey,
                        closed_at: closedAt,
                        week_ids: ids,
                      })
                    },
                  )
                })
              })
            })
          })
        })
      }

      const monthKeys = parseJsonList(req.body.month_keys)
      if (monthKeys.length) {
        return loadWeekIdsForMonths(monthKeys, (err2, ids) => {
          if (err2) return res.status(500).json({ error: err2.message })
          return ensureWeeks(ids, monthKeys)
        })
      }

      loadSemesterSummary(semesterKey, (err2, meta) => {
        if (err2) return res.status(500).json({ error: err2.message })
        const savedMonthKeys = meta?.month_keys || []
        return ensureWeeks(meta?.week_ids || [], savedMonthKeys)
      })
    })
  },
)

router.post(
  "/admin/semester/reopen",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.body.semester_key)
    if (!semesterKey) return res.status(400).json({ error: "Invalid semester_key" })
    db.run(
      `UPDATE semester_summaries SET closed_at=NULL, updated_at=? WHERE semester_key=?`,
      [time.now(), semesterKey],
      function (err) {
        if (err) return res.status(500).json({ error: err.message })
        res.json({ success: true, reopened: this.changes })
      },
    )
  },
)

router.get(
  "/admin/semester/:semesterKey/class/:className/breakdown",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.params.semesterKey)
    const className = String(req.params.className || "").trim().toUpperCase()
    if (!semesterKey || !className) return res.status(400).json({ error: "Invalid request" })

    loadSemesterSummary(semesterKey, (err, meta) => {
      if (err) return res.status(500).json({ error: err.message })
      const weekIds = meta?.week_ids || []
      if (!weekIds.length) return res.status(400).json({ error: "No weeks selected" })
      loadAdjustments("semester_adjustments", "semester_key", semesterKey, (err, adjMap) => {
        if (err) return res.status(500).json({ error: err.message })
        computePeriodForDisplay("semester", semesterKey, meta, adjMap, (err, rows) => {
          if (err) return res.status(500).json({ error: err.message })
          const row = (rows || []).find((r) => String(r.class_name).toUpperCase() === className)
          if (!row) return res.status(404).json({ error: "Class not found" })
          res.json({ semester_key: semesterKey, week_ids: weekIds, breakdown: row })
        })
      })
    })
  },
)

router.get(
  "/admin/semester/:semesterKey/export",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const semesterKey = normalizeSemesterKey(req.params.semesterKey)
    if (!semesterKey) return res.status(400).json({ error: "Invalid semester_key" })

    loadSemesterSummary(semesterKey, (err, meta) => {
      if (err) return res.status(500).json({ error: err.message })
      const weekIds = meta?.week_ids || []
      if (!weekIds.length) return res.status(400).json({ error: "No weeks selected" })

      loadAdjustments("semester_adjustments", "semester_key", semesterKey, (err, adjMap) => {
        if (err) return res.status(500).json({ error: err.message })
        computePeriodForDisplay("semester", semesterKey, meta, adjMap, (err, rows) => {
          if (err) return res.status(500).json({ error: err.message })
          const byGrade = periodToRowsByGrade(rows)
          const hkNumber = semesterKey.match(/HK([1-9])$/i)?.[1] || ""
          const hk = romanNumeral(Number(hkNumber))
          exportExcelWorkbookForPeriod(res, {
            fileName: `ket_qua_thi_dua_${semesterKey}.xlsx`,
            periodTitleByGrade: (g) => `KẾT QUẢ THI ĐUA CỜ ĐỎ KHỐI ${g}`,
            periodLine2: `Học kỳ ${hk} (${semesterKey.slice(0, 9)})`,
            rowsByGrade: byGrade,
          })
        })
      })
    })
  },
)

/*
ADMIN: year preview/adjust/close/reopen/breakdown/export
year_key format: 2025-2026
*/
router.get(
  "/admin/year/list",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    db.all(
      `
        SELECT
          y.id,
          y.name as year_key,
          y.start_year,
          y.end_year,
          ys.closed_at,
          ys.updated_at,
          COALESCE(
            json_agg(DISTINCT (y.name || '-HK' || s.semester_number))
              FILTER (WHERE s.id IS NOT NULL),
            '[]'
          )::text as semester_keys,
          COALESCE(
            json_agg(w.id ORDER BY s.semester_number ASC, ${monthOrderSql("m")} ASC, w.week_number ASC, w.id ASC)
              FILTER (WHERE w.id IS NOT NULL),
            '[]'
          )::text as week_ids
        FROM school_years y
        LEFT JOIN year_summaries ys
          ON ys.year_key = y.name
        LEFT JOIN semesters s
          ON s.school_year_id = y.id
        LEFT JOIN months m
          ON m.semester_id = s.id
        LEFT JOIN schedule_weeks w
          ON w.month_id = m.id
        GROUP BY y.id, y.name, y.start_year, y.end_year, ys.closed_at, ys.updated_at
        ORDER BY y.start_year DESC
      `,
      [],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message })
        const out = (rows || []).map((r) => ({
          id: r.id,
          year_key: r.year_key,
          start_year: r.start_year,
          end_year: r.end_year,
          week_ids: parseJsonList(r.week_ids),
          semester_keys: parseJsonList(r.semester_keys),
          closed_at: r.closed_at || null,
          updated_at: r.updated_at || null,
        }))
        res.json({ years: out })
      },
    )
  },
)

router.post(
  "/admin/year/save",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.body.year_key)
    const semesterKeys = parseJsonList(req.body.semester_keys)
    if (!yearKey) return res.status(400).json({ error: "Invalid year_key" })
    if (!semesterKeys.length) return res.status(400).json({ error: "Missing semester_keys" })

    isPeriodClosed("year_summaries", "year_key", yearKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(409).json({ error: "Year closed" })

      loadWeekIdsForSemesters(semesterKeys, (err2, weekIds) => {
        if (err2) return res.status(500).json({ error: err2.message })
        if (!weekIds.length) return res.status(400).json({ error: "No weeks from semesters" })
        const now = time.now()
        db.run(
          `
            INSERT INTO year_summaries
            (year_key, week_ids, semester_keys, closed_at, created_at, updated_at)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(year_key)
            DO UPDATE SET
              week_ids=excluded.week_ids,
              semester_keys=excluded.semester_keys,
              closed_at=excluded.closed_at,
              updated_at=excluded.updated_at
          `,
          [yearKey, JSON.stringify(weekIds), JSON.stringify(semesterKeys), null, now, now],
          (err3) => {
            if (err3) return res.status(500).json({ error: err3.message })
            res.json({ success: true, year_key: yearKey, semester_keys: semesterKeys, week_ids: weekIds })
          },
        )
      })
    })
  },
)

router.post(
  "/admin/year/preview",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.body.year_key)
    if (!yearKey) return res.status(400).json({ error: "Invalid year_key" })

    isPeriodClosed("year_summaries", "year_key", yearKey, (err, closed, closedAt) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) {
        return loadYearSummary(yearKey, (err2, meta) => {
          if (err2) return res.status(500).json({ error: err2.message })
          loadPeriodScores("year_scores", "year_key", yearKey, (err3, scores) => {
            if (err3) return res.status(500).json({ error: err3.message })
            const byGrade = { 10: [], 11: [], 12: [] }
              ; (scores || []).forEach((r) => {
                const g = Number(r.grade)
                if (g === 10 || g === 11 || g === 12) byGrade[g].push(r)
              })
            res.json({
              year_key: yearKey,
              week_ids: meta?.week_ids || [],
              closed_at: closedAt,
              scores_by_grade: byGrade,
            })
          })
        })
      }

      const ensureWeeks = (ids, semesterKeys) => {
        if (!ids.length) return res.status(400).json({ error: "Missing week_ids" })
        const now = time.now()
        db.run(
          `
            INSERT INTO year_summaries
            (year_key, week_ids, semester_keys, closed_at, created_at, updated_at)
            VALUES(?,?,?,?,?,?)
            ON CONFLICT(year_key)
            DO UPDATE SET
              week_ids=excluded.week_ids,
              semester_keys=excluded.semester_keys,
              closed_at=excluded.closed_at,
              updated_at=excluded.updated_at
          `,
          [yearKey, JSON.stringify(ids), JSON.stringify(semesterKeys || []), null, now, now],
          (err2) => {
            if (err2) return res.status(500).json({ error: err2.message })
            loadAdjustments("year_adjustments", "year_key", yearKey, (err3, adjMap) => {
              if (err3) return res.status(500).json({ error: err3.message })
              computeFromChildPeriods("year", { semester_keys: semesterKeys }, adjMap, (err4, rows) => {
                if (err4) return res.status(500).json({ error: err4.message })
                res.json({
                  year_key: yearKey,
                  week_ids: ids,
                  closed_at: null,
                  scores_by_grade: periodToRowsByGrade(rows),
                })
              })
            })
          },
        )
      }

      const semesterKeys = parseJsonList(req.body.semester_keys)
      if (semesterKeys.length) {
        return loadWeekIdsForSemesters(semesterKeys, (err2, ids) => {
          if (err2) return res.status(500).json({ error: err2.message })
          return ensureWeeks(ids, semesterKeys)
        })
      }

      loadYearSummary(yearKey, (err2, meta) => {
        if (err2) return res.status(500).json({ error: err2.message })
        const savedSemesterKeys = meta?.semester_keys || []
        return ensureWeeks(meta?.week_ids || [], savedSemesterKeys)
      })
    })
  },
)

router.post(
  "/admin/year/adjustment",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.body.year_key)
    const className = String(req.body.class_name || "").trim().toUpperCase()
    const plusPoints = Number(req.body.plus_points || 0)
    const minusPoints = Number(req.body.minus_points || 0)
    const reason = String(req.body.reason || "").trim()
    if (!yearKey || !className) return res.status(400).json({ error: "Missing fields" })

    isPeriodClosed("year_summaries", "year_key", yearKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Year closed" })
      upsertAdjustment("year_adjustments", "year_key", yearKey, className, plusPoints, minusPoints, reason, (err) => {
        if (err) return res.status(500).json({ error: err.message })
        res.json({ success: true })
      })
    })
  },
)

router.delete(
  "/admin/year/adjustment",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.body.year_key || req.query.year_key)
    const className = String(req.body.class_name || req.query.class_name || "").trim().toUpperCase()
    if (!yearKey || !className) return res.status(400).json({ error: "Missing fields" })

    isPeriodClosed("year_summaries", "year_key", yearKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(403).json({ error: "Year closed" })
      deleteAdjustment("year_adjustments", "year_key", yearKey, className, (deleteErr, deleted) => {
        if (deleteErr) return res.status(500).json({ error: deleteErr.message })
        res.json({ success: true, deleted })
      })
    })
  },
)

router.post(
  "/admin/year/close",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.body.year_key)
    if (!yearKey) return res.status(400).json({ error: "Invalid year_key" })

    isPeriodClosed("year_summaries", "year_key", yearKey, (err, closed) => {
      if (err) return res.status(500).json({ error: err.message })
      if (closed) return res.status(409).json({ error: "Year already closed" })

      const ensureWeeks = (ids, semesterKeys) => {
        if (!ids.length) return res.status(400).json({ error: "Missing week_ids" })

        ensureAllSemestersClosed(semesterKeys || [], (semesterLockErr) => {
          if (semesterLockErr) {
            const message =
              semesterLockErr.message && String(semesterLockErr.message).includes("Con hoc ky chua khoa")
                ? "Không thể tổng kết năm học khi vẫn còn học kỳ chưa khóa."
                : semesterLockErr.message
            return res.status(semesterLockErr.status || 500).json({ error: message })
          }

          ensureAllWeeksClosed(ids, (weekLockErr) => {
            if (weekLockErr) {
              const message =
                weekLockErr.message && String(weekLockErr.message).includes("Con tuan chua khoa")
                  ? "Tất cả các tuần trong năm học phải được tổng kết trước."
                  : weekLockErr.message
              return res.status(weekLockErr.status || 500).json({ error: message })
            }

            loadAdjustments("year_adjustments", "year_key", yearKey, (err2, adjMap) => {
              if (err2) return res.status(500).json({ error: err2.message })
              computeFromChildPeriods("year", { semester_keys: semesterKeys }, adjMap, (err3, rows) => {
                if (err3) return res.status(500).json({ error: err3.message })
                const rowsByGrade = periodToRowsByGrade(rows)
                writePeriodScores("year_scores", "year_key", yearKey, rowsByGrade, (err4) => {
                  if (err4) return res.status(500).json({ error: err4.message })
                  const closedAt = time.now()
                  db.run(
                    `
                      INSERT INTO year_summaries
                      (year_key, week_ids, semester_keys, closed_at, created_at, updated_at)
                      VALUES(?,?,?,?,?,?)
                      ON CONFLICT(year_key)
                      DO UPDATE SET
                        week_ids=excluded.week_ids,
                        semester_keys=excluded.semester_keys,
                        closed_at=excluded.closed_at,
                        updated_at=excluded.updated_at
                    `,
                    [yearKey, JSON.stringify(ids), JSON.stringify(semesterKeys || []), closedAt, closedAt, closedAt],
                    (err5) => {
                      if (err5) return res.status(500).json({ error: err5.message })
                      res.json({ success: true, year_key: yearKey, closed_at: closedAt, week_ids: ids })
                    },
                  )
                })
              })
            })
          })
        })
      }

      const semesterKeys = parseJsonList(req.body.semester_keys)
      if (semesterKeys.length) {
        return loadWeekIdsForSemesters(semesterKeys, (err2, ids) => {
          if (err2) return res.status(500).json({ error: err2.message })
          return ensureWeeks(ids, semesterKeys)
        })
      }

      loadYearSummary(yearKey, (err2, meta) => {
        if (err2) return res.status(500).json({ error: err2.message })
        const savedSemesterKeys = meta?.semester_keys || []
        return ensureWeeks(meta?.week_ids || [], savedSemesterKeys)
      })
    })
  },
)

router.post(
  "/admin/year/reopen",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.body.year_key)
    if (!yearKey) return res.status(400).json({ error: "Invalid year_key" })
    db.run(
      `UPDATE year_summaries SET closed_at=NULL, updated_at=? WHERE year_key=?`,
      [time.now(), yearKey],
      function (err) {
        if (err) return res.status(500).json({ error: err.message })
        res.json({ success: true, reopened: this.changes })
      },
    )
  },
)

router.get(
  "/admin/year/:yearKey/class/:className/breakdown",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.params.yearKey)
    const className = String(req.params.className || "").trim().toUpperCase()
    if (!yearKey || !className) return res.status(400).json({ error: "Invalid request" })

    loadYearSummary(yearKey, (err, meta) => {
      if (err) return res.status(500).json({ error: err.message })
      const weekIds = meta?.week_ids || []
      if (!weekIds.length) return res.status(400).json({ error: "No weeks selected" })
      loadAdjustments("year_adjustments", "year_key", yearKey, (err, adjMap) => {
        if (err) return res.status(500).json({ error: err.message })
        computePeriodForDisplay("year", yearKey, meta, adjMap, (err, rows) => {
          if (err) return res.status(500).json({ error: err.message })
          const row = (rows || []).find((r) => String(r.class_name).toUpperCase() === className)
          if (!row) return res.status(404).json({ error: "Class not found" })
          res.json({ year_key: yearKey, week_ids: weekIds, breakdown: row })
        })
      })
    })
  },
)

router.get(
  "/admin/year/:yearKey/export",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {
    const yearKey = normalizeYearKey(req.params.yearKey)
    if (!yearKey) return res.status(400).json({ error: "Invalid year_key" })

    loadYearSummary(yearKey, (err, meta) => {
      if (err) return res.status(500).json({ error: err.message })
      const weekIds = meta?.week_ids || []
      if (!weekIds.length) return res.status(400).json({ error: "No weeks selected" })

      loadAdjustments("year_adjustments", "year_key", yearKey, (err, adjMap) => {
        if (err) return res.status(500).json({ error: err.message })
        computePeriodForDisplay("year", yearKey, meta, adjMap, (err, rows) => {
          if (err) return res.status(500).json({ error: err.message })
          const byGrade = periodToRowsByGrade(rows)
          exportExcelWorkbookForPeriod(res, {
            fileName: `ket_qua_thi_dua_nam_hoc_${yearKey}.xlsx`,
            periodTitleByGrade: (g) => `KẾT QUẢ THI ĐUA CỜ ĐỎ KHỐI ${g}`,
            periodLine2: `Năm học ${yearKey}`,
            rowsByGrade: byGrade,
          })
        })
      })
    })
  },
)

/*
ADMIN: delete duty session (full control)
*/
router.delete(
  "/admin/session/:id",
  requireLogin,
  requireRole(["admin"]),
  (req, res) => {

    const id = req.params.id

    ensureSessionWeekUnlocked(id, (lockErr) => {
      if (lockErr) return res.status(lockErr.status || 500).json({ error: lockErr.message })

      // FKs are enforced and configured with ON DELETE CASCADE, so deleting the session
      // will delete violations/signatures/logs/daily_bonus automatically.
      db.run(
        "DELETE FROM duty_sessions WHERE id=?",
        [id],
        function (err) {

          if (err) {
            return res.status(500).json({ error: err.message })
          }

          res.json({ success: true, deleted: this.changes })

        }
      )
    })

  }
)

function sendClassPeriodTree(req, res) {
  ; (async () => {
    try {
      const tree = await loadCurrentPeriodTree()
      res.json(tree)
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })()
}

function sendClassPeriodSummary(periodType, getKey) {
  return (req, res) => {
    const className = req.session.user?.class_name
    const key = getKey(req)
    if (!className) return res.status(400).json({ error: "Missing class" })
    if (!key) return res.status(400).json({ error: "Invalid period" })

    loadComputedPeriodSummary(periodType, key, (err, result) => {
      if (err) return res.status(err.status || 500).json({ error: err.message })
      res.json(
        buildClassPeriodPayload({
          periodType,
          key,
          meta: result.meta,
          scoresByGrade: result.scores_by_grade,
          className,
        }),
      )
    })
  }
}

function sendClassWeekSummary(req, res) {
  const weekId = Number(req.params.weekId)
  const className = req.session.user?.class_name
  if (!weekId) return res.status(400).json({ error: "Invalid week" })
  if (!className) return res.status(400).json({ error: "Missing class" })

  loadComputedWeekSummary(weekId, (err, result) => {
    if (err) return res.status(err.status || 500).json({ error: err.message })
    const payload = buildClassPeriodPayload({
      periodType: "week",
      key: String(weekId),
      meta: { closed_at: result.closed_at, week_ids: [weekId] },
      scoresByGrade: result.scores_by_grade,
      className,
    })
    res.json({
      week: result.week,
      closed_at: result.closed_at,
      scores: result.scores || [],
      ...payload,
    })
  })
}

function banCanSuPaths(path) {
  return [path, path.replace("/ban_can_su", "/bancansu")]
}

function ensureSignedSnapshotAsync(sessionId) {
  return new Promise((resolve, reject) => ensureSignedSnapshot(sessionId, (error, result) => error ? reject(error) : resolve(result)))
}

function syncSignedStatusAfterChangeAsync(sessionId, action) {
  return new Promise((resolve, reject) => syncSignedStatusAfterChange(sessionId, action, (error, result) => error ? reject(error) : resolve(result)))
}

function ensureCoDoViolationPermission(weekId, ruleId, previousRuleId, cb) {
  syncWeekStatus(weekId, (stateErr, week) => {
    if (stateErr) return cb(stateErr)
    if (!week) return cb(Object.assign(new Error("Week not found"), { status: 404 }))
    if (week.status === WEEK_STATUSES.SUMMARIZED) {
      return cb(Object.assign(new Error("Week closed"), { status: 403 }))
    }

    const ids = [...new Set([Number(ruleId), previousRuleId ? Number(previousRuleId) : null].filter(Boolean))]
    const placeholders = ids.map(() => "?").join(",")
    db.all(`SELECT id, category FROM rules WHERE id IN (${placeholders})`, ids, (ruleErr, rows) => {
      if (ruleErr) return cb(ruleErr)
      if (rows.length !== ids.length) return cb(Object.assign(new Error("Rule not found"), { status: 404 }))
      getLimitedEditCategories()
        .then((categories) => {
          if (week.status === WEEK_STATUSES.LIMITED_EDIT && rows.some((row) => !categories.includes(String(row.category || "").trim()))) {
            return cb(Object.assign(new Error("Chỉ được chỉnh sửa lỗi thuộc category được cấu hình sau thời điểm kết thúc tuần"), { status: 403 }))
          }
          cb(null, week)
        })
        .catch(cb)
    })
  })
}

function recordRevision(sessionId, action, req, metadata, cb) {
  const user = req.session.user || {}
  db.run(
    `INSERT INTO duty_revision_logs (session_id, action, created_at, actor_id, actor_role, metadata) VALUES (?, ?, ?, ?, ?, ?::jsonb)`,
    [sessionId, action, time.now(), user.class_id || null, user.role || null, JSON.stringify({ actor_name: user.username || user.class_name || null, ...metadata })],
    cb,
  )
}

router.get(
  banCanSuPaths("/ban_can_su/period-tree"),
  requireLogin,
  requireRole(["ban_can_su"]),
  sendClassPeriodTree,
)

router.get(
  banCanSuPaths("/ban_can_su/week/:weekId/summary"),
  requireLogin,
  requireRole(["ban_can_su"]),
  sendClassWeekSummary,
)

router.get(
  banCanSuPaths("/ban_can_su/month/:monthKey/summary"),
  requireLogin,
  requireRole(["ban_can_su"]),
  sendClassPeriodSummary("month", (req) => normalizeMonthKey(req.params.monthKey)),
)

router.get(
  banCanSuPaths("/ban_can_su/semester/:semesterKey/summary"),
  requireLogin,
  requireRole(["ban_can_su"]),
  sendClassPeriodSummary("semester", (req) => normalizeSemesterKey(req.params.semesterKey)),
)

router.get(
  banCanSuPaths("/ban_can_su/year/:yearKey/summary"),
  requireLogin,
  requireRole(["ban_can_su"]),
  sendClassPeriodSummary("year", (req) => normalizeYearKey(req.params.yearKey)),
)

router.get(
  "/gvcn/period-tree",
  requireLogin,
  requireRole(["gvcn"]),
  sendClassPeriodTree,
)

router.get(
  "/gvcn/month/:monthKey/summary",
  requireLogin,
  requireRole(["gvcn"]),
  sendClassPeriodSummary("month", (req) => normalizeMonthKey(req.params.monthKey)),
)

router.get(
  "/gvcn/semester/:semesterKey/summary",
  requireLogin,
  requireRole(["gvcn"]),
  sendClassPeriodSummary("semester", (req) => normalizeSemesterKey(req.params.semesterKey)),
)

router.get(
  "/gvcn/year/:yearKey/summary",
  requireLogin,
  requireRole(["gvcn"]),
  sendClassPeriodSummary("year", (req) => normalizeYearKey(req.params.yearKey)),
)

/*
BAN CAN SU: my incoming sessions (sessions where my class is duty_class) in current week
*/
router.get(
  banCanSuPaths("/ban_can_su/week"),
  requireLogin,
  requireRole(["ban_can_su"]),
  (req, res) => {
    const today = time.today()
    const dutyClass = req.session.user?.class_name
    if (!dutyClass) return res.status(400).json({ error: "Missing class" })

    getWeekForDate(today, (err, week) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!week) return res.status(400).json({ error: "No active week" })

      isWeekClosed(week.id, (err, closed) => {
        if (!err && !closed && !isSunday(today)) {
          ensureDailySessionsForDate({ weekId: week.id, date: today }, () => { })
        }
      })

      aggregateSessions(
        "WHERE s.week_id=? AND s.duty_class=?",
        [week.id, dutyClass],
        (err, rows) => {
          if (err) return res.status(500).json({ error: err.message })
          withBaseScore((baseErr, baseScore) => {
            if (baseErr) return res.status(500).json({ error: baseErr.message })
            res.json({ week, sessions: rows || [], base_points: baseScore })
          })
        })
    })
  },
)

/*
BAN CAN SU: list all weeks (for selection)
*/
router.get(
  banCanSuPaths("/ban_can_su/weeks"),
  requireLogin,
  requireRole(["ban_can_su"]),
  (req, res) => {
    db.all(
      `
        SELECT w.id, w.week_number, w.start_date, w.end_date, w.start_datetime, w.end_datetime, w.status, c.closed_at
        FROM schedule_weeks w
        LEFT JOIN week_closings c
          ON c.week_id = w.id
        ORDER BY w.week_number DESC
      `,
      [],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message })
        res.json({ weeks: rows || [] })
      },
    )
  },
)

/*
BAN CAN SU: sessions for a specific week (my class as duty_class)
*/
router.get(
  banCanSuPaths("/ban_can_su/week/:weekId"),
  requireLogin,
  requireRole(["ban_can_su"]),
  (req, res) => {
    const weekId = Number(req.params.weekId)
    const dutyClass = req.session.user?.class_name
    if (!weekId) return res.status(400).json({ error: "Invalid week" })
    if (!dutyClass) return res.status(400).json({ error: "Missing class" })

    db.get(
      `SELECT * FROM schedule_weeks WHERE id=? LIMIT 1`,
      [weekId],
      (err, week) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!week) return res.status(404).json({ error: "Week not found" })

        const today = time.today()
        const isCurrentWeek = isWeekCurrent(week)

        isWeekClosed(week.id, (err, closed) => {
          if (!err && !closed && isCurrentWeek && !isSunday(today)) {
            ensureDailySessionsForDate({ weekId: week.id, date: today }, () => { })
          }

          aggregateSessions(
            "WHERE s.week_id=? AND s.duty_class=?",
            [week.id, dutyClass],
            (err, rows) => {
              if (err) return res.status(500).json({ error: err.message })
              withBaseScore((baseErr, baseScore) => {
                if (baseErr) return res.status(500).json({ error: baseErr.message })
                res.json({ week, sessions: rows || [], base_points: baseScore })
              })
            },
          )
        })
      },
    )
  },
)

/*
BAN CAN SU: view incoming session detail (current week)
*/
router.get(
  banCanSuPaths("/ban_can_su/session/:id"),
  requireLogin,
  requireRole(["ban_can_su"]),
  (req, res) => {
    const id = req.params.id
    const dutyClass = req.session.user?.class_name
    if (!dutyClass) return res.status(400).json({ error: "Missing class" })

    db.get(
      `
        SELECT
          s.*,
          COALESCE(b.points, 0) as bonus_points,
          b.min_score as bonus_min_score,
          b.source as bonus_source,
          ds.photo_path as signature_photo_path,
          ds.signature_svg,
          ds.signature_width,
          ds.signature_height,
          COALESCE(ds.confirmation_method, CASE WHEN ds.photo_path IS NOT NULL THEN 'legacy_photo' WHEN EXISTS (SELECT 1 FROM duty_revision_logs log WHERE log.session_id = s.id AND log.action = 'sign:admin') THEN 'admin_override' ELSE 'legacy_unknown' END) as confirmation_method,
          ds.signed_at as signature_signed_at
        FROM duty_sessions s
        LEFT JOIN daily_bonus b
          ON b.week_id = s.week_id
         AND b.date = s.date
         AND b.class_name = s.duty_class
        ${latestSignatureJoin("ds")}
        WHERE s.id=?
          AND s.duty_class=?
        LIMIT 1
      `,
      [id, dutyClass],
      (err, session) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!session) return res.status(404).json({ error: "Session not found" })

        db.get(
          `SELECT id,week_number,start_date,end_date,start_datetime,end_datetime,status FROM schedule_weeks WHERE id=? LIMIT 1`,
          [session.week_id],
          (err, week) => {
            if (err) return res.status(500).json({ error: err.message })

            db.all(
              `
                SELECT v.id,v.rule_id,v.quantity,v.note,
                       ${exemptedViolationQuantitySql("v")} AS exempted_quantity,
                       ${effectiveViolationQuantitySql("v")} AS effective_quantity,
                       r.category,r.name,COALESCE(v.score_delta_snapshot, r.score_delta) AS score_delta
                FROM duty_violations v
                LEFT JOIN rules r
                  ON r.id=v.rule_id
                WHERE v.session_id=?
                ORDER BY v.id DESC
              `,
              [id],
              (err, violations) => {
                if (err) return res.status(500).json({ error: err.message })
                res.json({ session, week: week || null, violations: violations || [] })
              },
            )
          },
        )
      },
    )
  },
)

/*
BAN CAN SU: get duty sessions by red_class
*/
router.get(
  "/sessions",
  requireLogin,
  requireRole(["admin", "co_do", "ban_can_su", "gvcn"]),
  (req, res) => {

    const redClass = req.query.red_class

    let whereSql = "WHERE 1=1"
    let params = []

    const user = req.session.user
    if (user.role === "co_do") {
      whereSql += ` AND (s.red_class=? OR EXISTS (
        SELECT 1 FROM schedule_weeks w
        CROSS JOIN LATERAL schedule_assignments_for_date(w.id, LEAST(GREATEST(?, w.start_date), w.end_date)) a
        WHERE w.id=s.week_id AND a.red_class=? AND a.duty_class=s.duty_class
      ))`
      params.push(user.class_name, time.today(), user.class_name)
    } else if (user.role !== "admin") {
      whereSql += " AND s.duty_class=?"
      params.push(user.class_name)
    }

    if (redClass) {
      whereSql += " AND s.red_class=?"
      params.push(redClass)
    }

    aggregateSessions(
      whereSql,
      params,
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message })
        res.json(rows || [])
      }
    )

  }
)

/*
GVCN: list all weeks (for selection)
*/
router.get(
  "/gvcn/weeks",
  requireLogin,
  requireRole(["gvcn"]),
  (req, res) => {
    db.all(
      `
        SELECT w.id, w.week_number, w.start_date, w.end_date, w.start_datetime, w.end_datetime, w.status, c.closed_at
        FROM schedule_weeks w
        LEFT JOIN week_closings c
          ON c.week_id = w.id
        ORDER BY w.week_number DESC
      `,
      [],
      (err, rows) => {
        if (err) return res.status(500).json({ error: err.message })
        res.json({ weeks: rows || [] })
      },
    )
  },
)

/*
GVCN: sessions for a specific week (my class as duty_class)
*/
router.get(
  "/gvcn/week/:weekId",
  requireLogin,
  requireRole(["gvcn"]),
  (req, res) => {
    const weekId = Number(req.params.weekId)
    const dutyClass = req.session.user?.class_name
    if (!weekId) return res.status(400).json({ error: "Invalid week" })
    if (!dutyClass) return res.status(400).json({ error: "Missing class" })

    db.get(
      `SELECT * FROM schedule_weeks WHERE id=? LIMIT 1`,
      [weekId],
      (err, week) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!week) return res.status(404).json({ error: "Week not found" })

        const today = time.today()
        const isCurrentWeek = isWeekCurrent(week)

        isWeekClosed(week.id, (err, closed) => {
          if (!err && !closed && isCurrentWeek && !isSunday(today)) {
            ensureDailySessionsForDate({ weekId: week.id, date: today }, () => { })
          }

          aggregateSessions(
            "WHERE s.week_id=? AND s.duty_class=?",
            [week.id, dutyClass],
            (err, rows) => {
              if (err) return res.status(500).json({ error: err.message })
              withBaseScore((baseErr, baseScore) => {
                if (baseErr) return res.status(500).json({ error: baseErr.message })
                res.json({ week, sessions: rows || [], base_points: baseScore })
              })
            },
          )
        })
      },
    )
  },
)

/*
GVCN: view session detail (any week, my class)
*/
router.get(
  "/gvcn/session/:id",
  requireLogin,
  requireRole(["gvcn"]),
  (req, res) => {
    const id = req.params.id
    const dutyClass = req.session.user?.class_name
    if (!dutyClass) return res.status(400).json({ error: "Missing class" })

    db.get(
      `
        SELECT
          s.*,
          w.week_number,
          w.start_date,
          w.end_date,
          COALESCE(b.points, 0) as bonus_points,
          b.min_score as bonus_min_score,
          b.source as bonus_source,
          ds.photo_path as signature_photo_path,
          ds.signature_svg,
          ds.signature_width,
          ds.signature_height,
          COALESCE(ds.confirmation_method, CASE WHEN ds.photo_path IS NOT NULL THEN 'legacy_photo' WHEN EXISTS (SELECT 1 FROM duty_revision_logs log WHERE log.session_id = s.id AND log.action = 'sign:admin') THEN 'admin_override' ELSE 'legacy_unknown' END) as confirmation_method,
          ds.signed_at as signature_signed_at
        FROM duty_sessions s
        JOIN schedule_weeks w
          ON w.id = s.week_id
        LEFT JOIN daily_bonus b
          ON b.week_id = s.week_id
         AND b.date = s.date
         AND b.class_name = s.duty_class
        ${latestSignatureJoin("ds")}
        WHERE s.id=?
          AND s.duty_class=?
        LIMIT 1
      `,
      [id, dutyClass],
      (err, session) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!session) return res.status(404).json({ error: "Session not found" })

        db.all(
          `
            SELECT v.id,v.rule_id,v.quantity,v.note,
                   ${exemptedViolationQuantitySql("v")} AS exempted_quantity,
                   ${effectiveViolationQuantitySql("v")} AS effective_quantity,
                   r.category,r.name,COALESCE(v.score_delta_snapshot, r.score_delta) AS score_delta
            FROM duty_violations v
            LEFT JOIN rules r
              ON r.id=v.rule_id
            WHERE v.session_id=?
            ORDER BY v.id DESC
          `,
          [id],
          (err, violations) => {
            if (err) return res.status(500).json({ error: err.message })
            res.json({
              session,
              week: {
                id: session.week_id,
                week_number: session.week_number,
                start_date: session.start_date,
                end_date: session.end_date,
              },
              violations: violations || [],
            })
          },
        )
      },
    )
  },
)

/*
GVCN: week ranking (only meaningful when week closed)
*/
router.get(
  "/gvcn/week/:weekId/summary",
  requireLogin,
  requireRole(["gvcn"]),
  (req, res) => {
    const weekId = Number(req.params.weekId)
    const className = req.session.user?.class_name
    if (!weekId) return res.status(400).json({ error: "Invalid week" })
    if (!className) return res.status(400).json({ error: "Missing class" })

    loadComputedWeekSummary(weekId, (err, result) => {
      if (err) return res.status(err.status || 500).json({ error: err.message })
      const payload = buildClassPeriodPayload({
        periodType: "week",
        key: String(weekId),
        meta: { closed_at: result.closed_at, week_ids: [weekId] },
        scoresByGrade: result.scores_by_grade,
        className,
      })
      res.json({
        week: result.week,
        closed_at: result.closed_at,
        scores: result.scores || [],
        ...payload,
      })
    })
  },
)

module.exports = router

