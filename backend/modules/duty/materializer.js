const time = require("../../utils/time")
const { withCurrentSchoolYearGenerationFence } = require("../../utils/schoolYearGenerationFence")

async function materializeDateWithClient(client, { weekId, date, redClass = null, createdAt = time.now() }, envelope) {
  if (!weekId || !date) return { created: 0, sessions: [], ...envelope }

  const weekResult = await client.query(
    `SELECT w.id, w.status,
            EXISTS (SELECT 1 FROM week_closings wc WHERE wc.week_id = w.id AND wc.closed_at IS NOT NULL) AS explicitly_closed
     FROM schedule_weeks w
     JOIN months m ON m.id = w.month_id
     JOIN semesters sem ON sem.id = m.semester_id
     WHERE w.id = $1 AND sem.school_year_id = $2
     FOR SHARE OF w`,
    [weekId, envelope.school_year_id],
  )
  if (!weekResult.rows[0] || weekResult.rows[0].status === "summarized" || weekResult.rows[0].explicitly_closed) {
    return { created: 0, sessions: [], ...envelope }
  }

  const assignmentsResult = await client.query(
    `SELECT a.red_class, a.duty_class, red.id AS red_class_id, duty.id AS duty_class_id
     FROM schedule_assignments_for_date($1, $2) a
     JOIN classes red ON red.name = a.red_class
     JOIN classes duty ON duty.name = a.duty_class
     WHERE ($3::text IS NULL OR a.red_class = $3)
     ORDER BY red.id, duty.id
     FOR SHARE OF red, duty`,
    [weekId, date, redClass],
  )
  const sessions = []
  let created = 0
  for (const assignment of assignmentsResult.rows) {
    const inserted = await client.query(
      `INSERT INTO duty_sessions
         (week_id, date, red_class, duty_class, status, created_at,
          school_year_id, red_class_id, duty_class_id, generation)
       VALUES ($1, $2, $3, $4, 'draft', $5, $6, $7, $8, $9)
       ON CONFLICT (week_id, date, red_class) DO NOTHING
       RETURNING id, week_id, date, red_class, duty_class, status,
                 school_year_id, red_class_id, duty_class_id, generation`,
      [weekId, date, assignment.red_class, assignment.duty_class, createdAt,
        envelope.school_year_id, assignment.red_class_id, assignment.duty_class_id, envelope.generation],
    )
    let session = inserted.rows[0]
    if (session) created += 1
    else {
      const existing = await client.query(
        `SELECT id, week_id, date, red_class, duty_class, status,
                school_year_id, red_class_id, duty_class_id, generation
         FROM duty_sessions WHERE week_id = $1 AND date = $2 AND red_class = $3 LIMIT 1`,
        [weekId, date, assignment.red_class],
      )
      session = existing.rows[0]
      if (session && (Number(session.school_year_id) !== envelope.school_year_id
        || Number(session.generation) !== envelope.generation
        || Number(session.red_class_id) !== assignment.red_class_id
        || Number(session.duty_class_id) !== assignment.duty_class_id)) {
        const error = new Error("Existing duty session ownership does not match the active schedule generation.")
        error.status = 409
        error.code = "DUTY_SESSION_OWNERSHIP_CONFLICT"
        throw error
      }
    }
    if (session) sessions.push(session)
  }
  return { created, sessions, school_year_id: envelope.school_year_id, generation: envelope.generation }
}

async function materializeDateUsing(pool, { weekId, date, redClass = null, createdAt = time.now() }) {
  if (!weekId || !date) return { created: 0, sessions: [] }
  return withCurrentSchoolYearGenerationFence(pool,
    (client, envelope) => materializeDateWithClient(client, { weekId, date, redClass, createdAt }, envelope))
}

function materializeDate(options) {
  return materializeDateUsing(require("../../config/database").pool, options)
}

function ensureDailySessionsForDate(options, callback) {
  materializeDate(options).then((result) => callback(null, result), callback)
}

module.exports = { materializeDate, materializeDateUsing, materializeDateWithClient, ensureDailySessionsForDate }
