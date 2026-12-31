import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"
import { api } from "../../api/api"
import { useAuth } from "../../auth/AuthContext"

import Navbar from "../../components/Navbar"
import SignatureDisplay from "../../components/SignatureDisplay"
import DutyEvidencePanel from "../../components/DutyEvidencePanel"
import Footer from "../../components/Footer"
import toast from "react-hot-toast"
import { formatDutyStatus, formatRevisionAction, formatRevisionDetails } from "../../utils/dutyFormat"
import { usePageTitle } from "../../utils/usePageTitle"
import { useDutyOffline } from "../../offline/duty/DutyOfflineContext"
import type { OfflineDutySession } from "../../offline/duty/types"
import { dutyTotalScore } from "../../dutyCore"
import { effectiveViolationScore } from "../../utils/dutyViolations"

type Assignment = {
  red_class: string
  duty_class: string
}

type Week = {
  id?: number
  week_number: number
  start_date: string
  end_date: string
}

type ScheduleRes = {
  week: Week
  assignments: Assignment[]
}

type DutySessionListItem = {
  id: number
  date: string
  red_class: string
  duty_class: string
  status: "draft" | "signed"
  total_score?: number
  violation_score?: number
  bonus_points?: number
  signature_svg?: string | null
  confirmation_method?: string | null
}

