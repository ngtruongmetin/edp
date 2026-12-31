const express = require("express")
const bcrypt = require("bcrypt")
const fs = require("fs")
const path = require("path")
const db = require("../../db")
const { all, get, run, withTransaction, mapDatabaseError } = require("../../utils/dbp")
const { generationFenceRequestContext } = require("../../utils/schoolYearGenerationFence")

const requireLogin = require("../../middleware/requireLogin")
const requireRole = require("../../middleware/requireRole")
const SystemSettingService = require("../system-settings/service")
const { DUTY_EVIDENCE_DIRECTORY, DUTY_SIGNATURE_DIRECTORY } = require("../duty/dutyFiles")

const time = require("../../utils/time")
const {
  WEEK_STATUSES,
  normalizeDateTime,
  datePart,
  syncWeekStatus,
  syncAllWeekStatuses,
} = require("../../utils/weekState")

const router = express.Router()
router.use(generationFenceRequestContext)
router.use((req, res, next) => {
  syncAllWeekStatuses((error) => next(error || undefined))
})
function convertDate(input){

  if(!input) return null

  const parts = input.split("/")

  if(parts.length !== 3) return null

  const day = parts[0].padStart(2,"0")
  const month = parts[1].padStart(2,"0")
  const year = parts[2]

  return `${year}-${month}-${day}`

}

function normalizeDate(input){
  if(!input) return null
  if(/^\d{4}-\d{2}-\d{2}$/.test(input)) return input
  if(String(input).includes("/")) return convertDate(String(input))
  return null
}

function normalizeWeekTimes({ start_date, end_date, start_datetime, end_datetime }) {
  const startDate = normalizeDate(start_date) || datePart(normalizeDateTime(start_datetime))
  const endDate = normalizeDate(end_date) || datePart(normalizeDateTime(end_datetime))
  const startDateTime = normalizeDateTime(start_datetime, startDate, "00:00:00")
  const endDateTime = normalizeDateTime(end_datetime, endDate, "23:59:59")
  return { startDate, endDate, startDateTime, endDateTime }
}

function isPositiveInteger(value) {
  const number = Number(value)
  return Number.isInteger(number) && number > 0
}

function weekSelectSql() {
  return `
    SELECT
      w.*,
      m.id as month_id,
      m.month_number,
      m.month_key,
      m.name as month_name,
      s.id as semester_id,
      s.semester_number,
      s.name as semester_name,
      y.id as school_year_id,
      y.name as school_year_name
    FROM schedule_weeks w
    JOIN months m
      ON m.id = w.month_id
    JOIN semesters s
      ON s.id = m.semester_id
    JOIN school_years y
      ON y.id = s.school_year_id
  `
}

function parseSchoolYearName(input) {
  const name = String(input || "").trim().replace("–", "-")
  const match = name.match(/^(\d{4})-(\d{4})$/)
  if (!match) return null

  const startYear = Number(match[1])
  const endYear = Number(match[2])
  if (endYear !== startYear + 1) return null

  return { name, startYear, endYear }
}

async function getActiveSchoolYear() {
  const configuredName = await SystemSettingService.get("school_year", "2026-2027")
  const parsed = parseSchoolYearName(configuredName) || parseSchoolYearName("2026-2027")

  const out = await run(
    `
      INSERT INTO school_years (name, start_year, end_year, created_at)
      VALUES(?,?,?,?)
      ON CONFLICT (name) DO UPDATE
      SET start_year = EXCLUDED.start_year,
          end_year = EXCLUDED.end_year
    `,
    [parsed.name, parsed.startYear, parsed.endYear, time.now()],
  )

  const id = out.lastID
  if (id) return { id, name: parsed.name, start_year: parsed.startYear, end_year: parsed.endYear }

  return get(
    `
      SELECT id, name, start_year, end_year
      FROM school_years
      WHERE name=?
      LIMIT 1
    `,
    [parsed.name],
  )
}

function getSchoolYearById(schoolYearId) {
  return get(
    `
      SELECT id, name, start_year, end_year
      FROM school_years
      WHERE id=?
      LIMIT 1
    `,
    [schoolYearId],
  )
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
  return romanByNumber[Number(number)] || null
}

function semesterName(number) {
  const roman = romanNumeral(number)
  return roman ? `Học kỳ ${roman}` : null
}

