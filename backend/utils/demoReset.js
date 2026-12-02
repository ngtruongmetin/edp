const path = require("path")
const { spawn } = require("child_process")

let resetting = false
function middleware(req, res, next) {
  if (resetting) return res.status(503).json({ error: "Dữ liệu demo đang được khôi phục. Vui lòng thử lại sau." })
  next()
}
function scheduleDemoReset() {
  if (process.env.DEMO_MODE !== "true") return
  function schedule() {
    const vnNow = Date.now() + 7 * 3600000
    const next = Math.floor(vnNow / 86400000 + 1) * 86400000 - 7 * 3600000
    setTimeout(() => {
      resetting = true
      const child = spawn(process.execPath, [path.join(__dirname, "../scripts/reset-demo.js")], { stdio: "inherit", env: process.env })
      child.on("error", err => { console.error("Demo reset could not start", err); process.exit(1) })
      child.on("exit", code => {
        if (code !== 0) { console.error("Demo reset failed", code); process.exit(1); return }
        resetting = false
        schedule()
      })
    }, Math.max(0, next - Date.now()))
  }
  schedule()
}
module.exports = { middleware, scheduleDemoReset }
