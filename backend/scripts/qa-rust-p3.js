const crypto = require("crypto")
const { spawnSync } = require("child_process")
const fs = require("fs")
const path = require("path")
const bcrypt = require("bcrypt")
const { loadEnv } = require("../config/env")

loadEnv()

const { pool } = require("../config/database")
const { getActiveGenerationHeaders } = require("./qaGenerationEnvelope")
const { DUTY_EVIDENCE_DIRECTORY, DUTY_SIGNATURE_DIRECTORY } = require("../modules/duty/dutyFiles")
const baseUrl = process.env.QA_BASE_URL || "http://127.0.0.1:3000"
const apiBaseUrl = process.env.EDP_API_BASE_URL || "http://localhost:3000/api"
const password = crypto.randomBytes(24).toString("base64url")
const suffix = crypto.randomBytes(4).toString("hex").toUpperCase()
const redClass = `QPR${suffix}`
const dutyClass = `QPD${suffix}`
const adminUsername = process.env.QA_ADMIN_USERNAME || process.env.SEED_ADMIN_USERNAME || "admin"
const adminPassword = process.env.QA_ADMIN_PASSWORD || process.env.SEED_ADMIN_PASSWORD
let classIds = []
let cookie = ""
let generationHeaders = {}
let originalOfflineSetting = null
let changedOfflineSetting = false

