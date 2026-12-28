const express = require("express")
const bcrypt = require("bcrypt")
const db = require("../../db")
const updateExcel = require("../../utils/updateExcel")
const { get, run, withTransaction, mapDatabaseError, isUniqueError } = require("../../utils/dbp")
const { hashPin } = require("../../utils/pinSecurity")
const { generationFenceRequestContext } = require("../../utils/schoolYearGenerationFence")

const requireLogin = require("../../middleware/requireLogin")
const requireRole = require("../../middleware/requireRole")

const router = express.Router()
router.use(generationFenceRequestContext)

const DEFAULT_PASSWORD = process.env.CLASS_DEFAULT_PASSWORD
const DEFAULT_PIN = process.env.CLASS_DEFAULT_PIN



/*
GET classes for admin
*/
router.get(
"/admin",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  db.all(`
    SELECT
      c.id,
      c.name,
      c.grade,
      c.is_active
    FROM classes c
    LEFT JOIN accounts a
    ON a.class_id = c.id
    ORDER BY
      c.grade ASC,
      CAST(SUBSTRING(c.name FROM POSITION('A' IN c.name) + 1) AS INTEGER)
  `,
  [],
  (err,rows)=>{

    if(err) return res.status(500).json({error:err.message})

    res.json(rows)

  })

})

/*
PUBLIC CLASSES (for login page)
*/
router.get("/", (req,res)=>{

  db.all(`
    SELECT
      id,
      name
    FROM classes
    WHERE is_active = 1
    ORDER BY
      grade ASC,
      CAST(SUBSTRING(name FROM POSITION('A' IN name) + 1) AS INTEGER)
  `,
  [],
  (err,rows)=>{

    if(err){
      return res.status(500).json({error:err.message})
    }

    res.json(rows)

  })

})

/*
create class
*/
router.post(
"/create",
requireLogin,
requireRole(["admin"]),
async (req,res)=>{

  const {name} = req.body

  if(!name){
    return res.status(400).json({error:"Missing class name"})
  }

  const grade = parseInt(name.substring(0,2))

  const gvcnPass = DEFAULT_PASSWORD
  const banCanSuPass = DEFAULT_PASSWORD
  const codoPass = DEFAULT_PASSWORD
  const pin = DEFAULT_PIN

  if (!gvcnPass || !banCanSuPass || !codoPass || !pin) {
    return res.status(500).json({ error: "Missing default class credentials" })
  }

  const hash_gvcn = await bcrypt.hash(gvcnPass,10)
  const hash_ban_can_su = await bcrypt.hash(banCanSuPass,10)
  const hash_codo = await bcrypt.hash(codoPass,10)
  const hash_pin = await hashPin(pin)

  try {
    const classId = await withTransaction(async () => {
      const out = await run(
        `
        INSERT INTO classes(name,grade,is_active)
        VALUES(?,?,1)
      `,
        [name, grade],
      )

      const classId = out.lastID

      await run(
        `
        INSERT INTO accounts
        (class_id,password_gvcn,password_ban_can_su,password_codo,pin_ban_can_su,password_changed,password_changed_gvcn,password_changed_ban_can_su,password_changed_codo)
        VALUES(?,?,?,?,?,1,1,1,1)
      `,
      [classId, hash_gvcn, hash_ban_can_su, hash_codo, hash_pin],
      )

      return classId
    })

    // Side effect after DB commit
    updateExcel(name, {
      gvcn_password: gvcnPass,
      ban_can_su_password: banCanSuPass,
      codo_password: codoPass,
      pin_ban_can_su: pin,
    })

    res.json({
      success: true,
      passwords: {
        gvcn: gvcnPass,
        ban_can_su: banCanSuPass,
        codo: codoPass,
        pin,
      },
      class_id: classId,
    })
  } catch (err) {
    if (isUniqueError(err)) {
      return res.status(409).json({ error: "Lớp đã tồn tại" })
    }
    const out = mapDatabaseError(err, err.message)
    return res.status(out.status).json({ error: out.error })
  }

})



