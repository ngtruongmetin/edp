const test = require("node:test")
const assert = require("node:assert/strict")
const { randomUUID } = require("node:crypto")
const { fkEdges } = require("../modules/school-year-lifecycle/purgeManifest")

const connectionString = process.env.PURGE_TEST_DATABASE_URL

test("PostgreSQL FK actions match the purge manifest in an isolated schema", { skip: !connectionString, timeout: 120000 }, async () => {
  const { Pool } = require("pg")
  const pool = new Pool({ connectionString, max: 1 })
  const schema = `purge_contract_${randomUUID().replaceAll("-", "")}`
  const client = await pool.connect()
  try {
    await client.query(`CREATE SCHEMA ${schema}`)
    await client.query(`SET search_path TO ${schema}`)
    await client.query("BEGIN")
    for (let index = 0; index < fkEdges.length; index += 1) {
      const action = fkEdges[index][2]
      const parent = `p${index}`
      const child = `c${index}`
      await client.query(`CREATE TABLE ${parent} (id INTEGER PRIMARY KEY)`)
      await client.query(`CREATE TABLE ${child} (id INTEGER PRIMARY KEY, parent_id INTEGER REFERENCES ${parent}(id) ON DELETE ${action})`)
      await client.query(`INSERT INTO ${parent} VALUES (1)`)
      await client.query(`INSERT INTO ${child} VALUES (1, 1)`)

      if (action === "RESTRICT") {
        await client.query("SAVEPOINT fk_check")
        await assert.rejects(client.query(`DELETE FROM ${parent} WHERE id=1`))
        await client.query("ROLLBACK TO SAVEPOINT fk_check")
        const parentRows = await client.query(`SELECT COUNT(*)::int AS count FROM ${parent}`)
        assert.equal(parentRows.rows[0].count, 1)
      } else {
        await client.query(`DELETE FROM ${parent} WHERE id=1`)
        const childRows = await client.query(`SELECT parent_id FROM ${child}`)
        if (action === "CASCADE") assert.equal(childRows.rowCount, 0)
        else assert.equal(childRows.rows[0].parent_id, null)
      }
    }
    await client.query("COMMIT")
  } finally {
    await client.query("ROLLBACK").catch(() => {})
    client.release()
    await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
    await pool.end()
  }
})