async function adminRequest(method, route, body) {
  const response = await fetch(`${baseUrl}${route}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...generationHeaders,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: JSON.stringify(body),
  })
  const setCookie = response.headers.get("set-cookie")
  if (setCookie) cookie = setCookie.split(";")[0]
  if (!response.ok) {
    throw new Error(`Local QA admin request failed (${response.status})`)
  }
  return response.json()
}

async function createFixture() {
  generationHeaders = await getActiveGenerationHeaders(pool)
  const offlineSetting = await pool.query(
    `SELECT setting_value, description, updated_at, updated_by
     FROM system_settings WHERE setting_key='offline_duty_enabled' LIMIT 1`,
  )
  originalOfflineSetting = offlineSetting.rows[0] || null
  if (originalOfflineSetting?.setting_value === "0") {
    if (!adminPassword) {
      throw new Error("Local QA admin password must be provided through the environment")
    }
    await adminRequest("POST", "/api/auth/admin/login", {
      username: adminUsername,
      password: adminPassword,
    })
    await adminRequest("PUT", "/api/system-settings", {
      settings: { offline_duty_enabled: "1" },
    })
    changedOfflineSetting = true
    cookie = ""
  }
  const week = await pool.query(
    `SELECT week.id, week.start_date AS date
     FROM schedule_weeks week
     LEFT JOIN week_closings closing ON closing.week_id = week.id
     WHERE closing.closed_at IS NULL AND week.status <> 'summarized'
     ORDER BY week.start_date DESC
     LIMIT 1`,
  )
  if (!week.rows[0]?.date) throw new Error("No unclosed schedule week is available for local QA")

  const red = await pool.query(
    `INSERT INTO classes (name, grade, is_active) VALUES ($1, 12, 1) RETURNING id`,
    [redClass],
  )
  classIds.push(Number(red.rows[0].id))
  const duty = await pool.query(
    `INSERT INTO classes (name, grade, is_active) VALUES ($1, 11, 1) RETURNING id`,
    [dutyClass],
  )
  classIds.push(Number(duty.rows[0].id))
  const passwordHash = await bcrypt.hash(password, 10)
  const pinHash = await bcrypt.hash(crypto.randomBytes(8).toString("hex"), 12)
  await pool.query(
    `INSERT INTO accounts
       (class_id, password_gvcn, password_ban_can_su, password_codo, pin_ban_can_su,
        pin_failed_attempts, pin_locked_until, pin_version, password_changed,
        password_changed_gvcn, password_changed_ban_can_su, password_changed_codo, created_at)
     VALUES ($1, $2, $2, $2, $3, 0, 0, 1, 1, 1, 1, 1, NOW())`,
    [classIds[0], passwordHash, pinHash],
  )
  await pool.query(
    `INSERT INTO schedule_assignments (week_id, red_class, duty_class) VALUES ($1, $2, $3)`,
    [week.rows[0].id, redClass, dutyClass],
  )
  return String(week.rows[0].date).slice(0, 10)
}

async function removeManagedFile(directory, storedPath) {
  if (!storedPath) return
  const root = path.resolve(directory)
  const candidate = path.resolve(root, path.basename(String(storedPath)))
  if (candidate.startsWith(`${root}${path.sep}`)) {
    await fs.promises.rm(candidate, { force: true })
  }
}

async function cleanup() {
  if (classIds.length) {
    const evidence = await pool.query(
      `SELECT evidence.id, evidence.file_path
       FROM duty_evidence_images evidence
       JOIN duty_sessions session ON session.id = evidence.session_id
      WHERE session.red_class = $1`,
      [redClass],
    )
    const signatures = await pool.query(
      `SELECT signature.id, signature.photo_path
       FROM duty_signatures signature
       JOIN duty_sessions session ON session.id = signature.session_id
      WHERE session.red_class = $1`,
      [redClass],
    )
    for (const row of evidence.rows) {
      await removeManagedFile(DUTY_EVIDENCE_DIRECTORY, row.file_path)
    }
    for (const row of signatures.rows) {
      await removeManagedFile(DUTY_SIGNATURE_DIRECTORY, row.photo_path)
    }
    const managed = await pool.query(
      `SELECT file_id FROM school_year_managed_files
       WHERE (owner_kind = 'duty_evidence_image' AND owner_id = ANY($1::bigint[]))
          OR (owner_kind = 'duty_signature' AND owner_id = ANY($2::bigint[]))`,
      [evidence.rows.map((row) => Number(row.id)), signatures.rows.map((row) => Number(row.id))],
    )
    const fileIds = managed.rows.map((row) => row.file_id)
    if (fileIds.length) {
      await pool.query(`DELETE FROM school_year_file_outbox WHERE file_id = ANY($1::uuid[])`, [fileIds])
      await pool.query(`DELETE FROM school_year_managed_files WHERE file_id = ANY($1::uuid[])`, [fileIds])
    }
    await pool.query(`DELETE FROM duty_sessions WHERE red_class = $1`, [redClass])
    await pool.query(`DELETE FROM classes WHERE id = ANY($1::integer[])`, [classIds])
  }
  if (changedOfflineSetting && originalOfflineSetting?.setting_value === "0") {
    try {
      cookie = ""
      await adminRequest("POST", "/api/auth/admin/login", {
        username: adminUsername,
        password: adminPassword,
      })
      await adminRequest("PUT", "/api/system-settings", {
        settings: { offline_duty_enabled: originalOfflineSetting.setting_value },
      })
      changedOfflineSetting = false
    } catch {
      throw new Error("Could not restore local offline-duty setting after smoke test")
    }
  }
}

async function main() {
  const date = await createFixture()
  const fixtureClientId = crypto.randomUUID()
  cookie = ""
  await adminRequest("POST", "/api/auth/login", {
    role: "co_do",
    class_name: redClass,
    password,
  })
  await adminRequest("POST", "/api/duty/offline/sessions", {
    client_id: fixtureClientId,
    date,
    duty_class: dutyClass,
    created_at: new Date().toISOString(),
  })
  cookie = ""
  const repoRoot = path.resolve(__dirname, "../..")
  const result = spawnSync(
    process.platform === "win32" ? "cargo.exe" : "cargo",
    ["test", "-p", "edp-api", "--test", "p3_live_backend", "--", "--nocapture"],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        EDP_P3_API_BASE_URL: apiBaseUrl,
        EDP_P3_CLASS: redClass,
        EDP_P3_PASSWORD: password,
        EDP_P3_DUTY_CLASS: dutyClass,
        EDP_P3_DATE: date,
        EDP_P3_SESSION_CLIENT_ID: fixtureClientId,
      },
      stdio: "inherit",
      windowsHide: true,
    },
  )
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error("Rust P3 live smoke test failed")
  console.log("Temporary Rust P3 fixture passed and will be removed")
}

main()
  .finally(async () => {
    try {
      await cleanup()
    } finally {
      await pool.end()
    }
  })
  .catch((error) => {
    console.error(error.message)
    process.exitCode = 1
  })
