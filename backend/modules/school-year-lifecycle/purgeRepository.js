const { steps } = require("./purgeManifest")
const { configuredRoots } = require("./fileRegistry")
const { assertZeroOldYearScan, FileReconciliationRepository } = require("./fileReconciliation")
const { assertDownloadReadersDrained } = require("./downloadReaderLease")

const TARGET_CTES = `
  target_semesters AS (
    SELECT s.id, (y.name || '-HK' || s.semester_number) AS semester_key
    FROM semesters s JOIN school_years y ON y.id = s.school_year_id
    WHERE y.id = $1
  ),
  target_months AS (
    SELECT m.id, m.month_key FROM months m
    JOIN target_semesters s ON s.id = m.semester_id
  ),
  target_weeks AS (
    SELECT w.id FROM schedule_weeks w JOIN target_months m ON m.id = w.month_id
  ),
  target_sessions AS (
    SELECT s.id FROM duty_sessions s WHERE s.week_id IN (SELECT id FROM target_weeks)
  ),
  target_violations AS (
    SELECT v.id FROM duty_violations v WHERE v.session_id IN (SELECT id FROM target_sessions)
  ),
  target_absences AS (
    SELECT a.id FROM absence_evidences a WHERE a.week_id IN (SELECT id FROM target_weeks)
  )`

function stepSql(step, batchSize) {
  if (!step.table || !step.scope) throw new Error(`Step ${step.id} does not delete a table`)
  return `WITH ${TARGET_CTES}, victims AS (
      SELECT target.ctid FROM ${step.table} target
      WHERE ${step.scope}
      ORDER BY target.ctid
      LIMIT $2
    ), removed AS (
      DELETE FROM ${step.table} target USING victims
      WHERE target.ctid = victims.ctid
      RETURNING 1
    ) SELECT COUNT(*)::int AS deleted FROM removed`
}

function assertZeroRows(counts) {
  const residuals = Object.entries(counts || {}).filter(([, count]) => Number(count) !== 0)
  if (residuals.length) throw new Error(`Purge zero-row verification failed: ${JSON.stringify(Object.fromEntries(residuals))}`)
  return true
}

class PurgeRepository {
  constructor(pool) {
    this.pool = pool
  }