function normalizeMonthKey(input) {
  const monthKey = String(input || "").trim()
  const match = monthKey.match(/^(\d{2})\/(\d{4})$/)
  if (!match) return null

  const monthNumber = Number(match[1])
  if (monthNumber < 1 || monthNumber > 12) return null

  return {
    monthKey,
    monthNumber,
  }
}

function hasRow(row) {
  return row && Number(row.count || row.cnt || 0) > 0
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

function createLockError(message) {
  const error = new Error(message)
  error.status = 403
  return error
}

async function assertSemesterUnlocked(semesterId) {
  const row = await get(
    `
      SELECT
        s.id,
        ss.closed_at as semester_closed_at,
        ys.closed_at as year_closed_at
      FROM semesters s
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN semester_summaries ss
        ON ss.semester_key = (y.name || '-HK' || s.semester_number)
      LEFT JOIN year_summaries ys
        ON ys.year_key = y.name
      WHERE s.id=?
      LIMIT 1
    `,
    [semesterId],
  )
  if (!row) throw createLockError("Semester not found")
  if (row.year_closed_at) throw createLockError("Year closed")
  if (row.semester_closed_at) throw createLockError("Semester closed")
}

async function assertMonthUnlocked(monthId) {
  const row = await get(
    `
      SELECT
        m.id,
        ms.closed_at as month_closed_at,
        ss.closed_at as semester_closed_at,
        ys.closed_at as year_closed_at
      FROM months m
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN month_summaries ms
        ON ms.month_key = m.month_key
      LEFT JOIN semester_summaries ss
        ON ss.semester_key = (y.name || '-HK' || s.semester_number)
      LEFT JOIN year_summaries ys
        ON ys.year_key = y.name
      WHERE m.id=?
      LIMIT 1
    `,
    [monthId],
  )
  if (!row) throw createLockError("Month not found")
  if (row.year_closed_at) throw createLockError("Year closed")
  if (row.semester_closed_at) throw createLockError("Semester closed")
  if (row.month_closed_at) throw createLockError("Month closed")
}

async function assertWeekUnlocked(weekId) {
  const row = await get(
    `
      SELECT
        w.id,
        wc.closed_at as week_closed_at,
        ms.closed_at as month_closed_at,
        ss.closed_at as semester_closed_at,
        ys.closed_at as year_closed_at
      FROM schedule_weeks w
      JOIN months m
        ON m.id = w.month_id
      JOIN semesters s
        ON s.id = m.semester_id
      JOIN school_years y
        ON y.id = s.school_year_id
      LEFT JOIN week_closings wc
        ON wc.week_id = w.id
      LEFT JOIN month_summaries ms
        ON ms.month_key = m.month_key
      LEFT JOIN semester_summaries ss
        ON ss.semester_key = (y.name || '-HK' || s.semester_number)
      LEFT JOIN year_summaries ys
        ON ys.year_key = y.name
      WHERE w.id=?
      LIMIT 1
    `,
    [weekId],
  )
  if (!row) throw createLockError("Week not found")
  if (row.year_closed_at) throw createLockError("Year closed")
  if (row.semester_closed_at) throw createLockError("Semester closed")
  if (row.month_closed_at) throw createLockError("Month closed")
  if (row.week_closed_at) throw createLockError("Week closed")
}

/*
PUBLIC CURRENT WEEK
*/
router.get("/",(req,res)=>{

  const now = time.now()

  db.get(`
    ${weekSelectSql()}
    WHERE COALESCE(start_datetime, start_date || ' 00:00:00') <= ?
      AND COALESCE(end_datetime, end_date || ' 23:59:59') >= ?
    ORDER BY week_number DESC
    LIMIT 1
  `,[now, now],(err,week)=>{

    if(err) return res.status(500).json({error:err.message})
    if(!week) return res.json({})

    db.all(`
      SELECT red_class,duty_class
      FROM schedule_assignments_for_date(?, ?)
    `,[week.id, time.today()],(err,rows)=>{

      if(err) return res.status(500).json({error:err.message})

      res.json({
        week,
        assignments:rows
      })

    })

  })

})

/*
PUBLIC: ALL WEEKS WITH ASSIGNMENTS
*/
router.get("/all", (req, res) => {
  db.all(
    `
      SELECT weeks.*,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('red_class', initial.red_class, 'duty_class', initial.duty_class) ORDER BY initial.red_class)
          FROM schedule_assignments_for_date(weeks.id, weeks.start_date) initial), '[]'::jsonb) AS initial_assignments,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('effective_date', v.effective_date, 'assignments', v.assignments) ORDER BY v.effective_date, v.id)
          FROM schedule_assignment_versions v WHERE v.week_id=weeks.id), '[]'::jsonb) AS assignment_versions
      FROM (${weekSelectSql()}) weeks
      ORDER BY week_number DESC
    `,
    [],
    (err, weeks) => {
      if (err) return res.status(500).json({ error: err.message })

      if (!weeks || weeks.length === 0) {
        return res.json({ weeks: [] })
      }

      const ids = weeks.map((w) => w.id)
      const placeholders = ids.map(() => "?").join(",")

      db.all(
        `
          SELECT w.id AS week_id, a.red_class, a.duty_class
          FROM schedule_weeks w
          CROSS JOIN LATERAL schedule_assignments_for_date(w.id, LEAST(GREATEST(?, w.start_date), w.end_date)) a
          WHERE w.id IN (${placeholders})
        `,
        [time.today(), ...ids],
        (err2, rows) => {
          if (err2) return res.status(500).json({ error: err2.message })

          const byWeek = new Map()
          rows.forEach((r) => {
            if (!byWeek.has(r.week_id)) byWeek.set(r.week_id, [])
            byWeek.get(r.week_id).push({
              red_class: r.red_class,
              duty_class: r.duty_class,
            })
          })

          const out = weeks.map((w) => ({
            ...w,
            assignments: byWeek.get(w.id) || [],
          }))

          res.json({ weeks: out })
        },
      )
    },
  )
})



/*
GET ALL WEEKS
*/
router.get("/admin",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  syncAllWeekStatuses((syncErr) => {
    if (syncErr) return res.status(500).json({ error: syncErr.message })
    db.all(`
      ${weekSelectSql()}
      ORDER BY week_number DESC
    `,[],(err,rows)=>{

      if(err) return res.status(500).json({error:err.message})

      res.json(rows)

    })
  })

})



