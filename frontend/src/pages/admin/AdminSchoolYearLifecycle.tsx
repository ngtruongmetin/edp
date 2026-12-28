import { useCallback, useEffect, useRef, useState } from "react"
import { Link } from "react-router-dom"
import Footer from "../../components/Footer"
import Navbar from "../../components/Navbar"
import { useAuth } from "../../auth/AuthContext"
import { usePageTitle } from "../../utils/usePageTitle"
import {
  canActivate,
  canResume,
  canStartReset,
  beginSingleFlight,
  endSingleFlight,
  isMissingLifecycleApi,
  hasLifecycleAdminAccess,
  lifecycleApi,
  type LifecycleStatus,
  type ManifestValidation,
  type OperationResponse,
  type PreflightResult,
} from "../../services/schoolYearLifecycle"

function messageOf(error: unknown) {
  return (error as { response?: { data?: { error?: string; message?: string } }; message?: string })?.response?.data?.error
    || (error as { response?: { data?: { message?: string } } })?.response?.data?.message
    || (error as { message?: string })?.message
    || "Yêu cầu thất bại. Trạng thái server chưa được thay đổi ở giao diện."
}

export default function AdminSchoolYearLifecycle() {
  usePageTitle("EDP | Vòng đời năm học")
  const { user } = useAuth()
  const [status, setStatus] = useState<LifecycleStatus | null>(null)
  const [preflight, setPreflight] = useState<PreflightResult | null>(null)
  const [validation, setValidation] = useState<ManifestValidation | null>(null)
  const [manifest, setManifest] = useState<unknown>(null)
  const [manifestName, setManifestName] = useState("")
  const [targetYearId, setTargetYearId] = useState("")
  const [maintenanceCutoff, setMaintenanceCutoff] = useState("")
  const [pending, setPending] = useState<string | null>(null)
  const [apiUnavailable, setApiUnavailable] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [lastOperation, setLastOperation] = useState<OperationResponse | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const singleFlight = useRef(false)

  const refresh = useCallback(async () => {
    if (user?.role !== "admin") return
    setError(null)
    try {
      const nextStatus = await lifecycleApi.status()
      setStatus(nextStatus)
      setApiUnavailable(false)
      const operationId = nextStatus.active_operation?.operation_id
      if (operationId) {
        const operation = await lifecycleApi.operation(operationId)
        setLastOperation(operation)
      } else {
        setLastOperation(null)
      }
    } catch (loadError) {
      setApiUnavailable(isMissingLifecycleApi(loadError))
      setStatus(null)
      setError(messageOf(loadError))
    }
  }, [user?.role])

  useEffect(() => { void refresh() }, [refresh])

  async function runAction(key: string, action: () => Promise<OperationResponse | PreflightResult | ManifestValidation | LifecycleStatus>) {
    if (!beginSingleFlight(singleFlight)) return
    setPending(key)
    setError(null)
    setNotice(null)
    try {
      const result = await action()
      if ("state" in result) setStatus(result)
      else if ("ownership_exceptions" in result) setPreflight(result)
      else if ("valid" in result) setValidation(result)
      else {
        setLastOperation(result)
        setNotice("Server đã nhận yêu cầu. Trạng thái hiển thị sẽ được xác nhận lại từ server.")
        await refresh()
      }
    } catch (actionError) {
      setError(messageOf(actionError))
    } finally {
      endSingleFlight(singleFlight)
      setPending(null)
    }
  }

  async function readManifest(file?: File) {
    if (!file) return
    try {
      const parsed: unknown = JSON.parse(await file.text())
      setManifest(parsed)
      setManifestName(file.name)
      setValidation(null)
      setNotice(`Đã nạp ${file.name}; chưa gửi dữ liệu lên server.`)
      setError(null)
    } catch {
      setManifest(null)
      setManifestName("")
      setValidation(null)
      setError("Manifest không phải JSON hợp lệ.")
    }
  }

  const activeOperation = status?.active_operation
  const resetEnabled = canStartReset(status, preflight)
  const resumeEnabled = canResume(activeOperation)
  const activateEnabled = canActivate(status, validation)
  const backupVerified = status?.backup_restore?.configured && status.backup_restore.verified

  if (user && !hasLifecycleAdminAccess(user.role)) return <main className="p-8">Không có quyền truy cập.</main>

  return (
    <div className="min-h-screen bg-slate-50 text-slate-900">
      <Navbar />
      <main className="mx-auto w-full max-w-6xl px-4 py-6 sm:px-6 lg:px-8">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <Link to="/admin/dashboard" className="text-sm text-slate-600 hover:text-slate-950">Quản trị / Bảng điều khiển</Link>
            <h1 className="mt-2 text-2xl font-semibold">Vòng đời năm học</h1>
          </div>
          <button type="button" onClick={() => void refresh()} disabled={pending !== null} className="min-h-10 rounded border border-slate-300 bg-white px-3 text-sm font-medium disabled:opacity-50">Làm mới trạng thái</button>
        </div>

        <section className="mb-5 border-l-4 border-amber-500 bg-amber-50 p-4" aria-live="polite">
          <h2 className="font-semibold text-amber-950">G1: BLOCKED</h2>
          <p className="mt-1 text-sm text-amber-900">Chưa có restore proof đã xác minh từ backend. Không thể bắt đầu reset, seed hoặc activation từ giao diện.</p>
          <p className="mt-1 text-sm text-amber-900">Backup: {backupVerified ? "restore proof đã xác minh từ server" : "thiếu cấu hình hoặc restore proof"}</p>
        </section>

        {apiUnavailable && <section className="mb-5 border border-rose-300 bg-rose-50 p-4 text-sm text-rose-950"><strong>Lifecycle API chưa khả dụng.</strong> Backend chưa cung cấp status/preflight/operation endpoints; các thao tác được khóa.</section>}
        {error && <div role="alert" className="mb-4 border border-rose-300 bg-rose-50 p-3 text-sm text-rose-900">{error}</div>}
        {notice && <div role="status" className="mb-4 border border-emerald-300 bg-emerald-50 p-3 text-sm text-emerald-900">{notice}</div>}

        <section className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
          <div className="space-y-5">
            <section className="border border-slate-200 bg-white p-4">
              <h2 className="font-semibold">Trạng thái server</h2>
              <dl className="mt-3 grid grid-cols-2 gap-y-2 text-sm">
                <dt className="text-slate-500">Lifecycle</dt><dd>{status?.state ?? "Chưa xác nhận"}</dd>
                <dt className="text-slate-500">Năm đang hoạt động</dt><dd>{status?.school_year_id ?? "--"}</dd>
                <dt className="text-slate-500">Generation</dt><dd>{status?.generation ?? "--"}</dd>
                <dt className="text-slate-500">Maintenance</dt><dd>{status ? (status.maintenance ? "Đang bật" : "Tắt") : "--"}</dd>
              </dl>
              {activeOperation && <p className="mt-3 border-t border-slate-100 pt-3 text-sm">Operation <code>{activeOperation.operation_id}</code> · {activeOperation.phase} · {activeOperation.status}</p>}
              {lastOperation?.blockers?.map((blocker) => <p key={blocker} className="mt-2 text-sm text-rose-800">{blocker}</p>)}
            </section>

            <section className="border border-slate-200 bg-white p-4">
              <h2 className="font-semibold">Preflight & backup</h2>
              <label className="mt-3 block text-sm" htmlFor="target-year">Target school year ID</label>
              <input id="target-year" value={targetYearId} onChange={(event) => setTargetYearId(event.target.value)} inputMode="numeric" className="mt-1 min-h-10 w-full rounded border border-slate-300 px-3" />
              <button type="button" disabled={pending !== null || !/^\d+$/.test(targetYearId) || apiUnavailable} onClick={() => void runAction("preflight", () => lifecycleApi.preflight(Number(targetYearId)))} className="mt-3 min-h-10 rounded bg-slate-900 px-3 text-sm font-medium text-white disabled:opacity-40">Chạy preflight</button>
              {preflight && <>
                <dl className="mt-4 grid grid-cols-2 gap-y-2 text-sm">{Object.entries(preflight.counts).map(([name, count]) => <div key={name} className="contents"><dt className="text-slate-500">{name}</dt><dd>{count}</dd></div>)}</dl>
                {[...preflight.ownership_exceptions, ...preflight.queue_exceptions].map((item, index) => <p key={`${item.code}-${index}`} className="mt-2 text-sm text-amber-900">{item.code}: {item.detail || item.count || "cần xử lý"}</p>)}
                {preflight.blockers.map((blocker) => <p key={blocker} className="mt-2 text-sm text-rose-800">{blocker}</p>)}
              </>}
            </section>

            <section className="border border-slate-200 bg-white p-4">
              <h2 className="font-semibold">Thiết bị kết nối</h2>
              {status?.connected_clients?.length ? <ul className="mt-3 divide-y divide-slate-100 text-sm">{status.connected_clients.map((client) => <li key={client.client_id} className="flex justify-between gap-3 py-2"><span>{client.client_id}</span><strong>{client.state}</strong></li>)}</ul> : <p className="mt-2 text-sm text-slate-500">Chưa có trạng thái thiết bị được cung cấp bởi server.</p>}
            </section>
          </div>

          <div className="space-y-5">
            <section className="border border-slate-200 bg-white p-4">
              <h2 className="font-semibold">Manifest & scoring snapshot</h2>
              <input ref={fileRef} type="file" accept="application/json,.json" onChange={(event) => void readManifest(event.target.files?.[0])} className="sr-only" />
              <div className="mt-3 flex flex-wrap items-center gap-3">
                <button type="button" onClick={() => fileRef.current?.click()} className="min-h-10 rounded border border-slate-300 px-3 text-sm">Chọn manifest JSON</button>
                <span className="text-sm text-slate-600">{manifestName || "Chưa chọn file"}</span>
                <button type="button" disabled={!manifest || pending !== null || apiUnavailable} onClick={() => void runAction("validate", () => lifecycleApi.validateManifest(manifest))} className="min-h-10 rounded bg-slate-900 px-3 text-sm font-medium text-white disabled:opacity-40">Validate manifest</button>
              </div>
              {validation && <div className="mt-3 border-t border-slate-100 pt-3 text-sm"><p>Validation: {validation.valid ? "Hợp lệ" : "Bị chặn"}</p><p>Digest: <code className="break-all">{validation.digest || "--"}</code></p><p>Scoring: {validation.scoring_version || "--"}</p>{validation.blockers.map((blocker) => <p key={blocker} className="mt-1 text-rose-800">{blocker}</p>)}</div>}
              <p className="mt-3 text-sm text-slate-600">Roster mapping, scoring snapshot và quyền chỉ được chấp nhận theo kết quả backend. Trang không suy diễn mapping theo tên lớp.</p>
            </section>

            <section className="border border-slate-200 bg-white p-4">
              <h2 className="font-semibold">Maintenance & reset</h2>
              <p className="mt-2 text-sm text-slate-600">Maintenance chỉ được đổi qua operation server; reload giữ trạng thái do server trả về.</p>
              <label htmlFor="maintenance-cutoff" className="mt-3 block text-sm">Thời điểm cutoff</label>
              <input id="maintenance-cutoff" type="datetime-local" value={maintenanceCutoff} onChange={(event) => setMaintenanceCutoff(event.target.value)} className="mt-1 min-h-10 w-full rounded border border-slate-300 px-3" />
              <div className="mt-3 flex flex-wrap gap-2">
                <button type="button" disabled={!resetEnabled || pending !== null || apiUnavailable} onClick={() => void runAction("maintenance", () => lifecycleApi.maintenance({ cutoff_at: maintenanceCutoff ? new Date(maintenanceCutoff).toISOString() : undefined, operation_id: crypto.randomUUID() }))} className="min-h-10 rounded border border-slate-300 px-3 text-sm disabled:opacity-40">Lập maintenance</button>
                <button type="button" disabled={!resetEnabled || pending !== null || apiUnavailable} onClick={() => void runAction("reset", () => lifecycleApi.startReset({ school_year_id: Number(targetYearId), operation_id: crypto.randomUUID() }))} className="min-h-10 rounded bg-rose-700 px-3 text-sm font-medium text-white disabled:opacity-40">Bắt đầu reset</button>
                <button type="button" disabled={!resumeEnabled || pending !== null || apiUnavailable} onClick={() => activeOperation && void runAction("resume", () => lifecycleApi.resume(activeOperation.operation_id))} className="min-h-10 rounded border border-slate-300 px-3 text-sm disabled:opacity-40">Resume operation</button>
              </div>
              {activeOperation?.status === "BLOCKED" && <p className="mt-3 text-sm text-rose-800">Operation đang bị chặn. Chỉ backend mới có thể cập nhật blocker hoặc phase.</p>}
              {activeOperation?.status === "RETRYABLE_FAILURE" && <p className="mt-3 text-sm text-amber-900">Có thể gửi yêu cầu resume operation hiện tại; không tạo operation mới.</p>}
            </section>

            <section className="border border-slate-200 bg-white p-4">
              <h2 className="font-semibold">Seed & activation gate</h2>
              <p className="mt-2 text-sm text-slate-600">UI không có lệnh đánh dấu reset hoàn tất hoặc đặt lifecycle thành ACTIVE.</p>
              <button type="button" disabled={!manifest || !validation?.valid || status?.state !== "INITIALIZING" || pending !== null || apiUnavailable} onClick={() => manifest && void runAction("seed", () => lifecycleApi.bootstrap(manifest))} className="mt-3 min-h-10 rounded border border-slate-300 px-3 text-sm disabled:opacity-40">Gửi seed qua backend</button>
              <p className="mt-3 text-sm">Activation gate: {activateEnabled ? "backend cho phép" : "đang bị khóa"}</p>
              <button type="button" disabled={!activateEnabled || pending !== null || apiUnavailable} onClick={() => void runAction("activate", () => lifecycleApi.activate())} className="mt-3 min-h-10 rounded bg-emerald-700 px-3 text-sm font-medium text-white disabled:opacity-40">Yêu cầu backend kích hoạt</button>
              <p className="mt-1 text-sm text-slate-500">Activation chỉ xảy ra sau khi backend xác nhận toàn bộ postcondition. Giao diện không gọi transition trực tiếp.</p>
            </section>
          </div>
        </section>
      </main>
      <Footer />
    </div>
  )
}
