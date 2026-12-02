const express = require("express")
const bcrypt = require("bcrypt")
const db = require("../../db")

const requireLogin = require("../../middleware/requireLogin")
const time = require("../../utils/time")
const { hashPin } = require("../../utils/pinSecurity")

const router = express.Router()

/*
POST /api/account/change-password
Change password for any role (ban_can_su, co_do, admin, gvcn)
body: { old_password, new_password, confirm_password }
*/
router.post("/change-password", requireLogin, (req, res) => {
  if (process.env.DEMO_MODE === "true" && req.session.user?.role !== "admin") {
    return res.status(403).json({ error: "Tài khoản demo không thể đổi mật khẩu." })
  }
  const { old_password, new_password, confirm_password } = req.body

  if (!old_password || !new_password || !confirm_password) {
    return res.status(400).json({ error: "Missing fields" })
  }

  if (new_password !== confirm_password) {
    return res.status(400).json({ error: "Mật khẩu không khớp" })
  }

  if (new_password.length < 6) {
    return res.status(400).json({ error: "Mật khẩu phải dài ít nhất 6 ký tự" })
  }

  const role = req.session.user?.role
  const classId = req.session.user?.class_id
  const username = req.session.user?.username

  if (role === "admin") {
    if (!username) {
      return res.status(401).json({ error: "Khong co thong tin tai khoan" })
    }

    db.get(
      `SELECT password FROM admins WHERE username=? LIMIT 1`,
      [username],
      (err, row) => {
        if (err) return res.status(500).json({ error: err.message })
        if (!row) return res.status(404).json({ error: "Admin not found" })

        bcrypt.compare(old_password, row.password, (compareErr, isMatch) => {
          if (compareErr) return res.status(500).json({ error: compareErr.message })

          if (!isMatch) {
            return res.status(401).json({ error: "Mat khau cu khong dung" })
          }

          bcrypt.hash(new_password, 10, (hashErr, hash) => {
            if (hashErr) return res.status(500).json({ error: hashErr.message })

            db.run(
              `UPDATE admins SET password=? WHERE username=?`,
              [hash, username],
              (updateErr) => {
                if (updateErr) return res.status(500).json({ error: updateErr.message })
                res.json({ success: true, message: "Da cap nhat mat khau" })
              },
            )
          })
        })
      },
    )

    return
  }

  if (!role || !classId) {
    return res.status(401).json({ error: "Không có thông tin role" })
  }

  let passwordColumn = ""
  let flagColumn = ""
  if (role === "ban_can_su") {
    passwordColumn = "password_ban_can_su"
    flagColumn = "password_changed_ban_can_su"
  } else if (role === "co_do") {
    passwordColumn = "password_codo"
    flagColumn = "password_changed_codo"
  } else if (role === "gvcn") {
    passwordColumn = "password_gvcn"
    flagColumn = "password_changed_gvcn"
  } else {
    return res.status(400).json({ error: "Role không hợp lệ" })
  }

  db.get(
    `SELECT ${passwordColumn} FROM accounts WHERE class_id=?`,
    [classId],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!row) return res.status(404).json({ error: "Account not found" })

      const hashedPassword = row[passwordColumn]

      bcrypt.compare(old_password, hashedPassword, (compareErr, isMatch) => {
        if (compareErr) return res.status(500).json({ error: compareErr.message })

        if (!isMatch) {
          return res.status(401).json({ error: "Mật khẩu cũ không đúng" })
        }

        bcrypt.hash(new_password, 10, (hashErr, hash) => {
          if (hashErr) return res.status(500).json({ error: hashErr.message })

          const now = time.now()
          db.run(
            `UPDATE accounts SET ${passwordColumn}=?, ${flagColumn}=1, password_changed=1, created_at=? WHERE class_id=?`,
            [hash, now, classId],
            (updateErr) => {
              if (updateErr) return res.status(500).json({ error: updateErr.message })
              res.json({ success: true, message: "Đã cập nhật mật khẩu" })
            },
          )
        })
      })
    },
  )
})

/*
POST /api/account/change-pin
Change PIN for Ban cán sự only
body: { old_pin, new_pin, confirm_pin }
*/
router.post("/change-pin", requireLogin, (req, res) => {
  if (process.env.DEMO_MODE === "true") {
    return res.status(403).json({ error: "Tài khoản demo không thể đổi mã PIN." })
  }
  const { old_pin, new_pin, confirm_pin } = req.body
  const role = req.session.user?.role
  const classId = req.session.user?.class_id

  if (role !== "ban_can_su") {
    return res.status(403).json({ error: "Chỉ Ban cán sự mới có PIN" })
  }

  if (!old_pin || !new_pin || !confirm_pin) {
    return res.status(400).json({ error: "Missing fields" })
  }

  if (new_pin !== confirm_pin) {
    return res.status(400).json({ error: "Mã PIN không khớp" })
  }

  if (String(new_pin).length < 4 || String(new_pin).length > 8) {
    return res.status(400).json({ error: "Mã PIN phải từ 4-8 ký tự" })
  }

  if (!classId) {
    return res.status(401).json({ error: "Không có thông tin lớp" })
  }

  db.get(
    `SELECT pin_ban_can_su FROM accounts WHERE class_id=?`,
    [classId],
    async (err, row) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!row) return res.status(404).json({ error: "Account not found" })

      const storedPin = String(row.pin_ban_can_su || "").trim()

      let matches = false
      try {
        matches = storedPin ? await bcrypt.compare(String(old_pin), storedPin) : false
      } catch (compareErr) {
        return res.status(500).json({ error: compareErr.message })
      }

      if (!matches) {
        return res.status(401).json({ error: "Mã PIN cũ không đúng" })
      }

      const hashedPin = await hashPin(new_pin)

      db.run(
        `UPDATE accounts
         SET pin_ban_can_su=?,
             pin_failed_attempts=0,
             pin_locked_until=0,
             pin_version=COALESCE(pin_version, 1) + 1
         WHERE class_id=?`,
        [hashedPin, classId],
        (updateErr) => {
          if (updateErr) return res.status(500).json({ error: updateErr.message })
          res.json({ success: true, message: "Đã cập nhật mã PIN" })
        },
      )
    },
  )
})

/*
GET /api/account/profile
Get account profile including password_changed flag
*/
router.get("/profile", requireLogin, (req, res) => {
  const classId = req.session.user?.class_id
  const role = req.session.user?.role

  if (!classId) {
    return res.status(401).json({ error: "Not authenticated" })
  }

  db.get(
    `SELECT
        id,
        class_id,
        password_changed,
        password_changed_gvcn,
        password_changed_ban_can_su,
        password_changed_codo,
        created_at
     FROM accounts
     WHERE class_id=?`,
    [classId],
    (err, row) => {
      if (err) return res.status(500).json({ error: err.message })
      if (!row) return res.status(404).json({ error: "Account not found" })

      const rolePasswordChanged =
        role === "ban_can_su"
          ? row.password_changed_ban_can_su
          : role === "co_do"
            ? row.password_changed_codo
            : role === "gvcn"
              ? row.password_changed_gvcn
              : row.password_changed

      res.json({
        id: row.id,
        class_id: row.class_id,
        role: role,
        password_changed: process.env.DEMO_MODE === "true" || rolePasswordChanged === 1,
        created_at: row.created_at,
      })
    },
  )
})

module.exports = router
