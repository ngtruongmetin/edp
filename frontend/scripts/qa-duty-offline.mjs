// Browser behavior tests with real IndexedDB. No production dependency changes.
// PLAYWRIGHT_MODULE must point to an installed playwright-core package.
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import path from "node:path"
import { build } from "esbuild"

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || "playwright-core")
const frontend = fileURLToPath(new URL("..", import.meta.url))
const bundle = await build({
  stdin: {
    contents: `export { OfflineDutyRepository } from './src/offline/duty/repository'; export { DutySyncEngine } from './src/offline/duty/syncEngine'; export { dutyStorage } from './src/offline/duty/storage';`,
    resolveDir: frontend,
    loader: "ts",
  },
  bundle: true, write: false, format: "iife", globalName: "dutyQa",
  plugins: [{ name: "qa-api", setup(builder) {
    builder.onResolve({ filter: /api\/api$/ }, () => ({ path: "api", namespace: "qa" }))
    builder.onLoad({ filter: /.*/, namespace: "qa" }, () => ({ contents: "export const api = globalThis.qaApi", loader: "js" }))
  } }],
})
const server = createServer((request, response) => {
  response.setHeader("Content-Type", request.url === "/bundle.js" ? "application/javascript" : "text/html")
  response.end(request.url === "/bundle.js" ? bundle.outputFiles[0].text : "<!doctype html><title>Offline duty QA</title>")
})
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
const browser = await chromium.launch({ headless: true, executablePath: process.env.QA_BROWSER || "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe" })
try {
  const context = await browser.newContext({ timezoneId: "America/Los_Angeles" })
  const page = await context.newPage()
  await page.goto(`http://127.0.0.1:${server.address().port}`)
  await page.evaluate(() => {
    window.qaOnline = false
    Object.defineProperty(navigator, "onLine", { get: () => window.qaOnline })
    window.qaApi = {
      post: async () => { throw new Error("Unexpected POST") },
      get: async () => { throw new Error("Unexpected GET") },
    }
  })
  await page.addScriptTag({ url: "/bundle.js" })
  const results = await page.evaluate(async () => {
    const { dutyStorage: storage, OfflineDutyRepository, DutySyncEngine } = window.dutyQa
    const results = []
    const check = (value, message) => { if (!value) throw new Error(message) }
    const clone = (value) => structuredClone(value)
    const session = (id) => ({ clientId: id, ownerClass: "A", localId: id === "one" ? -1 : -2, date: "2026-12-01", redClass: "A", dutyClass: "B", week: { id: 1, week_number: 1, start_date: "2026-11-30", end_date: "2026-12-05" }, status: "draft", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", bonusPoints: 0, violations: [] })
    const op = (id, clientId, kind, payload = {}) => ({ id, clientId, ownerClass: "A", kind, createdAt: "2026-12-01T00:00:00Z", payload, attachmentIds: [], status: "pending", retryCount: 0, nextAttemptAt: 0 })
    await storage.clearAll()
    await storage.putSessionAndOperation(session("one"), op("z-create", "one", "create_session", { client_id: "one", date: "2026-12-01" }))
    await storage.putOperation(op("a-add", "one", "add_violation", { violation_client_id: "v1" }))
    await storage.putOperation(op("b-sign", "one", "sign"))
    let queue = await storage.listOperations("A")
    check(queue.map((item) => item.id).join() === "z-create,a-add,b-sign", "Same-millisecond actions lost insertion order")
    await storage.putOperation({ ...queue[0], status: "failed" })
    queue = await storage.listOperations("A")
    check(queue[0].id === "z-create", "Updating retry status changed action order")
    results.push("IndexedDB preserves insertion order and retry position")

    await storage.clearAll()
    const first = session("one")
    first.violations = [{ id: -10, clientId: "v1", rule_id: 1, name: "Test", quantity: 2, note: "Student", score_delta: -1 }]
    await storage.putSessionAndOperation(first, op("z-create", "one", "create_session", { client_id: "one", date: first.date }))
    await storage.putOperation(op("a-add", "one", "add_violation", { violation_client_id: "v1" }))
    await storage.putAttachment({ id: "proof", clientId: "one", ownerClass: "A", kind: "evidence", blob: new Blob(["proof"]), fileName: "proof.png", mimeType: "image/png", byteSize: 5, createdAt: first.createdAt })
    await storage.putSessionAndOperation(session("two"), op("c-create", "two", "create_session", { client_id: "two", date: first.date }))
    const calls = []
    let rejectFirst = true
    window.qaApi.post = async (url, body) => {
      if (url.endsWith("/operations/status")) return { data: { completed: [], deleted_session_client_ids: [] } }
      calls.push([url, clone(body)])
      if (url.endsWith("/sessions")) {
        if (body.client_id === "one" && rejectFirst) throw Object.assign(new Error("409"), { isAxiosError: true, response: { status: 409, data: { error: "Lịch trực đã thay đổi" } } })
        return { data: { session_id: body.client_id === "one" ? 10 : 20, session: { status: "draft" } } }
      }
      if (url.endsWith("/violations")) return { data: { id: 30, score_delta: -1 } }
      throw new Error(`Unexpected endpoint ${url}`)
    }
    let engine = new DutySyncEngine("A", true)
    let latestStatus
    engine.subscribe((value) => { latestStatus = value })
    window.qaOnline = true
    await engine.sync()
    queue = await storage.listOperations("A")
    check(queue.find((item) => item.id === "z-create")?.status === "failed", "409 must leave create action failed")
    check(queue.find((item) => item.id === "a-add")?.status === "pending", "Dependent add action must wait for failed create")
    check(!calls.some(([url]) => url.endsWith("/violations")), "Dependent mutation ran despite failed create")
    check((await storage.getSession("two")).serverId === 20, "Unrelated session was blocked")
    check((await storage.getAttachment("proof")).blob.size === 5, "409 removed local evidence")
    check(latestStatus.phase === "error" && latestStatus.lastError === "Lịch trực đã thay đổi", "User-visible server error was lost")
    check(calls[0][1].duty_class === "B", "Legacy queued create must send immutable local duty class")
    engine.destroy()
    window.qaOnline = false
    engine = new DutySyncEngine("A", true)
    rejectFirst = false
    window.qaOnline = true
    await engine.retryFailed()
    // Storage notifications may start the engine while retries are reset.
    for (let n = 0; n < 50 && (await storage.listOperations("A")).length; n++) await new Promise((resolve) => setTimeout(resolve, 10))
    check((await storage.listOperations("A")).length === 0, "Retry after restart did not drain persisted actions")
    check((await storage.getSession("one")).violations[0].serverId === 30, "Retry did not retain and synchronize violation")
    engine.destroy()
    results.push("409 keeps local work, blocks dependencies, permits other sessions, and retry survives restart")

    await storage.clearAll()
    window.qaOnline = false
    await storage.putSessionAndOperation(session("one"), op("create", "one", "create_session", { client_id: "one" }))
    window.qaApi.post = async () => {
      const current = await storage.getSession("one")
      current.violations = [{ id: -3, name: "New while syncing", rule_id: 1, quantity: 3, note: "New", score_delta: -1 }]
      await storage.putSession(current)
      return { data: { session_id: 10, session: { status: "draft" } } }
    }
    engine = new DutySyncEngine("A", true)
    window.qaOnline = true
    await engine.sync()
    check((await storage.getSession("one")).violations[0]?.quantity === 3, "Create response overwrote edits made while awaiting network")
    engine.destroy()
    results.push("Create response preserves edits made during request")

    await storage.clearAll()
    await storage.setMetadata("offline-duty-enabled", false)
    const repository = new OfflineDutyRepository("A")
    const cached = { ...session("one"), serverId: 10, violations: [{ id: 30, serverId: 30, rule_id: 1, name: "Recorded", quantity: 2, note: "Student", score_delta: -1 }] }
    await storage.putSession(cached)
    const raw = { id: 10, client_id: "one", date: cached.date, red_class: "A", duty_class: "B", status: "draft" }
    await repository.cacheServerSession(raw, undefined, cached.week)
    check((await storage.getSession("one")).violations.length === 1, "Summary refresh erased cached violations")
    const edited = { ...cached, violations: [{ ...cached.violations[0], quantity: 5 }] }
    await storage.putSessionAndOperation(edited, op("update", "one", "update_violation", { violation_id: 30, quantity: 5 }))
    await repository.cacheServerSession(raw, [{ id: 30, rule_id: 1, quantity: 2, note: "Old", score_delta: -1 }], cached.week)
    check((await storage.getSession("one")).violations[0].quantity === 5, "Refresh overwrote pending update")
    let rejected = false
    try { await repository.cacheServerSession({ ...raw, id: 11, red_class: "C" }, [], cached.week) } catch { rejected = true }
    check(rejected && (await storage.listSessions("A")).length === 1, "Read-only transferred session entered editable offline cache")
    await storage.clearAll()
    results.push("Summary preserves violations, pending edits survive refresh, foreign sessions stay read-only")
    return results
  })
  assert.equal(results.length, 4)
  results.forEach((result) => console.log(`PASS ${result}`))
  await context.close()
} finally {
  await browser.close()
  await new Promise((resolve) => server.close(resolve))
}