/*
GET WEEK DETAIL
*/
router.get("/week/:id",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  const id = req.params.id

  db.get(`
    ${weekSelectSql()}
    WHERE w.id=?
  `,[id],(err,week)=>{

    if(err) return res.status(500).json({error:err.message})
    if(!week){
      return res.status(404).json({error:"Week not found"})
    }

    db.all(`
      SELECT red_class,duty_class
      FROM schedule_assignments_for_date(?, ?)
    `,[id, week.end_date],(err,rows)=>{

      if(err) return res.status(500).json({error:err.message})
      db.all(`SELECT effective_date, previous_assignments, assignments, actor, created_at FROM schedule_assignment_versions WHERE week_id=? ORDER BY id DESC`, [id], (historyErr, history) => {
        if (historyErr) return res.status(500).json({error: historyErr.message})
        res.json({ week, assignments: rows, history: history || [] })
      })

    })

  })

})



/*
CREATE WEEK
*/
router.post("/create-week",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  const {week_number,start_date,end_date,start_datetime,end_datetime,month_id} = req.body
  const times = normalizeWeekTimes({ start_date, end_date, start_datetime, end_datetime })
  const start = times.startDate
  const end = times.endDate
  const monthId = Number(month_id)
  const weekNumber = Number(week_number)

  if(!Number.isInteger(weekNumber) || weekNumber <= 0 || !start || !end || !times.startDateTime || !times.endDateTime || !monthId){
    return res.status(400).json({error:"Invalid date"})
  }
  if(times.startDateTime >= times.endDateTime){
    return res.status(400).json({error:"Start date must be before end date"})
  }

  ;(async () => {
    try {
      await assertMonthUnlocked(monthId)
      const { week_id: newWeekId } = await withTransaction(async () => {
        const ins = await run(
          `
          INSERT INTO schedule_weeks
          (month_id,week_number,start_date,end_date,start_datetime,end_datetime,status,created_at)
          VALUES(?,?,?,?,?,?,?,?)
        `,
          [monthId, weekNumber, start, end, times.startDateTime, times.endDateTime, WEEK_STATUSES.NOT_SUMMARIZED, time.now()],
        )

        const newWeekId = ins.lastID

        // Copy assignments from last week, but only keep rows referencing existing classes
        // (fresh FK enforcement would otherwise reject old/orphan assignments).
        const lastWeek = await get(
          `
          SELECT id, end_date
          FROM schedule_weeks
          WHERE id < ?
          ORDER BY id DESC
          LIMIT 1
        `,
          [newWeekId],
        )

        if (lastWeek?.id) {
          const rows = await all(
            `
            SELECT sa.red_class, sa.duty_class
            FROM schedule_assignments_for_date(?, ?) sa
            JOIN classes cr ON cr.name = sa.red_class
            JOIN classes cd ON cd.name = sa.duty_class
          `,
            [lastWeek.id, lastWeek.end_date],
          )

          for (const r of rows) {
            await run(
              `
              INSERT INTO schedule_assignments
              (week_id,red_class,duty_class)
              VALUES(?,?,?)
            `,
              [newWeekId, r.red_class, r.duty_class],
            )
          }
        }

        return { week_id: newWeekId }
      })

      res.json({ week_id: newWeekId })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  })()

})