/*
delete class
*/
router.delete(
"/:id",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  const id = req.params.id

  ;(async () => {
    try {
      const { row, out } = await withTransaction(async () => {
        const row = await get("SELECT name FROM classes WHERE id=? FOR UPDATE", [id])
        if (row?.name) {
          const referenced = await get(`SELECT id FROM schedule_assignment_versions v WHERE EXISTS (
            SELECT 1 FROM jsonb_array_elements(v.assignments || v.previous_assignments) a
            WHERE a->>'red_class'=? OR a->>'duty_class'=?
          ) LIMIT 1`, [row.name, row.name])
          if (referenced) {
            const error = new Error("Không thể xóa lớp đã có trong lịch sử phân công. Hãy ngừng hoạt động lớp để giữ lịch sử.")
            error.status = 409
            throw error
          }
        }
        return { row, out: await run("DELETE FROM classes WHERE id=?", [id]) }
      })

      if (row?.name && out.changes) {
        updateExcel(row.name, { deleted: true })
      }

      res.json({ success: true, deleted: out.changes })
    } catch (err) {
      const out = mapDatabaseError(err, err.message)
      res.status(out.status).json({ error: out.error })
    }
  })()

})



/*
toggle active
*/
router.patch(
"/:id/toggle",
requireLogin,
requireRole(["admin"]),
(req,res)=>{

  db.run(`
    UPDATE classes
    SET is_active = CASE WHEN is_active = 1 THEN 0 ELSE 1 END
    WHERE id = ?
  `,
  [req.params.id],
  function(err){

    if(err){
      return res.status(500).json({error:err.message})
    }

    res.json({success:true})

  })

})



/*
reset password
*/
router.post(
"/:id/reset-password/:role",
requireLogin,
requireRole(["admin"]),
async (req,res)=>{

  const classId = req.params.id
  const legacyBanCanSuRole = `ban${"cansu"}`
  const role = req.params.role === legacyBanCanSuRole ? "ban_can_su" : req.params.role

  let column

  if(role==="gvcn") column="password_gvcn"
  if(role==="ban_can_su") column="password_ban_can_su"
  if(role==="codo") column="password_codo"

  if(!column){
    return res.status(400).json({error:"Invalid role"})
  }

  const newPassword = Math.random().toString(36).slice(-6)

  const hash = await bcrypt.hash(newPassword,10)

  db.run(`
    UPDATE accounts
    SET ${column} = ?
    WHERE class_id = ?
  `,
  [hash,classId],
  function(err){

    if(err){
      return res.status(500).json({error:err.message})
    }

    /* get class name to update excel */
    db.get(
      "SELECT name FROM classes WHERE id=?",
      [classId],
      (err,row)=>{

        if(row){

          const data = {}

          if(role==="gvcn") data.gvcn_password = newPassword
          if(role==="ban_can_su") data.ban_can_su_password = newPassword
          if(role==="codo") data.codo_password = newPassword

          updateExcel(row.name,data)

        }

      }
    )

    res.json({
      success:true,
      password:newPassword
    })

  })

})



/*
reset pin
*/
router.post(
"/:id/reset-pin",
requireLogin,
requireRole(["admin"]),
async (req,res)=>{

  const classId = req.params.id

  const newPin = Math.floor(100000 + Math.random()*900000)
  const hashedPin = await hashPin(String(newPin))

  db.run(`
    UPDATE accounts
    SET pin_ban_can_su = ?,
        pin_failed_attempts = 0,
        pin_locked_until = 0,
        pin_version = COALESCE(pin_version, 1) + 1
    WHERE class_id = ?
  `,
  [hashedPin,classId],
  function(err){

    if(err){
      return res.status(500).json({error:err.message})
    }

    db.get(
      "SELECT name FROM classes WHERE id=?",
      [classId],
      (err,row)=>{

        if(row){

          updateExcel(row.name,{
            pin_ban_can_su:newPin
          })

        }

      }
    )

    res.json({
      success:true,
      pin:newPin
    })

  })

})



module.exports = router