export default function CoDoDashboard() {
  usePageTitle("EDP | Cờ đỏ")
  const { user: authUser, isOffline } = useAuth()
  const { repository, syncNow, offlineEnabled, status, retryFailed, discardQuarantinedQueue } = useDutyOffline()

  const [time, setTime] = useState("")
  const [date, setDate] = useState("")

  const [className, setClassName] = useState("")
  const [dutyClassCurrent, setDutyClassCurrent] = useState<string | null>(null)
  const [dutyClassView, setDutyClassView] = useState<string | null>(null)

  const [weeks, setWeeks] = useState<Week[]>([])
  const [weekId, setWeekId] = useState<number | null>(null)
  const [prevWeekId, setPrevWeekId] = useState<number | null>(null)
  const [week, setWeek] = useState<Week | null>(null)
  const [myWeekSessions, setMyWeekSessions] = useState<DutySessionListItem[]>([])
  const [detailId, setDetailId] = useState<number | null>(null)
  const [detail, setDetail] = useState<any>(null)

  const navigate = useNavigate()
  const dashboardReady = !!className && (week !== null || weeks.length > 0)

  useEffect(() => {
    setClassName(authUser?.class_name || "")
  }, [authUser?.class_name])

  useEffect(() => {
    const timer = setInterval(() => {
      const now = new Date()

      const h = String(now.getHours()).padStart(2, "0")
      const m = String(now.getMinutes()).padStart(2, "0")
      const s = String(now.getSeconds()).padStart(2, "0")

      const d = String(now.getDate()).padStart(2, "0")
      const mo = String(now.getMonth() + 1).padStart(2, "0")
      const y = now.getFullYear()

      setTime(`${h}:${m}:${s}`)
      setDate(`${d}/${mo}/${y}`)
    }, 1000)

    return () => clearInterval(timer)
  }, [])

  useEffect(() => {
    if (!className || isOffline) return
    loadSchedule()
    loadWeeks()
  }, [className, isOffline])

  useEffect(() => {
    if (!weekId || isOffline) return
    void loadMyWeek(weekId)
  }, [weekId, isOffline])

  useEffect(() => {
    if (!isOffline || !offlineEnabled) return
    void repository.getBootstrap().then(async (cached) => {
      if (!cached) return
      setClassName(cached.ownerClass)
      setDutyClassCurrent(cached.dutyClass)
      setDutyClassView(cached.dutyClass)
      setWeek(cached.week)
      setWeeks([cached.week])
      setWeekId(cached.week.id)
      await loadCachedWeek(cached.week.id)
    })
  }, [isOffline, offlineEnabled, repository])

  useEffect(() => {
    if (!className || !dutyClassCurrent || !week?.id) return
    void repository.saveBootstrap({
      ownerClass: className,
      dutyClass: dutyClassCurrent,
      week: week as Required<Week>,
    })
  }, [className, dutyClassCurrent, repository, week])

  async function loadSchedule() {
    try {
      const res = await api.get("/schedule")

      const data: ScheduleRes = res.data

      setWeek(data.week)

      const row = data.assignments.find(
        (a) => a.red_class === className,
      )

      if (row) {
        setDutyClassCurrent(row.duty_class)
        if (data.week?.id) {
          await repository.saveBootstrap({
            ownerClass: className,
            dutyClass: row.duty_class,
            week: data.week as Required<Week>,
          })
        }
      } else {
        setDutyClassCurrent(null)
      }
    } catch (err) {
      console.error(err)
    }
  }

  async function loadWeeks() {
    try {
      const res = await api.get("/duty/co_do/weeks")
      const list: Week[] = res.data.weeks || []
      setWeeks(list)

      const latest = list[0] || null
      const previous = list[1] || null

      setPrevWeekId(previous?.id ?? null)
      setWeekId(latest?.id ?? null)
    } catch (err) {
      console.error(err)
    }
  }

  async function loadMyWeek(id: number) {
    try {
      const res = await api.get(`/duty/co_do/week/${id}`)
      setWeek(res.data.week || null)
      const sessions: DutySessionListItem[] = res.data.sessions || []
      setMyWeekSessions(sessions)
      setDutyClassView(res.data.duty_class || null)
      const cached = await Promise.allSettled(sessions.filter((item) => item.red_class === className).map((item) => repository.cacheServerSession(item, undefined, res.data.week)))
      if (cached.some((result) => result.status === "rejected")) console.warn("Không thể lưu một số phiếu trên thiết bị.")
    } catch (err) {
      console.error(err)
      await loadCachedWeek(id)
    }
  }

  async function loadCachedWeek(id?: number) {
    const cachedSessions = await repository.listSessions()
    const sessions = cachedSessions
      .filter((item) => !id || Number(item.week.id) === Number(id))
      .map((item: OfflineDutySession): DutySessionListItem => ({
        id: item.serverId || item.localId,
        date: item.date,
        red_class: item.redClass,
        duty_class: item.dutyClass,
        status: item.status,
        total_score: dutyTotalScore(item.violations, item.bonusPoints),
        violation_score: dutyTotalScore(item.violations, 0),
        bonus_points: item.bonusPoints,
      }))
    setMyWeekSessions(sessions)
    if (sessions[0]) setDutyClassView(sessions[0].duty_class)
  }

  async function startDutyNow() {
    try {
      const existing = await repository.findCurrentLocalSession()
      const session = existing || await repository.createSession()
      void syncNow()
      navigate(`/co_do/duty/${session.serverId || session.localId}`)
    } catch (err: any) {
      console.error(err)
      const msg = err instanceof Error && err.message === "OFFLINE_DATA_NOT_READY"
        ? "Thiết bị chưa sẵn sàng làm việc ngoại tuyến."
        : err instanceof Error && err.message === "OFFLINE_GENERATION_UNAVAILABLE"
          ? "Thiết bị chưa có generation an toàn. Hãy tải lại bootstrap trước khi tạo thao tác ngoại tuyến."
        : err instanceof Error && err.message === "OFFLINE_DUTY_DISABLED"
          ? "Chế độ ngoại tuyến đang tắt. Hãy kết nối mạng để đi trực trực tuyến."
          : err?.response?.data?.error || "Không thể bắt đầu ca trực"
      toast.error(msg)
    }
  }

  function weekday(dateStr: string) {
    if (!dateStr) return ""
    const [y, m, d] = dateStr.split("-").map(Number)
    const dt = new Date(y, (m || 1) - 1, d || 1)
    return dt.toLocaleDateString("vi-VN", { weekday: "short" })
  }

  function weekLabelById(id: number | null) {
    if (!id) return "Tuần ?"
    const found = weeks.find((w) => Number(w.id) === Number(id))
    return found?.week_number ? `Tuần ${found.week_number}` : "Tuần ?"
  }

  const latestWeek = weeks[0] || null

  async function openDetail(id: number) {
    if (isOffline) {
      const session = myWeekSessions.find((item) => item.id === id)
      if (session?.red_class === className) { navigate(`/co_do/duty/${id}`); return }
      toast("Chi tiết phiếu cần kết nối mạng")
      return
    }

    setDetailId(id)
    setDetail(null)
    try {
      const res = await api.get(`/duty/my/session/${id}`)
      setDetail(res.data)
    } catch (err) {
      console.error(err)
      toast.error("Không tải được phiếu")
      setDetailId(null)
    }
  }

  function editSession(id: number) {
    if (isOffline) {
      toast("Chức năng chỉnh sửa cần kết nối mạng")
      return
    }

    navigate(`/co_do/duty/${id}`)
  }

  function formatDate(date: string) {
    if (!date) return ""

    const [y, m, d] = date.split("-")

    return `${d}/${m}/${y}`
  }

  return (
    <div className="edp-mobile-shell flex flex-col bg-slate-50">
      <Navbar />

      <div className="flex-1 max-w-md mx-auto w-full px-4 pt-4 pb-28 space-y-4">
        {["error", "maintenance", "stale", "quarantined"].includes(status.phase) && status.lastError && (
          <div role="alert" className={`rounded-2xl border p-4 text-sm ${status.phase === "stale" || status.phase === "quarantined" ? "border-rose-200 bg-rose-50 text-rose-900" : status.phase === "maintenance" ? "border-amber-200 bg-amber-50 text-amber-900" : "border-slate-200 bg-slate-100 text-slate-800"}`}>
            <p className="font-semibold">
              {status.phase === "stale" ? "Hàng đợi năm học cũ đã cách ly" : status.phase === "quarantined" ? "Cần xử lý hàng đợi cũ" : status.phase === "maintenance" ? "Đang bảo trì" : "Phiếu chưa đồng bộ"}
            </p>
            <p className="mt-1">{status.lastError}</p>
            {status.phase === "stale" || status.phase === "quarantined" ? (
              <>
                <p className="mt-1">Thao tác đã cách ly sẽ không được gửi lại hoặc đổi generation. Xóa hàng đợi này sẽ bỏ dữ liệu chưa đồng bộ trên thiết bị rồi tải bootstrap mới.</p>
                <button type="button" onClick={() => void discardQuarantinedQueue()} className="mt-2 min-h-10 rounded-xl bg-rose-700 px-3 font-semibold text-white">Xóa hàng đợi cách ly và tải lại</button>
              </>
            ) : status.phase === "maintenance" ? (
              <button type="button" onClick={() => void retryFailed()} className="mt-2 min-h-10 rounded-xl bg-amber-800 px-3 font-semibold text-white">Thử lại sau bảo trì</button>
            ) : (
              <button type="button" onClick={() => void retryFailed()} className="mt-2 font-semibold underline">Thử đồng bộ lại</button>
            )}
          </div>
        )}
        <div className="overflow-hidden rounded-[28px] bg-gradient-to-br from-[#2e77df] via-[#2b6fd0] to-[#1f5fc0] text-white shadow-[0_18px_42px_rgba(30,64,175,0.28)]">
          <div className="p-5">
            <div className="flex items-start gap-3">
              <div>
                <div className="text-xs font-semibold uppercase tracking-[0.14em] opacity-80">
                  Xin chào
                </div>
                <div className="mt-1 text-2xl font-semibold tracking-tight">
                  Cờ đỏ lớp {className || "--"}
                </div>
              </div>
            </div>

            {dashboardReady ? (
              <div className="mt-5 flex items-end justify-between gap-3">
                <div>
                  <div className="text-4xl font-semibold tracking-tight tabular-nums">
                    {time}
                  </div>
                  <div className="mt-1 text-sm opacity-85">
                    {date}
                  </div>
                </div>
                <div className="rounded-2xl bg-white/12 px-4 py-3 text-right">
                  <div className="text-[11px] uppercase tracking-[0.12em] opacity-75">
                    Phiếu tuần
                  </div>
                  <div className="mt-1 text-sm font-semibold">
                    {latestWeek ? `Tuần ${latestWeek.week_number}` : "Đang tải"}
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-5 grid gap-3">
                <div className="h-12 w-36 rounded-2xl bg-white/15 animate-pulse" />
                <div className="h-4 w-28 rounded-full bg-white/15 animate-pulse" />
              </div>
            )}
          </div>
        </div>

        <div className="rounded-[28px] bg-white p-5 shadow-sm ring-1 ring-blue-50">
          <div className="text-sm text-gray-600">Chọn tuần</div>
          <div className="mt-3 flex gap-2 overflow-x-auto pb-1 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <button
              onClick={() => latestWeek?.id && setWeekId(latestWeek.id)}
              className={`min-h-12 shrink-0 rounded-2xl px-4 py-3 text-sm font-semibold shadow-sm transition active:scale-[0.98] ${
                weekId === latestWeek?.id
                  ? "bg-[#2e77df] text-white"
                  : "bg-white text-gray-900 ring-1 ring-blue-50 hover:bg-gray-50"
              }`}
            >
              {latestWeek ? `Tuần ${latestWeek.week_number}` : "Tuần ?"}
            </button>
            {prevWeekId && (
              <button
                onClick={() => setWeekId(prevWeekId)}
                className={`min-h-12 shrink-0 rounded-2xl px-4 py-3 text-sm font-semibold shadow-sm transition active:scale-[0.98] ${
                  weekId === prevWeekId
                    ? "bg-[#2e77df] text-white"
                    : "bg-white text-gray-900 ring-1 ring-blue-50 hover:bg-gray-50"
                }`}
              >
                {weekLabelById(prevWeekId)}
              </button>
            )}
          </div>
          {week ? (
            <>
              <div className="mt-4 text-xl font-semibold text-[#2e77df]">
                Tuần {week.week_number}
              </div>
              <div className="mt-1 text-sm text-gray-500">
                {formatDate(week.start_date)} - {formatDate(week.end_date)}
              </div>
            </>
          ) : !dashboardReady ? (
            <div className="mt-4 space-y-2">
              <div className="h-5 w-32 rounded-full bg-slate-100 animate-pulse" />
              <div className="h-4 w-48 rounded-full bg-slate-100 animate-pulse" />
            </div>
          ) : (
            <div className="mt-2 text-sm text-gray-600">Chưa có dữ liệu tuần.</div>
          )}
        </div>

        <div className="rounded-[28px] bg-white p-5 shadow-sm ring-1 ring-blue-50">
          <div className="text-sm text-gray-600">
            Lớp trực
          </div>

          <div className="mt-1 text-3xl font-semibold text-[#2e77df]">
            {dutyClassView ? dutyClassView : "--"}
          </div>

          {!dutyClassView && (
            <div className="mt-2 text-xs text-gray-500">
              Chưa có lịch trực cho lớp bạn trong tuần đang xem.
            </div>
          )}
        </div>

        <div className="sticky bottom-[calc(env(safe-area-inset-bottom)+0.75rem)] z-30">
          <button
            onClick={startDutyNow}
            disabled={!dutyClassCurrent}
            className="block w-full min-h-14 rounded-[20px] bg-[#2e77df] px-4 py-4 text-center text-[15px] font-semibold text-white shadow-[0_12px_28px_rgba(46,119,223,0.24)] transition hover:bg-[#1f5fc0] active:scale-[0.98] disabled:opacity-50"
          >
            Bắt đầu trực
          </button>
        </div>

        <div className="rounded-[28px] bg-white p-5 shadow-sm ring-1 ring-blue-50">
          <div className="flex items-center gap-3">
            <div className="text-sm font-semibold text-gray-900">
              Phiếu trực trong tuần
            </div>
            <div className="ml-auto text-xs text-gray-500">
              {myWeekSessions.length} phiếu
            </div>
          </div>

          {myWeekSessions.length === 0 ? (
            <div className="mt-3 text-sm text-gray-600">
              Chưa có phiếu trực trong tuần đang xem.
            </div>
          ) : (
            <div className="mt-3 space-y-2">
              {myWeekSessions.map((s: any) => (
                <button
                  key={s.id}
                  onClick={() => void openDetail(s.id)}
                  className="w-full rounded-2xl border border-blue-100 bg-white px-4 py-3 text-left shadow-sm transition hover:bg-slate-50 active:scale-[0.99]"
                >
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="text-[15px] font-semibold text-gray-900">
                        {weekday(s.date)} {formatDate(s.date)}: Cờ đỏ {s.red_class} trực {s.duty_class}
                      </div>
                      <div className="mt-0.5 text-xs text-gray-500">
                        Tổng điểm:{" "}
                        <span
                          className={`font-semibold ${
                            Number(s.total_score) >= 0 ? "text-emerald-700" : "text-red-600"
                          }`}
                        >
                          {Number(s.total_score) > 0
                            ? `+${s.total_score}`
                            : String(s.total_score)}
                        </span>{" "}
                        | Vi phạm:{" "}
                        <span className="font-semibold text-gray-700">
                          {Number(s.violation_score) > 0
                            ? `+${s.violation_score}`
                            : String(s.violation_score)}
                        </span>{" "}
                        | Điểm cộng:{" "}
                        <span className="font-semibold text-[#2e77df]">
                          +{s.bonus_points || 0}
                        </span>
                      </div>
                    </div>
                    <div className="shrink-0">
                      {s.status === "signed" ? (
                        <span className="rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700">
                          Đã ký
                        </span>
                      ) : (
                        <span className="rounded-full bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-blue-700">
                          Nháp
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>

        {detailId != null && (
          <div className="fixed inset-0 z-50">
            <div
              className="absolute inset-0 bg-black/50"
              onClick={() => {
                setDetailId(null)
                setDetail(null)
              }}
            />
            <div className="absolute inset-x-0 bottom-0 mx-auto w-full max-w-md rounded-t-3xl bg-white p-5 shadow-2xl">
              <div className="flex items-center gap-2">
                <div className="text-base font-semibold text-gray-900">
                  Phiếu trực
                </div>
                <button
                  className="ml-auto rounded-full bg-gray-100 px-3 py-1 text-xs font-semibold text-gray-700"
                  onClick={() => {
                    setDetailId(null)
                    setDetail(null)
                  }}
                >
                  Đóng
                </button>
              </div>

              {!detail ? (
                <div className="mt-3 text-sm text-gray-600">Đang tải...</div>
              ) : (
                <div className="mt-3 max-h-[70vh] overflow-y-auto space-y-4 pb-2">
                  {(() => {
                    const vio = (detail.violations || []).reduce(
                      (sum: number, v: any) => sum + effectiveViolationScore(v),
                      0,
                    )
                    const bonus = Number(detail.session?.bonus_points || 0)
                    const total = totalDutyScore(vio, bonus)
                    return (
                      <div className="grid grid-cols-3 gap-2">
                        <div className="rounded-2xl bg-slate-50 p-3">
                          <div className="text-[11px] text-gray-500">Vi phạm</div>
                          <div className="mt-0.5 text-sm font-semibold text-gray-900">
                            {vio > 0 ? `+${vio}` : String(vio)}
                          </div>
                        </div>
                        <div className="rounded-2xl bg-slate-50 p-3">
                          <div className="text-[11px] text-gray-500">Cộng sổ đầu bài</div>
                          <div className="mt-0.5 text-sm font-semibold text-[#2e77df]">
                            +{bonus}
                          </div>
                        </div>
                        <div className="rounded-2xl bg-slate-50 p-3">
                          <div className="text-[11px] text-gray-500">Tổng điểm</div>
                          <div
                            className={`mt-0.5 text-sm font-semibold ${
                              total >= 0 ? "text-emerald-700" : "text-red-600"
                            }`}
                          >
                            {total > 0 ? `+${total}` : String(total)}
                          </div>
                        </div>
                      </div>
                    )
                  })()}

                  <div className="rounded-2xl bg-slate-50 p-4">
                    <div className="text-sm font-semibold text-gray-900">
                      {weekday(detail.session.date)} {formatDate(detail.session.date)}: Cờ đỏ {detail.session.red_class} trực {detail.session.duty_class}
                    </div>
                    <div className="mt-1 text-xs text-gray-600">
                      Trạng thái: {formatDutyStatus(detail.session.status)}
                    </div>
                    {detail.session.red_class !== className && <p className="mt-2 text-xs text-gray-600">Phiếu do lớp cờ đỏ khác ghi nhận; bạn chỉ có quyền xem.</p>}
                    {detail.session.red_class === className && <div className="mt-3 flex gap-2">
                      <button
                        onClick={() => editSession(detail.session.id)}
                        className="rounded-2xl bg-[#2e77df] px-4 py-2.5 text-sm font-semibold text-white shadow-sm"
                      >
                        Chỉnh sửa / Ký lại
                      </button>
                    </div>}
                  </div>

                  <div className="overflow-hidden rounded-2xl ring-1 ring-blue-100 bg-slate-50">
                    {detail.session.signature_svg ? (
                      <SignatureDisplay svg={detail.session.signature_svg} />
                    ) : (
                      <div className="h-40 flex items-center justify-center text-sm text-gray-500">
                        {detail.session.confirmation_method === "legacy_photo" ? "Đã xác nhận bằng ảnh chụp khuôn mặt" : detail.session.confirmation_method === "admin_override" ? "Admin override" : "Chưa có chữ ký"}
                      </div>
                    )}
                  </div>

                  <DutyEvidencePanel sessionId={Number(detail.session.id)} readOnly />
                  <div className="space-y-2">
                    <div className="text-sm font-semibold text-gray-900">Lịch sử chỉnh sửa</div>
                    {detail.revisions?.length ? detail.revisions.map((revision: any) => (
                      <div key={revision.id} className="rounded-xl border border-blue-100 p-3 text-xs">
                        <div className="text-gray-500">{revision.created_at} · {revision.actor_role || "Hệ thống"}</div>
                        <div className="font-semibold">{formatRevisionAction(revision.action)}</div>
                        {formatRevisionDetails(revision) && <div className="mt-1 text-gray-600">{formatRevisionDetails(revision)}</div>}
                      </div>
                    )) : <div className="text-sm text-gray-600">Chưa có.</div>}
                  </div>

                  <div className="space-y-2">
                    <div className="text-sm font-semibold text-gray-900">Vi phạm</div>
                    {detail.violations.length === 0 ? (
                      <div className="text-sm text-gray-600">Không có vi phạm.</div>
                    ) : (
                      detail.violations.map((v: any) => (
                        <div key={v.id} className="rounded-2xl border border-blue-100 bg-white px-4 py-3">
                          <div className="text-[15px] font-semibold text-gray-900">{v.name}</div>
                          <div className="mt-0.5 text-xs text-gray-500">{v.category} | x{v.quantity} ({v.score_delta})</div>
                          {v.note ? <div className="mt-1 text-xs text-gray-600">Ghi chú: {v.note}</div> : null}
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <Footer />
    </div>
  )
}
