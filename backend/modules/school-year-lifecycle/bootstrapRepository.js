class BootstrapRepository {
  constructor(pool) {
    this.pool = pool
  }

  async importBatch(manifest, digest) {
    const client = await this.pool.connect()
    try {
      await client.query("BEGIN")
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`school-year-seed:${manifest.school_year_id}:${manifest.batch_id}`])

      const lifecycleResult = await client.query(
        `SELECT state, maintenance, active_school_year_id FROM school_year_lifecycle WHERE singleton_id=1 FOR UPDATE`,
      )
      const lifecycle = lifecycleResult.rows[0]
      if (!lifecycle || lifecycle.state !== "READY_FOR_SEED" || !lifecycle.maintenance) {
        throw new Error("Bootstrap import requires READY_FOR_SEED with maintenance enabled")
      }
      const year = await client.query("SELECT id FROM school_years WHERE id=$1", [manifest.school_year_id])
      if (!year.rows[0]) throw new Error("Target school year does not exist")

      const prior = await client.query(
        `SELECT manifest_digest, status, result_json FROM school_year_seed_batches
         WHERE school_year_id=$1 AND batch_id=$2 FOR UPDATE`,
        [manifest.school_year_id, manifest.batch_id],
      )
      if (prior.rows[0]) {
        if (prior.rows[0].manifest_digest !== digest) {
          const error = new Error("Batch ID already exists with a different manifest digest")
          error.code = "IDEMPOTENCY_CONFLICT"
          throw error
        }
        await client.query("COMMIT")
        return { replayed: true, status: prior.rows[0].status, result: prior.rows[0].result_json }
      }

      const created = await client.query(
        `INSERT INTO school_year_seed_batches
         (school_year_id, batch_id, manifest_version, manifest_digest, status, phase)
         VALUES ($1,$2,$3,$4,'RUNNING','CLASSES') RETURNING batch_id`,
        [manifest.school_year_id, manifest.batch_id, manifest.version, digest],
      )
      if (!created.rows[0]) throw new Error("Could not claim seed batch")

      const classIds = new Map()
      for (const item of manifest.classes) {
        const result = await client.query(
          `INSERT INTO classes (name, grade, is_active, school_year_id, normalized_name, source_key)
           VALUES ($1,$2,1,$3,$4,$5) RETURNING id`,
          [item.name, item.grade ?? (Number.parseInt(item.name, 10) || null), manifest.school_year_id, item.name.trim().toLocaleLowerCase("vi"), item.key],
        )
        classIds.set(item.key, Number(result.rows[0].id))
      }

      for (const item of manifest.roster) {
        const account = await client.query("SELECT id FROM accounts WHERE id=$1 FOR UPDATE", [item.account_id])
        if (!account.rows[0]) throw new Error(`Roster account ${item.account_id} does not exist`)
        const remapped = await client.query("UPDATE accounts SET class_id=$2 WHERE id=$1 RETURNING id", [item.account_id, classIds.get(item.class_key)])
        if (!remapped.rows[0]) throw new Error(`Could not map roster account ${item.account_id}`)
        await client.query(
          `INSERT INTO school_year_roster_mappings (school_year_id, account_id, class_id, batch_id)
           VALUES ($1,$2,$3,$4)`,
          [manifest.school_year_id, item.account_id, classIds.get(item.class_key), manifest.batch_id],
        )
      }

      for (const item of manifest.assignments) {
        const week = await client.query(
          `SELECT w.id FROM schedule_weeks w JOIN months m ON m.id=w.month_id JOIN semesters s ON s.id=m.semester_id
           WHERE w.id=$1 AND s.school_year_id=$2 FOR SHARE OF w`,
          [item.week_id, manifest.school_year_id],
        )
        if (!week.rows[0]) throw new Error(`Schedule week ${item.week_id} does not belong to target school year`)
        await client.query(
          `INSERT INTO school_year_seed_assignments
           (school_year_id, batch_id, week_id, effective_date, red_class_id, duty_class_id)
           VALUES ($1,$2,$3,$4,$5,$6)`,
          [manifest.school_year_id, manifest.batch_id, item.week_id, item.effective_date, classIds.get(item.red_class_key), classIds.get(item.duty_class_key)],
        )
      }

      for (const item of manifest.permissions) {
        await client.query(
          `INSERT INTO school_year_class_permissions (school_year_id, class_id, role, allowed, batch_id)
           VALUES ($1,$2,$3,TRUE,$4)`,
          [manifest.school_year_id, classIds.get(item.class_key), item.role, manifest.batch_id],
        )
      }

      const snapshot = await client.query(
        `INSERT INTO school_year_scoring_snapshots (school_year_id, manifest_version, manifest_digest, scoring_version, rules_json)
         VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id`,
        [manifest.school_year_id, manifest.version, digest, manifest.scoring.version, JSON.stringify(manifest.scoring.rules)],
      )
      const result = { class_ids: Object.fromEntries(classIds), scoring_snapshot_id: Number(snapshot.rows[0].id) }
      await client.query(
        `UPDATE school_year_seed_batches SET status='COMPLETE', phase='VALIDATED', result_json=$3::jsonb, updated_at=NOW()
         WHERE school_year_id=$1 AND batch_id=$2`,
        [manifest.school_year_id, manifest.batch_id, JSON.stringify(result)],
      )
      await client.query("COMMIT")
      return { replayed: false, status: "COMPLETE", result }
    } catch (error) {
      await client.query("ROLLBACK")
      throw error
    } finally {
      client.release()
    }
  }
}

module.exports = { BootstrapRepository }