/*
UPDATE WEEK (dates)
*/
router.post(
  "/update-week",
  requireLogin,
  requireRole(["admin"]),
  (req,res)=>{

    const { week_id, start_date, end_date, start_datetime, end_datetime, month_id, week_number } = req.body
    const times = normalizeWeekTimes({ start_date, end_date, start_datetime, end_datetime })
    const start = times.startDate
    const end = times.endDate
    const monthId = month_id ? Number(month_id) : null
    const weekNumber =
      week_number === undefined || week_number === null || week_number === ""
        ? null
        : Number(week_number)

    if(!week_id || !start || !end || !times.startDateTime || !times.endDateTime){
      return res.status(400).json({error:"Invalid date"})
    }
    if(times.startDateTime >= times.endDateTime){
      return res.status(400).json({error:"Start date must be before end date"})
    }
    if(weekNumber !== null && (!Number.isInteger(weekNumber) || weekNumber <= 0)){
      return res.status(400).json({error:"Invalid week_number"})
    }

    ;(async () => {
      try {
        await withTransaction(async () => {
          // Use the same row lock as assignment changes. Validation and the
          // update must see one consistent history, including concurrent saves.
          const current = await get(`SELECT start_date, end_date, start_datetime, end_datetime FROM schedule_weeks WHERE id=? FOR UPDATE`, [week_id])
          await assertWeekUnlocked(week_id)
          if (monthId) await assertMonthUnlocked(monthId)
          if (current && (current.start_date !== start || current.end_date !== end ||
            (current.start_datetime || `${current.start_date} 00:00:00`) !== times.startDateTime ||
            (current.end_datetime || `${current.end_date} 23:59:59`) !== times.endDateTime)) {
            const history = await get(`SELECT 1 AS found WHERE EXISTS (SELECT 1 FROM duty_sessions WHERE week_id=?) OR EXISTS (SELECT 1 FROM schedule_assignment_versions WHERE week_id=?)`, [week_id, week_id])
            if (history) {
              const error = new Error("Không thể đổi ngày của tuần đã có phiếu hoặc lịch sử phân công.")
              error.status = 409
              throw error
            }
          }
          if (monthId) {
            await run(
              `
                UPDATE schedule_weeks
                SET month_id=?,
                    week_number=COALESCE(?, week_number),
                    start_date=?,
                    end_date=?,
                    start_datetime=?,
                    end_datetime=?
                WHERE id=?
              `,
              [monthId, weekNumber, start, end, times.startDateTime, times.endDateTime, week_id],
            )
          } else {
            await run(
              `
                UPDATE schedule_weeks
                SET week_number=COALESCE(?, week_number),
                    start_date=?,
                    end_date=?,
                    start_datetime=?,
                    end_datetime=?
                WHERE id=?
              `,
              [weekNumber, start, end, times.startDateTime, times.endDateTime, week_id],
            )
          }
        })

        const syncedWeek = await new Promise((resolve, reject) => {
          syncWeekStatus(week_id, (syncError, week) => {
            if (syncError) return reject(syncError)
            resolve(week)
          })
        })

        res.json({ success: true, status: syncedWeek?.status || WEEK_STATUSES.NOT_SUMMARIZED })
      } catch (err) {
        const out = mapDatabaseError(err, err.message)
        res.status(out.status).json({ error: out.error })
      }
    })()

  }
)



