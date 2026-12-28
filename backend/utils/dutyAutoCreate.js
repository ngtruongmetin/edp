const db = require("../db")
const { pool } = require("../config/database")
const time = require("./time")
const { syncAllWeekStatuses } = require("./weekState")
const { ensureDailySessionsForDate } = require("../modules/duty/materializer")
const { isSchoolYearReadyForWrites } = require("./schoolYearStartupGate")

function isSunday(dateStr) {
  const dt = new Date(String(dateStr) + "T00:00:00")
  return dt.getDay() === 0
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
    [`${date} 23:59:59`, `${date} 23:59:59`],
    cb,
  )
}

function isWeekClosed(weekId, cb) {
  db.get(
    `SELECT week_id, closed_at FROM week_closings WHERE week_id=? LIMIT 1`,
    [weekId],
    (err, row) => {
      if (err) return cb(err)
      cb(null, !!row, row?.closed_at || null)
    },
  )
}

function msUntilNextMidnightLocal() {
  const now = new Date()
  const next = new Date(now)
  next.setHours(24, 0, 0, 0)
  return Math.max(0, next.getTime() - now.getTime())
}

function runMidnightJob() {
  const today = time.today()
  if (isSunday(today)) return

  getWeekForDate(today, (err, week) => {
    if (err) return console.error("[dutyAutoCreate] getWeekForDate error:", err.message)
    if (!week) return

    isWeekClosed(week.id, (err2, closed) => {
      if (err2) return console.error("[dutyAutoCreate] isWeekClosed error:", err2.message)
      if (closed) return

      ensureDailySessionsForDate({ weekId: week.id, date: today }, (err3, out) => {
        if (err3) return console.error("[dutyAutoCreate] ensureDailySessionsForDate error:", err3.message)
        const created = out?.created || 0
        if (created > 0) {
          console.log(`[dutyAutoCreate] ${today}: created ${created} duty_sessions`)
        }
      })
    })
  })
}

async function startDutyAutoCreateScheduler({ repairOnStart = true } = {}) {
  const lifecycle = await pool.query("SELECT state, maintenance FROM school_year_lifecycle WHERE singleton_id = 1")
  if (!isSchoolYearReadyForWrites(lifecycle.rows[0])) {
    console.log("[dutyAutoCreate] scheduler not armed while school-year lifecycle is unavailable")
    return false
  }
  // Repair in case server was down at 00:00. This is idempotent and only fills missing rows.
  if (repairOnStart) {
    try {
      runMidnightJob()
    } catch (e) {
      console.error("[dutyAutoCreate] repairOnStart error:", e?.message || e)
    }
  }

  const delay = msUntilNextMidnightLocal()
  setTimeout(() => {
    runMidnightJob()
    setInterval(runMidnightJob, 24 * 60 * 60 * 1000)
  }, delay)

  // Persist the limited-edit transition close to each configured end time.
  setInterval(() => {
    syncAllWeekStatuses((error) => {
      if (error) console.error("[dutyAutoCreate] sync week statuses error:", error.message)
    })
  }, 60 * 1000)

  console.log(`[dutyAutoCreate] scheduler armed (next run in ${Math.round(delay / 1000)}s)`)
  return true
}

module.exports = { startDutyAutoCreateScheduler }
