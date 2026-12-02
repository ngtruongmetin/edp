const bcrypt = require("bcrypt")
const { pool } = require("../config/database")
const initDb = require("../utils/init")
const { hashPin } = require("../utils/pinSecurity")
const time = require("../utils/time")

async function main() {
  if (process.env.DEMO_MODE !== "true" || process.env.DB_NAME !== "edp_demo" || process.env.DB_HOST !== "postgres") {
    throw new Error("Demo seed requires DEMO_MODE=true and the isolated edp_demo database")
  }
  const { DEMO_ADMIN_USERNAME, DEMO_ADMIN_PASSWORD, DEMO_PUBLIC_PIN } = process.env
  if (!DEMO_ADMIN_USERNAME || !DEMO_ADMIN_PASSWORD || !DEMO_PUBLIC_PIN) {
    throw new Error("Demo admin and public credentials must be provided through environment variables")
  }
  await initDb()
  const adminHash = await bcrypt.hash(DEMO_ADMIN_PASSWORD, 12)
  const pinHash = await hashPin(DEMO_PUBLIC_PIN)
  await pool.query("INSERT INTO admins (username, password) VALUES ($1, $2) ON CONFLICT (username) DO NOTHING", [DEMO_ADMIN_USERNAME, adminHash])
  await pool.query("INSERT INTO system_settings (setting_key, setting_value) VALUES ('school_name', 'Trường THPT Demo') ON CONFLICT (setting_key) DO NOTHING")
  for (const [name, suffix] of [["10A1", "10a1"], ["10A2", "10a2"]]) {
    const grade = 10
    const [gvcn, bcs, codo] = await Promise.all(["Gvcn", "Bcs", "Cd"].map(prefix => bcrypt.hash(prefix + suffix, 10)))
    const result = await pool.query("INSERT INTO classes (name, grade) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET grade = EXCLUDED.grade RETURNING id", [name, grade])
    await pool.query(`INSERT INTO accounts (class_id, password_gvcn, password_ban_can_su, password_codo, pin_ban_can_su, password_changed, password_changed_gvcn, password_changed_ban_can_su, password_changed_codo)
      VALUES ($1, $2, $3, $4, $5, 1, 1, 1, 1) ON CONFLICT (class_id) DO UPDATE SET password_gvcn=EXCLUDED.password_gvcn, password_ban_can_su=EXCLUDED.password_ban_can_su, password_codo=EXCLUDED.password_codo, pin_ban_can_su=EXCLUDED.pin_ban_can_su, password_changed=1, password_changed_gvcn=1, password_changed_ban_can_su=1, password_changed_codo=1`, [result.rows[0].id, gvcn, bcs, codo, pinHash])
  }
  for (const [code, category, name, score] of [["DEMO01", "Chuyên cần", "Vắng có phép", -5], ["DEMO02", "Chuyên cần", "Vắng không có phép", -20], ["DEMO03", "Chuyên cần", "Trễ", -10], ["DEMO04", "Tác phong", "Không logo, phù hiệu", -10], ["DEMO05", "Vệ sinh", "Bảng dơ", -10]]) {
    await pool.query("INSERT INTO rules (rule_code, category, name, score_delta, is_active) VALUES ($1,$2,$3,$4,1) ON CONFLICT (rule_code) DO NOTHING", [code, category, name, score])
  }
  const today = time.today()
  const start = Date.parse("2026-08-31T00:00:00Z")
  const end = Date.parse(`${today}T00:00:00Z`)
  const day = 86400000
  const format = value => new Date(value).toISOString().slice(0, 10)
  const rules = (await pool.query("SELECT id, score_delta FROM rules WHERE rule_code LIKE 'DEMO0%' ORDER BY rule_code")).rows
  for (let offset = 0; start + offset * day <= end; offset += 7) {
    const weekStart = start + offset * day
    const reference = new Date(weekStart + 3 * day)
    const year = reference.getUTCFullYear()
    const month = reference.getUTCMonth() + 1
    const schoolStart = month >= 9 ? year : year - 1
    const y = await pool.query("INSERT INTO school_years (name,start_year,end_year) VALUES ($1,$2,$3) ON CONFLICT (name) DO UPDATE SET name=EXCLUDED.name RETURNING id", [`${schoolStart}-${schoolStart + 1}`, schoolStart, schoolStart + 1])
    const semester = month >= 9 ? 1 : 2
    const s = await pool.query("INSERT INTO semesters (school_year_id,semester_number,name) VALUES ($1,$2,$3) ON CONFLICT (school_year_id,semester_number) DO UPDATE SET name=EXCLUDED.name RETURNING id", [y.rows[0].id, semester, `Học kỳ ${semester}`])
    const monthKey = `${String(month).padStart(2, "0")}/${year}`
    const m = await pool.query("INSERT INTO months (semester_id,month_number,month_key,name) VALUES ($1,$2,$3,$4) ON CONFLICT (semester_id,month_number) DO UPDATE SET name=EXCLUDED.name RETURNING id", [s.rows[0].id, month, monthKey, `Tháng ${month}`])
    const dates = [format(weekStart), format(weekStart + 6 * day)]
    const existing = await pool.query("SELECT id FROM schedule_weeks WHERE start_date=$1 AND end_date=$2 LIMIT 1", dates)
    const week = existing.rows[0] || (await pool.query("INSERT INTO schedule_weeks (month_id,week_number,start_date,end_date,status) VALUES ($1,$2,$3,$4,'not_summarized') RETURNING id", [m.rows[0].id, offset / 7 + 1, ...dates])).rows[0]
    for (const [index, [red, duty]] of [["10A1", "10A2"], ["10A2", "10A1"]].entries()) {
      await pool.query("INSERT INTO schedule_assignments (week_id,red_class,duty_class) SELECT $1,$2,$3 WHERE NOT EXISTS (SELECT 1 FROM schedule_assignments WHERE week_id=$1 AND red_class=$2)", [week.id, red, duty])
      for (let n = 0; n < 7 && weekStart + n * day <= end; n++) {
        const date = format(weekStart + n * day)
        const past = date < today
        const created = await pool.query("INSERT INTO duty_sessions (week_id,date,red_class,duty_class,status,created_at,signed_at) SELECT $1,$2,$3,$4,$5,$6,$7 WHERE NOT EXISTS (SELECT 1 FROM duty_sessions WHERE week_id=$1 AND date=$2 AND red_class=$3) RETURNING id", [week.id, date, red, duty, past ? "signed" : "draft", `${date} 07:00:00`, past ? `${date} 16:00:00` : null])
        if (past && created.rowCount) {
          const rule = rules[(offset + n + index) % rules.length]
          await pool.query("INSERT INTO duty_violations (session_id,rule_id,score_delta_snapshot,quantity,note) VALUES ($1,$2,$3,1,$4)", [created.rows[0].id, rule.id, rule.score_delta, "Dữ liệu mẫu"])
        }
      }
    }
    if (weekStart + 6 * day < end) {
      for (const grade of ["10", "11", "12"]) {
        await pool.query("INSERT INTO bonus_uploads (week_id,grade,file_name,xlsx_count,uploaded_at) SELECT $1,$2,'demo',0,$3 WHERE NOT EXISTS (SELECT 1 FROM bonus_uploads WHERE week_id=$1 AND grade=$2)", [week.id, grade, time.now()])
      }
      const closed = await pool.query("SELECT 1 FROM week_closings WHERE week_id=$1 AND closed_at IS NOT NULL", [week.id])
      if (!closed.rowCount) await require("../modules/duty/routes").closeDemoWeek(week.id)
    }
  }
  const duty = require("../modules/duty/routes")
  const periods = await pool.query(`SELECT m.id, m.month_key, m.month_number, s.semester_number, y.name AS year_name, y.start_year, y.end_year,
    array_agg(w.id ORDER BY w.start_date) AS week_ids, bool_and(c.closed_at IS NOT NULL) AS all_closed
    FROM months m JOIN semesters s ON s.id=m.semester_id JOIN school_years y ON y.id=s.school_year_id
    JOIN schedule_weeks w ON w.month_id=m.id LEFT JOIN week_closings c ON c.week_id=w.id
    GROUP BY m.id,s.semester_number,y.name,y.start_year,y.end_year ORDER BY y.start_year,m.month_key`)
  const groups = new Map()
  for (const item of periods.rows) {
    const year = item.month_number >= 9 ? item.start_year : item.end_year
    const monthEnd = new Date(Date.UTC(year, item.month_number, 0)).toISOString().slice(0, 10)
    if (monthEnd < today && item.all_closed) await duty.closeDemoPeriod("month", item.month_key, item.week_ids)
    const key = `${item.year_name}-HK${item.semester_number}`
    if (!groups.has(key)) groups.set(key, { items: [], year: item.year_name, semester: item.semester_number, start: item.start_year, end: item.end_year })
    groups.get(key).items.push(item)
  }
  for (const [key, group] of groups) {
    const semesterEnd = group.semester === 1 ? `${group.start}-12-31` : `${group.end}-08-31`
    const months = group.items.map(item => item.month_key)
    const all = await pool.query("SELECT count(*)::int AS count FROM month_summaries WHERE month_key=ANY($1::text[]) AND closed_at IS NOT NULL", [months])
    if (semesterEnd < today && group.items.every(item => item.all_closed) && all.rows[0].count === months.length) {
      await duty.closeDemoPeriod("semester", key, group.items.flatMap(item => item.week_ids), months)
    }
  }
  const years = [...new Set(periods.rows.map(item => item.year_name))]
  for (const year of years) {
    const semesters = [`${year}-HK1`, `${year}-HK2`]
    const closed = await pool.query("SELECT count(*)::int AS count FROM semester_summaries WHERE semester_key=ANY($1::text[]) AND closed_at IS NOT NULL", [semesters])
    if (closed.rows[0].count === 2) await duty.closeDemoPeriod("year", year, periods.rows.filter(item => item.year_name === year).flatMap(item => item.week_ids), semesters)
  }
  console.log("Demo accounts and sample classes initialized")
}
main().catch(err => { console.error(err); process.exitCode = 1 }).finally(() => pool.end())