/*
DELETE WEEK
*/
router.delete("/week/:id",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  const id = Number(req.params.id)
  const adminPassword = String(req.body?.admin_password || "")
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: "Invalid week" })

  ;(async () => {
    try {
      const out = await withTransaction(async () => {
        const week = await get(`SELECT id FROM schedule_weeks WHERE id=? FOR UPDATE`, [id])
        if (!week) {
          const error = new Error("Week not found")
          error.status = 404
          throw error
        }
        await assertWeekUnlocked(id)
        const hasSessions = await get(`SELECT 1 AS found FROM duty_sessions WHERE week_id=? LIMIT 1`, [id])
        if (hasSessions && !adminPassword) {
          const error = new Error("Week has duty sessions")
          error.status = 409
          error.code = "WEEK_HAS_SESSIONS"
          throw error
        }
        if (hasSessions) {
          const username = req.session.user?.username
          const admin = username ? await get(`SELECT password FROM admins WHERE username=? LIMIT 1`, [username]) : null
          if (!admin) {
            const error = new Error("Not authenticated")
            error.status = 401
            throw error
          }
          if (!(await bcrypt.compare(adminPassword, String(admin.password || "")))) {
            const error = new Error("Invalid password")
            error.status = 403
            throw error
          }
        }
        const history = await get(`SELECT 1 AS found FROM schedule_assignment_versions WHERE week_id=? LIMIT 1`, [id])
        if (history) {
          const error = new Error("Không thể xóa tuần đã có phiếu hoặc lịch sử phân công.")
          error.status = 409
          throw error
        }
        const files = await all(
          `SELECT image.file_path, 'evidence' AS file_type
           FROM duty_evidence_images image
           JOIN duty_sessions session ON session.id = image.session_id
           WHERE session.week_id = ?
           UNION ALL
           SELECT signature.photo_path AS file_path, 'signature' AS file_type
           FROM duty_signatures signature
           JOIN duty_sessions session ON session.id = signature.session_id
           WHERE session.week_id = ? AND signature.photo_path IS NOT NULL`,
          [id, id],
        )
        await run(
          `DELETE FROM absence_exemption_logs
           WHERE duty_session_id IN (SELECT id FROM duty_sessions WHERE week_id=?)
              OR duty_violation_id IN (
                SELECT violation.id FROM duty_violations violation
                JOIN duty_sessions session ON session.id = violation.session_id
                WHERE session.week_id=?
              )`,
          [id, id],
        )
        const deleted = await run("DELETE FROM schedule_weeks WHERE id=?", [id])
        return { changes: deleted.changes, files }
      })
      for (const file of out.files) {
        const directory = file.file_type === "signature" ? DUTY_SIGNATURE_DIRECTORY : DUTY_EVIDENCE_DIRECTORY
        try {
          await fs.promises.rm(path.join(directory, path.basename(String(file.file_path))), { force: true })
        } catch (error) {
          console.error("[schedule/delete-week] failed to remove duty file", error)
        }
      }
      res.json({ success: true, deleted: out.changes })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error, ...(err.code === "WEEK_HAS_SESSIONS" ? { code: err.code } : {}) })
    }
  })()

})



