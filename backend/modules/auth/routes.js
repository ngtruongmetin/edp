const express = require("express");
const bcrypt = require("bcrypt");
const db = require("../../db");

const router = express.Router();

const demoAttempts = new Map()
router.use((req, res, next) => {
    if (process.env.DEMO_MODE !== "true" || req.method !== "POST" || !["/login", "/admin/login"].includes(req.path)) return next()
    const now = Date.now()
    for (const [key, value] of demoAttempts) if (value.reset <= now) demoAttempts.delete(key)
    const key = req.ip
    const entry = demoAttempts.get(key) || { count: 0, reset: now + 15 * 60 * 1000 }
    if (entry.count >= 30) return res.status(429).json({ error: "Quá nhiều lần đăng nhập. Vui lòng thử lại sau." })
    entry.count++
    demoAttempts.set(key, entry)
    next()
})

/*
CLASS LOGIN
*/
router.post("/login", (req, res) => {

    const { role: requestedRole, class_name, password } = req.body;
    const legacyBanCanSuRole = `ban${"cansu"}`
    const role = requestedRole === legacyBanCanSuRole ? "ban_can_su" : requestedRole
    console.log("[auth/login] request", { role, class_name })

    if (!role || !class_name || !password) {
        return res.status(400).json({ error: "Missing fields" });
    }

    db.get(`
        SELECT a.*, c.name as class_name
        FROM accounts a
        JOIN classes c ON a.class_id = c.id
        WHERE c.name = ?
    `, [class_name], async (err, acc) => {

        if (err) {
            console.error("[auth/login] database error", err)
            return res.status(500).json({ error: err.message });
        }
        if (!acc) return res.status(401).json({ error: "Account not found" });

        let hash = null;

        if (role === "gvcn") hash = acc.password_gvcn;
        if (role === "ban_can_su") hash = acc.password_ban_can_su;
        if (role === "co_do") hash = acc.password_codo;

        if (!hash) return res.status(400).json({ error: "Invalid role" });

        const ok = await bcrypt.compare(password, hash);

        if (!ok) {
            return res.status(401).json({ error: "Wrong password" });
        }

        req.session.regenerate((sessionErr) => {
            if (sessionErr) return res.status(500).json({ error: sessionErr.message })

            req.session.user = {
                class_id: acc.class_id,
                class_name: acc.class_name,
                role,
            };


            const rolePasswordChanged =
                role === "ban_can_su"
                    ? acc.password_changed_ban_can_su
                    : role === "co_do"
                        ? acc.password_changed_codo
                        : role === "gvcn"
                            ? acc.password_changed_gvcn
                            : acc.password_changed

            req.session.save((saveErr) => {
                if (saveErr) {
                    return res.status(500).json({ error: saveErr.message });
                }

                console.log("[auth/login] success", { role, sessionId: req.sessionID })
                res.json({
                    success: true,
                    role,
                    password_changed: process.env.DEMO_MODE === "true" || rolePasswordChanged === 1,
                    needs_password_change: process.env.DEMO_MODE !== "true" && rolePasswordChanged !== 1,
                });
            });;
        })

    });

});


/*
ADMIN LOGIN
*/
router.post("/admin/login", (req, res) => {

    const { username, password } = req.body;

    db.get(`
        SELECT *
        FROM admins
        WHERE username = ?
    `, [username], async (err, admin) => {

        if (err) {
            console.error("[auth/admin/login] database error", err)
            return res.status(500).json({ error: err.message });
        }
        if (!admin) return res.status(401).json({ error: "Admin not found" });

        const ok = await bcrypt.compare(password, admin.password);

        if (!ok) {
            return res.status(401).json({ error: "Wrong password" });
        }

        req.session.regenerate((sessionErr) => {
            if (sessionErr) return res.status(500).json({ error: sessionErr.message })
            req.session.user = {
                role: "admin",
                username: admin.username,
            };

            req.session.save((saveErr) => {
                if (saveErr) {
                    return res.status(500).json({ error: saveErr.message });
                }

                console.log("[auth/admin/login] success", { sessionId: req.sessionID })
                res.json({
                    success: true,
                    role: "admin",
                    password_changed: true,
                    needs_password_change: false
                });
            });
        })

    });

});


/*
LOGOUT
*/
router.post("/logout", (req, res) => {
    req.session.destroy((err) => {
        if (err) return res.status(500).json({ error: err.message })
        res.clearCookie(process.env.SESSION_COOKIE_NAME || "connect.sid", {
            httpOnly: true,
            sameSite: "lax",
            secure: process.env.NODE_ENV === "production",
            path: "/",
        })
        res.json({ success: true });
    });

});


/*
CURRENT USER
*/
router.get("/me", (req, res) => {

    console.log("[auth/me] check", { sessionId: req.sessionID, hasUser: !!req.session.user })

    if (!req.session.user) {
        return res.status(401).json({ error: "Not logged" });
    }

    res.json({ ...req.session.user, demo_mode: process.env.DEMO_MODE === "true" });

});


module.exports = router;
