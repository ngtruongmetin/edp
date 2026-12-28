const db = require("../db")
const time = require("./time")
const { ensureDailySessionsForDate } = require("../modules/duty/materializer")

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

function backfillDates(dates) {
  const queue = [...dates]
  function next() {
    const date = queue.shift()
    if (!date) {
      console.log("[dutyBackfill] done")
      db.close()
      return
    }

    if (date > time.today()) {
      console.log(`[dutyBackfill] skip future date ${date}`)
      return next()
    }

    if (isSunday(date)) {
      console.log(`[dutyBackfill] skip Sunday ${date}`)
      return next()
    }

    getWeekForDate(date, (err, week) => {
      if (err) {
        console.error("[dutyBackfill] getWeekForDate error:", err.message)
        return next()
      }
      if (!week) {
        console.log(`[dutyBackfill] no week for ${date}`)
        return next()
      }

      ensureDailySessionsForDate({ weekId: week.id, date }, (err2, out) => {
        if (err2) {
          console.error("[dutyBackfill] ensureDailySessionsForDate error:", err2.message)
        } else {
          console.log(`[dutyBackfill] ${date} (week_id=${week.id}): created ${out?.created || 0}`)
        }
        next()
      })
    })
  }
  next()
}

const args = process.argv.slice(2)
if (!args.length) {
  console.log("Usage: node backend/utils/dutyBackfill.js YYYY-MM-DD [YYYY-MM-DD ...]")
  process.exit(0)
}

backfillDates(args)