/*
SAVE SCHEDULE
*/
router.post("/save",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  const {week_id,assignments,expected_assignments} = req.body

  if(!week_id || !Array.isArray(assignments)){
    return res.status(400).json({error:"Invalid request"})
  }

  ;(async () => {
    try {
      await assertWeekUnlocked(week_id)
      const effectiveDate = await withTransaction(async () => {
        const fail = (message, status = 400) => { const error = new Error(message); error.status = status; throw error }
        const week = await get(`SELECT id, start_date, end_date, status FROM schedule_weeks WHERE id=? FOR UPDATE`, [week_id])
        if (!week) fail("Không tìm thấy tuần trực.", 404)
        if (week.status === WEEK_STATUSES.SUMMARIZED) fail("Tuần đã khóa.", 403)
        await assertWeekUnlocked(week_id)
        const today = time.today()
        const effectiveDate = today < week.start_date ? week.start_date : today
        if (effectiveDate > week.end_date) fail("Không còn ngày trong tuần để áp dụng phân công mới.", 409)
        if (assignments.some((a) => !a || typeof a.red_class !== "string" || !a.red_class.trim() || typeof a.duty_class !== "string")) fail("Dữ liệu phân công không hợp lệ.")
        const normalized = assignments.map((a) => ({ red_class: a.red_class.trim(), duty_class: a.duty_class.trim() })).filter((a) => a.duty_class)
        const reds = new Set(), duties = new Set()
        for (const a of normalized) {
          if (!a.red_class || !a.duty_class || a.red_class === a.duty_class || reds.has(a.red_class) || duties.has(a.duty_class)) fail("Phân công không hợp lệ: mỗi lớp chỉ được phân công một lần và không tự trực lớp mình.")
          reds.add(a.red_class); duties.add(a.duty_class)
        }
        const classes = await all(`SELECT name, is_active FROM classes ORDER BY id FOR SHARE`)
        const activeNames = new Set(classes.filter((c) => Number(c.is_active) === 1).map((c) => c.name))
        const existing = await all(`SELECT red_class, duty_class FROM schedule_assignments_for_date(?, ?)`, [week_id, effectiveDate])
        const latestAssignments = await all(`SELECT red_class, duty_class FROM schedule_assignments_for_date(?, ?)`, [week_id, week.end_date])
        const keys = (items) => items.map((a) => JSON.stringify([a.red_class, a.duty_class])).sort()
        const existingKeys = new Set(keys(existing))
        if (normalized.some((a) => (!activeNames.has(a.red_class) || !activeNames.has(a.duty_class)) && !existingKeys.has(JSON.stringify([a.red_class, a.duty_class])))) fail("Phân công mới chứa lớp không tồn tại hoặc đã ngừng hoạt động.")
        if (expected_assignments !== undefined) {
          if (!Array.isArray(expected_assignments) || expected_assignments.some((item) => !item || typeof item.red_class !== "string" || typeof item.duty_class !== "string")) fail("Dữ liệu phân công ban đầu không hợp lệ.")
          if (JSON.stringify(keys(latestAssignments)) !== JSON.stringify(keys(expected_assignments))) fail("Lịch đã được thay đổi bởi người khác. Hãy tải lại tuần trước khi lưu.", 409)
        }
        const pendingVersions = await get(`SELECT 1 AS found FROM schedule_assignment_versions WHERE week_id=? AND effective_date>? LIMIT 1`, [week_id, effectiveDate])
        if (JSON.stringify(keys(existing)) === JSON.stringify(keys(normalized)) && !pendingVersions) return null
        const sessions = await all(`SELECT red_class, duty_class FROM duty_sessions WHERE week_id=? AND date>=?`, [week_id, effectiveDate])
        const dutyByRedClass = new Map(normalized.map((assignment) => [assignment.red_class, assignment.duty_class]))
        if (sessions.some((session) => dutyByRedClass.get(session.red_class) !== session.duty_class)) {
          fail("Đã có phiếu từ ngày áp dụng không khớp với phân công mới; không thể đổi lịch tự động.", 409)
        }
        await run(`UPDATE schedule_assignment_versions SET effective_date=? WHERE week_id=? AND effective_date>?`, [effectiveDate, week_id, effectiveDate])
        await run(`INSERT INTO schedule_assignment_versions (week_id, effective_date, assignments, previous_assignments, actor, created_at) VALUES (?, ?, ?::jsonb, ?::jsonb, ?, ?)`,
          [week_id, effectiveDate, JSON.stringify(normalized), JSON.stringify(existing), req.session.user?.username || "admin", time.now()])
        return effectiveDate
      })

      res.json({ success: true, effective_date: effectiveDate })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  })()

})

router.get(
  "/admin/time",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    try {
      const activeSchoolYear = await getActiveSchoolYear()
      const schoolYears = await all(
        `
          SELECT id, name, start_year, end_year, created_at
          FROM school_years
          WHERE id=?
          ORDER BY start_year DESC
        `,
        [activeSchoolYear.id],
      )
      const semesters = await all(
        `
          SELECT s.id, s.school_year_id, s.semester_number, s.name, s.created_at, y.name as school_year_name
          FROM semesters s
          JOIN school_years y
            ON y.id = s.school_year_id
          WHERE s.school_year_id=?
          ORDER BY y.start_year DESC, s.semester_number ASC
        `,
        [activeSchoolYear.id],
      )
      const months = await all(
        `
          SELECT
            m.id,
            m.semester_id,
            m.month_number,
            m.month_key,
            m.name,
            m.created_at,
            s.semester_number,
            s.name as semester_name,
            y.id as school_year_id,
            y.name as school_year_name
          FROM months m
          JOIN semesters s
            ON s.id = m.semester_id
          JOIN school_years y
            ON y.id = s.school_year_id
          WHERE s.school_year_id=?
          ORDER BY y.start_year DESC, s.semester_number ASC, ${monthOrderSql("m")} ASC, m.id ASC
        `,
        [activeSchoolYear.id],
      )

      res.json({ school_years: schoolYears || [], semesters: semesters || [], months: months || [] })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  },
)