  async processNextBatch(operationId, batchSize) {
    const snapshot = await this.pool.query(
      `SELECT target_school_year_id, cursor, status FROM school_year_lifecycle_operations WHERE operation_id=$1`,
      [operationId],
    )
    const snapshotRow = snapshot.rows[0]
    const snapshotCursor = snapshotRow?.cursor || {}
    const snapshotStep = steps[Number(snapshotCursor.step || 0)]
    const snapshotYearId = Number(snapshotRow?.target_school_year_id || snapshotCursor.target_school_year_id || 0)
    if (snapshotRow?.status === "RUNNING" && snapshotStep?.table === "school_years") {
      await assertZeroOldYearScan(new FileReconciliationRepository(this.pool), configuredRoots(), snapshotYearId)
    }

    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const lifecycle = await client.query(
        `SELECT state, maintenance FROM school_year_lifecycle WHERE singleton_id = 1 FOR UPDATE`,
      )
      if (lifecycle.rows[0]?.state !== "RESETTING" || !lifecycle.rows[0]?.maintenance) {
        throw new Error("Purge worker requires lifecycle RESETTING with maintenance enabled")
      }
      await assertDownloadReadersDrained(client)
      const result = await client.query(
        `SELECT operation_id, target_school_year_id, kind, status, phase, cursor
         FROM school_year_lifecycle_operations WHERE operation_id = $1 FOR UPDATE`,
        [operationId],
      )
      const operation = result.rows[0]
      if (!operation || operation.kind === "SEED" || operation.status !== "RUNNING") {
        throw new Error("A running RESET lifecycle operation with a target year is required")
      }

      const cursor = operation.cursor || { step: 0 }
      const targetYearId = Number(operation.target_school_year_id || cursor.target_school_year_id || 0)
      if (!targetYearId) throw new Error("Purge cursor has no target school year")
      cursor.target_school_year_id = targetYearId
      if (!Array.isArray(cursor.class_ids)) {
        const classes = await client.query(
          `SELECT DISTINCT c.id
           FROM classes c
           WHERE c.name IN (
             SELECT a.red_class FROM schedule_assignments a JOIN schedule_weeks w ON w.id=a.week_id
             JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id WHERE s.school_year_id=$1
             UNION SELECT a.duty_class FROM schedule_assignments a JOIN schedule_weeks w ON w.id=a.week_id
             JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id WHERE s.school_year_id=$1
             UNION SELECT ds.red_class FROM duty_sessions ds JOIN schedule_weeks w ON w.id=ds.week_id
             JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id WHERE s.school_year_id=$1
             UNION SELECT ds.duty_class FROM duty_sessions ds JOIN schedule_weeks w ON w.id=ds.week_id
             JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id WHERE s.school_year_id=$1
             UNION SELECT c.name FROM absence_evidences ae JOIN classes c ON c.id=ae.class_id
             JOIN schedule_weeks w ON w.id=ae.week_id JOIN months m ON m.id=w.month_id
             JOIN semesters s ON s.id=m.semester_id WHERE s.school_year_id=$1
           ) ORDER BY c.id`,
          [targetYearId],
        )
        cursor.class_ids = classes.rows.map((row) => Number(row.id))
      }
      if (!cursor.preflight_complete) {
        const blockers = []
        const shared = await client.query(
          `SELECT COUNT(DISTINCT c.id)::int AS count FROM classes c
           WHERE c.id=ANY($2::integer[]) AND (
             EXISTS (SELECT 1 FROM schedule_assignments a JOIN schedule_weeks w ON w.id=a.week_id
               JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id
               WHERE s.school_year_id IS DISTINCT FROM $1 AND (a.red_class=c.name OR a.duty_class=c.name))
             OR EXISTS (SELECT 1 FROM duty_sessions ds JOIN schedule_weeks w ON w.id=ds.week_id
               JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id
               WHERE s.school_year_id IS DISTINCT FROM $1 AND (ds.red_class_id=c.id OR ds.duty_class_id=c.id OR ds.red_class=c.name OR ds.duty_class=c.name))
           )`,
          [targetYearId, cursor.class_ids],
        )
        if (Number(shared.rows[0]?.count || 0)) blockers.push({ code: "CLASS_USED_BY_OTHER_YEAR", count: Number(shared.rows[0].count) })
        const refs = await client.query(
          `WITH ${TARGET_CTES}
           SELECT
             (SELECT COUNT(*)::int FROM support_tickets t WHERE t.linked_week_id IN (SELECT id FROM target_weeks) OR t.linked_duty_session_id IN (SELECT id FROM target_sessions) OR t.linked_absence_evidence_id IN (SELECT id FROM target_absences)) AS linked_tickets,
             (SELECT COUNT(*)::int FROM support_tickets t WHERE t.creator_class_id=ANY($2::integer[])) AS creator_tickets,
             (SELECT COUNT(*)::int FROM timetable_entries te WHERE te.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))) AS timetable_entries,
             (SELECT COUNT(*)::int FROM gvcn_ai_weekly_reports r JOIN schedule_weeks w ON w.id=r.week_id
               JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id
               WHERE r.class_id=ANY($2::integer[]) AND s.school_year_id IS DISTINCT FROM $1) AS other_year_reports,
             (SELECT COUNT(*)::int FROM absence_evidences a JOIN schedule_weeks w ON w.id=a.week_id
               JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id
               WHERE a.class_id=ANY($2::integer[]) AND s.school_year_id IS DISTINCT FROM $1) AS other_year_absences,
             (SELECT COUNT(*)::int FROM daily_bonus b WHERE b.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND (b.week_id IS NULL OR b.week_id NOT IN (SELECT id FROM target_weeks))) AS unscoped_daily_bonus,
             (SELECT COUNT(*)::int FROM weekly_scores x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.week_id NOT IN (SELECT id FROM target_weeks)) AS other_year_weekly_scores,
             (SELECT COUNT(*)::int FROM weekly_bonus x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.week_id NOT IN (SELECT id FROM target_weeks)) AS other_year_weekly_bonus,
             (SELECT COUNT(*)::int FROM month_scores x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.month_key NOT IN (SELECT month_key FROM target_months)) AS other_month_scores,
             (SELECT COUNT(*)::int FROM month_adjustments x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.month_key NOT IN (SELECT month_key FROM target_months)) AS other_month_adjustments,
             (SELECT COUNT(*)::int FROM semester_scores x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.semester_key NOT IN (SELECT semester_key FROM target_semesters)) AS other_semester_scores,
             (SELECT COUNT(*)::int FROM semester_adjustments x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.semester_key NOT IN (SELECT semester_key FROM target_semesters)) AS other_semester_adjustments,
             (SELECT COUNT(*)::int FROM year_scores x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.year_key <> (SELECT name FROM school_years WHERE id=$1)) AS other_year_scores,
             (SELECT COUNT(*)::int FROM year_adjustments x WHERE x.class_name IN (SELECT c.name FROM classes c WHERE c.id=ANY($2::integer[]))
               AND x.year_key <> (SELECT name FROM school_years WHERE id=$1)) AS other_year_adjustments`,
          [targetYearId, cursor.class_ids],
        )
        const refsRow = refs.rows[0] || {}
        for (const [code, column] of [
          ["SUPPORT_LINK_POLICY_OR_FILES", "linked_tickets"],
          ["SUPPORT_CLASS_RESTRICT", "creator_tickets"],
          ["TIMETABLE_YEAR_UNRESOLVED", "timetable_entries"],
          ["OTHER_YEAR_REPORTS", "other_year_reports"],
          ["OTHER_YEAR_ABSENCES", "other_year_absences"],
          ["UNSCOPED_DAILY_BONUS", "unscoped_daily_bonus"],
          ["OTHER_YEAR_WEEKLY_SCORES", "other_year_weekly_scores"],
          ["OTHER_YEAR_WEEKLY_BONUS", "other_year_weekly_bonus"],
          ["OTHER_MONTH_SCORES", "other_month_scores"],
          ["OTHER_MONTH_ADJUSTMENTS", "other_month_adjustments"],
          ["OTHER_SEMESTER_SCORES", "other_semester_scores"],
          ["OTHER_SEMESTER_ADJUSTMENTS", "other_semester_adjustments"],
          ["OTHER_YEAR_SCORES", "other_year_scores"],
          ["OTHER_YEAR_ADJUSTMENTS", "other_year_adjustments"],
        ]) {
          if (Number(refsRow[column] || 0)) blockers.push({ code, count: Number(refsRow[column]) })
        }
        cursor.preflight_complete = true
        if (blockers.length) {
          cursor.blockers = blockers
          await client.query(
            `UPDATE school_year_lifecycle_operations SET status='BLOCKED', phase='PREFLIGHT_BLOCKED', cursor=$2::jsonb, sanitized_counts=$3::jsonb, updated_at=NOW() WHERE operation_id=$1`,
            [operationId, JSON.stringify(cursor), JSON.stringify({ blocker_count: blockers.length })],
          )
          await client.query("COMMIT")
          return { blocked: true, phase: "PREFLIGHT_BLOCKED", blockers }
        }
      }

      const stepIndex = Number(cursor.step || 0)
      const step = steps[stepIndex]
      if (!step) {
        const finalRows = await client.query(
          `SELECT
             (SELECT COUNT(*)::int FROM school_years WHERE id=$1) AS school_years,
             (SELECT COUNT(*)::int FROM classes WHERE id=ANY($2::integer[])) AS classes,
             (SELECT COUNT(*)::int FROM school_year_generation_operations WHERE school_year_id=$1) AS generation_operations`,
          [targetYearId, cursor.class_ids],
        )
        const counts = finalRows.rows[0] || {}
        assertZeroRows(counts)
        await client.query(
          `UPDATE school_year_lifecycle_operations SET status='COMPLETE', phase='PURGE_COMPLETE', cursor=$2::jsonb, updated_at=NOW() WHERE operation_id=$1`,
          [operationId, JSON.stringify(cursor)],
        )
        await client.query("COMMIT")
        return { complete: true, phase: "PURGE_COMPLETE", deleted: 0 }
      }

      let deleted = 0
      if (step.kind === "detach_accounts") {
        const detach = await client.query(
          `WITH victims AS (SELECT ctid FROM accounts WHERE class_id = ANY($1::integer[]) ORDER BY class_id LIMIT $2),
           changed AS (UPDATE accounts a SET class_id=NULL FROM victims WHERE a.ctid=victims.ctid RETURNING 1)
           SELECT COUNT(*)::int AS deleted FROM changed`,
          [cursor.class_ids, batchSize],
        )
        deleted = detach.rows[0]?.deleted || 0
      } else if (step.kind === "support_links") {
        const linked = await client.query(
          `WITH ${TARGET_CTES}, victims AS (
             SELECT t.ctid FROM support_tickets t
             WHERE t.linked_week_id IN (SELECT id FROM target_weeks)
                OR t.linked_duty_session_id IN (SELECT id FROM target_sessions)
                OR t.linked_absence_evidence_id IN (SELECT id FROM target_absences)
                OR t.linked_absence_evidence_id IN (SELECT id FROM target_absences)
             ORDER BY t.ctid LIMIT $2
           ), changed AS (
             UPDATE support_tickets t SET linked_week_id=NULL, linked_duty_session_id=NULL, linked_absence_evidence_id=NULL
             FROM victims WHERE t.ctid=victims.ctid RETURNING 1
           ) SELECT COUNT(*)::int AS deleted FROM changed`,
          [targetYearId, batchSize],
        )
        deleted = linked.rows[0]?.deleted || 0
      } else if (step.kind === "delete_classes") {
        const classes = await client.query(
          `WITH victims AS (SELECT ctid FROM classes WHERE id=ANY($1::integer[]) ORDER BY id LIMIT $2),
           removed AS (DELETE FROM classes c USING victims WHERE c.ctid=victims.ctid RETURNING 1)
           SELECT COUNT(*)::int AS deleted FROM removed`,
          [cursor.class_ids, batchSize],
        )
        deleted = classes.rows[0]?.deleted || 0
      } else if (step.kind === "clear_operation_year") {
        const cleared = await client.query(
          `UPDATE school_year_lifecycle_operations SET target_school_year_id=NULL WHERE operation_id=$1 AND target_school_year_id=$2`,
          [operationId, targetYearId],
        )
        deleted = cleared.rowCount || 0
      } else if (step.kind === "clear_lifecycle_year") {
        const cleared = await client.query(
          `UPDATE school_year_lifecycle SET active_school_year_id=NULL, updated_at=NOW()
           WHERE singleton_id=1 AND state='RESETTING' AND active_school_year_id=$1`,
          [targetYearId],
        )
        deleted = cleared.rowCount || 0
      } else if (step.kind === "verify") {
        const residuals = []
        const parentSteps = new Set(["schedule_weeks", "months", "semesters", "school_years", "classes"])
        for (const candidate of steps) {
          if (!candidate.table || !candidate.scope || parentSteps.has(candidate.table)) continue
          const remaining = await client.query(
            `WITH ${TARGET_CTES} SELECT COUNT(*)::int AS count FROM ${candidate.table} target WHERE ${candidate.scope}`,
            [targetYearId],
          )
          const count = Number(remaining.rows[0]?.count || 0)
          if (count) residuals.push({ table: candidate.table, count })
        }
        if (residuals.length) throw new Error(`Zero-row verification failed: ${JSON.stringify(residuals)}`)
      } else {
        if (step.table === "school_years") {
          const unverified = await client.query(
            `SELECT COUNT(*)::int AS count FROM school_year_managed_files f
             WHERE f.school_year_id=$1 AND (f.state <> 'DELETED' OR EXISTS (
               SELECT 1 FROM school_year_file_outbox o WHERE o.file_id=f.file_id AND o.status <> 'VERIFIED'
             ))`,
            [targetYearId],
          )
          if (Number(unverified.rows[0]?.count || 0)) throw new Error("File outbox is not fully verified for the old school year")
          await client.query(`DELETE FROM school_year_file_outbox WHERE file_id IN (SELECT file_id FROM school_year_managed_files WHERE school_year_id=$1)`, [targetYearId])
          await client.query(`DELETE FROM school_year_managed_files WHERE school_year_id=$1 AND state='DELETED'`, [targetYearId])
        }
        const deletedRows = await client.query(stepSql(step, batchSize), [targetYearId, batchSize])
        deleted = deletedRows.rows[0]?.deleted || 0
      }

      if (deleted < batchSize) cursor.step = stepIndex + 1
      cursor.last_step = step.id
      cursor.last_deleted = deleted
      await client.query(
        `UPDATE school_year_lifecycle_operations SET phase=$2, cursor=$3::jsonb, updated_at=NOW() WHERE operation_id=$1`,
        [operationId, step.id, JSON.stringify(cursor)],
      )
      await client.query("COMMIT")
      return { complete: false, phase: step.id, deleted, cursor }
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }

  async verifyNoRowsRemain(schoolYearId) {
    const client = await this.pool.connect()
    try {
      const checks = []
      for (const step of steps) {
        if (!step.table || !step.scope) continue
        const query = `WITH ${TARGET_CTES} SELECT COUNT(*)::int AS count FROM ${step.table} target WHERE ${step.scope}`
        const result = await client.query(query, [schoolYearId])
        if (Number(result.rows[0]?.count || 0) > 0) checks.push({ table: step.table, count: Number(result.rows[0].count) })
      }
      return checks
    } finally {
      client.release()
    }
  }

  async resumeBlocked(operationId) {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      const lifecycle = await client.query(`SELECT state, maintenance FROM school_year_lifecycle WHERE singleton_id=1 FOR UPDATE`)
      if (lifecycle.rows[0]?.state !== "RESETTING" || !lifecycle.rows[0]?.maintenance) {
        throw new Error("Blocked purge can resume only while RESETTING maintenance is active")
      }
      const result = await client.query(
        `UPDATE school_year_lifecycle_operations
         SET status='RUNNING', phase='PREFLIGHT', cursor=cursor - 'preflight_complete' - 'blockers', updated_at=NOW()
         WHERE operation_id=$1 AND kind='RESET' AND status='BLOCKED' RETURNING operation_id`,
        [operationId],
      )
      if (!result.rowCount) throw new Error("No blocked RESET operation was found")
      await client.query("COMMIT")
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }
}

module.exports = { PurgeRepository, TARGET_CTES, stepSql, assertZeroRows }