router.post(
  "/admin/school-years",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const parsed = parseSchoolYearName(req.body.name)
    if (!parsed) return res.status(400).json({ error: "Năm học phải có dạng yyyy-yyyy" })

    try {
      const out = await run(
        `
          INSERT INTO school_years (name, start_year, end_year, created_at)
          VALUES(?,?,?,?)
        `,
        [parsed.name, parsed.startYear, parsed.endYear, time.now()],
      )
      res.json({ id: out.lastID, name: parsed.name })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  },
)

router.post(
  "/admin/semesters",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const semesterNumber = Number(req.body.semester_number)
    if (!Number.isInteger(semesterNumber) || semesterNumber < 1 || semesterNumber > 9) {
      return res.status(400).json({ error: "Dữ liệu học kỳ không hợp lệ" })
    }

    try {
      const schoolYear = req.body.school_year_id
        ? await getSchoolYearById(Number(req.body.school_year_id))
        : await getActiveSchoolYear()
      if (!schoolYear) return res.status(404).json({ error: "Năm học không tồn tại" })

      const out = await run(
        `
          INSERT INTO semesters (school_year_id, semester_number, name, created_at)
          VALUES(?,?,?,?)
        `,
        [schoolYear.id, semesterNumber, semesterName(semesterNumber), time.now()],
      )
      res.json({ id: out.lastID })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  },
)

router.put(
  "/admin/semesters/:id",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const semesterId = Number(req.params.id)
    const semesterNumber = Number(req.body.semester_number)

    if (!isPositiveInteger(semesterId) || !Number.isInteger(semesterNumber) || semesterNumber < 1 || semesterNumber > 9) {
      return res.status(400).json({ error: "Dữ liệu học kỳ không hợp lệ" })
    }

    try {
      await assertSemesterUnlocked(semesterId)
      const out = await run(
        `
          UPDATE semesters
          SET semester_number=?, name=?
          WHERE id=?
        `,
        [semesterNumber, semesterName(semesterNumber), semesterId],
      )

      if (!out.changes) return res.status(404).json({ error: "Học kỳ không tồn tại" })
      res.json({ success: true, id: semesterId, semester_number: semesterNumber, name: semesterName(semesterNumber) })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  },
)

router.delete(
  "/admin/semesters/:id",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const semesterId = Number(req.params.id)
    if (!isPositiveInteger(semesterId)) return res.status(400).json({ error: "Học kỳ không hợp lệ" })

    try {
      await assertSemesterUnlocked(semesterId)
      const monthCount = await get(
        `
          SELECT COUNT(*)::int as count
          FROM months
          WHERE semester_id=?
        `,
        [semesterId],
      )

      if (hasRow(monthCount)) {
        return res.status(409).json({ error: "Không thể xóa học kỳ vì vẫn còn tháng đang sử dụng" })
      }

      const weekCount = await get(
        `
          SELECT COUNT(*)::int as count
          FROM schedule_weeks w
          JOIN months m
            ON m.id = w.month_id
          WHERE m.semester_id=?
        `,
        [semesterId],
      )

      if (hasRow(weekCount)) {
        return res.status(409).json({ error: "Không thể xóa học kỳ vì vẫn còn tuần đang sử dụng" })
      }

      const out = await run("DELETE FROM semesters WHERE id=?", [semesterId])
      if (!out.changes) return res.status(404).json({ error: "Học kỳ không tồn tại" })
      res.json({ success: true, deleted: out.changes })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  },
)

router.post(
  "/admin/months",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const semesterId = Number(req.body.semester_id)
    const parsedMonth = normalizeMonthKey(req.body.month_key)
    if (!semesterId || !parsedMonth) {
      return res.status(400).json({ error: "Tháng phải đúng định dạng MM/YYYY" })
    }

    try {
      await assertSemesterUnlocked(semesterId)
      const out = await run(
        `
          INSERT INTO months (semester_id, month_number, month_key, name, created_at)
          VALUES(?,?,?,?,?)
        `,
        [
          semesterId,
          parsedMonth.monthNumber,
          parsedMonth.monthKey,
          `Tháng ${parsedMonth.monthNumber}`,
          time.now(),
        ],
      )
      res.json({ id: out.lastID, month_key: parsedMonth.monthKey })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  },
)

router.put(
  "/admin/months/:id",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const monthId = Number(req.params.id)
    const semesterId = req.body.semester_id ? Number(req.body.semester_id) : null
    const parsedMonth = normalizeMonthKey(req.body.month_key)

    if (!isPositiveInteger(monthId) || !parsedMonth) {
      return res.status(400).json({ error: "Dữ liệu tháng không hợp lệ" })
    }

    if (semesterId !== null && !isPositiveInteger(semesterId)) {
      return res.status(400).json({ error: "Học kỳ không hợp lệ" })
    }

    try {
      const current = await get(
        `
          SELECT id, semester_id, month_key
          FROM months
          WHERE id=?
          LIMIT 1
        `,
        [monthId],
      )

      if (!current) return res.status(404).json({ error: "Tháng không tồn tại" })

      await assertMonthUnlocked(monthId)
      if (semesterId !== null) await assertSemesterUnlocked(semesterId)

      await withTransaction(async () => {
        await run(
          `
            UPDATE months
            SET semester_id=COALESCE(?, semester_id),
                month_number=?,
                month_key=?,
                name=?
            WHERE id=?
          `,
          [
            semesterId,
            parsedMonth.monthNumber,
            parsedMonth.monthKey,
            `Tháng ${parsedMonth.monthNumber}`,
            monthId,
          ],
        )

        if (String(current.month_key) !== parsedMonth.monthKey) {
          await run(
            `
              UPDATE month_summaries
              SET month_key=?
              WHERE month_key=?
            `,
            [parsedMonth.monthKey, current.month_key],
          )
          await run(
            `
              UPDATE month_adjustments
              SET month_key=?
              WHERE month_key=?
            `,
            [parsedMonth.monthKey, current.month_key],
          )
          await run(
            `
              UPDATE month_scores
              SET month_key=?
              WHERE month_key=?
            `,
            [parsedMonth.monthKey, current.month_key],
          )
          await run(
            `
              UPDATE semester_summaries
              SET month_keys = REPLACE(month_keys, ?, ?)
              WHERE month_keys LIKE ?
            `,
            [
              `"${current.month_key}"`,
              `"${parsedMonth.monthKey}"`,
              `%"${current.month_key}"%`,
            ],
          )
        }
      })

      res.json({ success: true, id: monthId, month_key: parsedMonth.monthKey })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  },
)

router.delete(
  "/admin/months/:id",
  requireLogin,
  requireRole(["admin"]),
  async (req, res) => {
    const monthId = Number(req.params.id)
    if (!isPositiveInteger(monthId)) return res.status(400).json({ error: "Tháng không hợp lệ" })

    try {
      const current = await get(
        `
          SELECT id, month_key
          FROM months
          WHERE id=?
          LIMIT 1
        `,
        [monthId],
      )
      if (!current) return res.status(404).json({ error: "Tháng không tồn tại" })

      await assertMonthUnlocked(monthId)

      const weekCount = await get(
        `
          SELECT COUNT(*)::int as count
          FROM schedule_weeks
          WHERE month_id=?
        `,
        [monthId],
      )

      if (hasRow(weekCount)) {
        return res.status(409).json({ error: "Không thể xóa tháng vì vẫn còn tuần đang sử dụng" })
      }

      const out = await withTransaction(async () => {
        await run("DELETE FROM month_scores WHERE month_key=?", [current.month_key])
        await run("DELETE FROM month_adjustments WHERE month_key=?", [current.month_key])
        await run("DELETE FROM month_summaries WHERE month_key=?", [current.month_key])
        return run("DELETE FROM months WHERE id=?", [monthId])
      })
      res.json({ success: true, deleted: out.changes })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  },
)



module.exports = router
