import { useEffect, useMemo, useRef, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import { api } from "../../api/api"

import Navbar from "../../components/Navbar"
import Footer from "../../components/Footer"
import RuleSelector, { type RuleType } from "../../components/RuleSelector"
import CodoDutySignSheet from "../../components/CodoDutySignSheet"
import SignatureDisplay from "../../components/SignatureDisplay"
import DutyEvidencePanel from "../../components/DutyEvidencePanel"

import toast from "react-hot-toast"
import { localISODate } from "../../utils/dateLocal"
import { usePageTitle } from "../../utils/usePageTitle"
import useKeyboardInsets from "../../utils/useKeyboardInsets"
import { useAuth } from "../../auth/AuthContext"
import { useDutyOffline } from "../../offline/duty/DutyOfflineContext"
import { DUTY_STORAGE_CHANGED_EVENT } from "../../offline/duty/storage"
import type { OfflineDutySession, OfflineDutyViolation } from "../../offline/duty/types"
import { dutyTotalScore, effectiveViolationScore } from "../../dutyCore"

type Violation = {
  id: number
  serverId?: number
  clientId?: string
  rule_id: number
  name: string
  quantity: number
  note: string
  score_delta: number
}

type Week = {
  id: number
  week_number: number
  start_date: string
  end_date: string
}

type Assignment = {
  red_class: string
  duty_class: string
}

export default function CodoDuty() {
  usePageTitle("EDP | Phiếu trực")
  useKeyboardInsets()
  const params = useParams()
  const routeSessionId = params.id ? Number(params.id) : null
  const navigate = useNavigate()
  const { user: authUser } = useAuth()
  const { repository, syncNow, offlineEnabled } = useDutyOffline()

  const [time, setTime] = useState(new Date())

  const [loading, setLoading] = useState(true)
  const bootedRef = useRef(false)

  const [className, setClassName] = useState("")
  const [week, setWeek] = useState<Week | null>(null)
  const [dutyClass, setDutyClass] = useState<string | null>(null)

  const [session, setSession] = useState<any>(null)

  const [rules, setRules] = useState<RuleType[]>([])
  const [violations, setViolations] = useState<Violation[]>([])

  const [ruleId, setRuleId] = useState<number | null>(null)
  const [quantity, setQuantity] = useState(1)
  const [quantityInput, setQuantityInput] = useState("1")
  const [note, setNote] = useState("")
  const [editingViolation, setEditingViolation] = useState<Violation | null>(null)

  const [showSign, setShowSign] = useState(false)

  useEffect(() => {
    boot()

    const timer = setInterval(() => {
      setTime(new Date())
    }, 1000)

    return () => clearInterval(timer)
  }, [])

  // When navigating between duty sessions by id,
  // React may keep this component mounted, so we must reload/reset state on param change.
  useEffect(() => {
    if (!bootedRef.current) return
    ;(async () => {
      setLoading(true)
      try {
        if (routeSessionId) {
          await loadSessionById(routeSessionId)
        } else {
          setSession(null)
          setViolations([])
          await loadUserAndSchedule()
          await loadSession()
        }
      } catch (err) {
        console.error(err)
        toast.error("Không thể tải dữ liệu")
      } finally {
        setLoading(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [routeSessionId])

  useEffect(() => {
    const clientId = session?.clientId as string | undefined
    if (!clientId) return

    let active = true
    let refreshing = false
    const refreshFromDevice = async () => {
      if (refreshing) return
      refreshing = true
      try {
        const value = await repository.getSession(clientId)
        if (!active || !value) return
        setSession(presentSession(value))
        setViolations(value.violations)
        setDutyClass(value.dutyClass)
        setWeek(value.week)
      } finally {
        refreshing = false
      }
    }

    window.addEventListener(DUTY_STORAGE_CHANGED_EVENT, refreshFromDevice)
    return () => {
      active = false
      window.removeEventListener(DUTY_STORAGE_CHANGED_EVENT, refreshFromDevice)
    }
  }, [repository, session?.clientId])

  async function boot() {
    try {
      await loadRules()
      await loadUser()

      if(routeSessionId){
        await loadSessionById(routeSessionId)
      }else{
        await loadUserAndSchedule()
        await loadSession()
      }
    } catch (err) {
      console.error(err)
      toast.error("Không thể tải dữ liệu")
    } finally {
      bootedRef.current = true
      setLoading(false)
    }
  }

  async function loadUser(){
    const cn = authUser?.class_name || ""
    setClassName(cn)
  }

  async function loadRules() {
    setRules(await repository.loadRules() as RuleType[])
  }

  async function loadUserAndSchedule() {
    const cn = className || authUser?.class_name || ""
    if (!navigator.onLine && offlineEnabled) {
      const cached = await repository.getBootstrap()
      setWeek(cached?.week || null)
      setDutyClass(cached?.dutyClass || null)
      return
    }
    if (!navigator.onLine) return
    const sch = await api.get("/schedule")

    setWeek(sch.data?.week || null)

    const row = (sch.data?.assignments || []).find(
      (a: Assignment) => a.red_class === cn,
    )

    setDutyClass(row ? row.duty_class : null)
    if (row && sch.data?.week?.id) {
      await repository.saveBootstrap({ ownerClass: cn, dutyClass: row.duty_class, week: sch.data.week })
    }
  }

  function presentSession(value: OfflineDutySession | null) {
    if (!value) return null
    return {
      ...value,
      id: value.serverId || value.localId,
      client_id: value.clientId,
      red_class: value.redClass,
      duty_class: value.dutyClass,
      bonus_points: value.bonusPoints,
      signed_at: value.signedAt,
      signature_signed_at: value.signatureSignedAt,
      signature_photo_path: value.signaturePhotoPath,
      signature_svg: value.signatureSvg,
      confirmation_method: value.confirmationMethod,
    }
  }

  async function loadSession() {
    const value = await repository.loadCurrentSession()
    if (value) {
      setSession(presentSession(value))
      setViolations(value.violations)
      return
    }

    setSession(null)
    setViolations([])
  }

  async function loadSessionById(id:number){
    const value = await repository.loadSessionById(id)
    setSession(presentSession(value))
    setViolations(value?.violations || [])
    setDutyClass(value?.dutyClass || null)
    setWeek(value?.week || null)
  }

  async function goToCurrentDuty() {
    try {
      const value = await repository.loadCurrentSession()
      const currentId = Number(value?.serverId || value?.localId || 0)

      if (!currentId) {
        toast("Hôm nay chưa có phiếu trực")
        navigate("/co_do/dashboard", { replace: true })
        return
      }

      navigate(`/co_do/duty/${currentId}`, { replace: true })
    } catch (err) {
      console.error(err)
      toast.error("Không thể mở phiếu trực hôm nay")
    }
  }

  async function addViolation() {
    if (!ruleId || !session) return

    const trimmedNote = note.trim()
    if (!trimmedNote) {
      toast.error("Ghi tên học sinh vi phạm hoặc ghi 'Không'")
      return
    }

    const selected = rules.find((item) => item.id === ruleId)
    if (!selected) return
    const next = await repository.addViolation(session as OfflineDutySession, selected, quantity, trimmedNote)
    setSession(presentSession(next))
    setViolations(next.violations)
    void syncNow()

    setRuleId(null)
    setQuantity(1)
    setQuantityInput("1")
    setNote("")

  }

  async function removeViolation(id: number) {
    const violation = violations.find((item) => item.id === id)
    if (!violation || !session) return
    const next = await repository.removeViolation(session as OfflineDutySession, violation as OfflineDutyViolation)
    setSession(presentSession(next))
    setViolations(next.violations)
    void syncNow()
  }

  async function saveViolation() {
    if (!ruleId || !session) return
    const trimmedNote = note.trim()
    if (!trimmedNote) {
      toast.error("Ghi tên học sinh vi phạm hoặc ghi 'Không'")
      return
    }
    const selected = rules.find((item) => item.id === ruleId)
    if (!selected) return

    if (editingViolation) {
      const next = await repository.updateViolation(session as OfflineDutySession, editingViolation as OfflineDutyViolation, selected, quantity, trimmedNote)
      setSession(presentSession(next))
      setViolations(next.violations)
      setEditingViolation(null)
    } else {
      await addViolation()
    }
    void syncNow()
    setRuleId(null)
    setQuantity(1)
    setQuantityInput("1")
    setNote("")
  }

  function beginEditViolation(violation: Violation) {
    setEditingViolation(violation)
    setRuleId(violation.rule_id)
    setQuantity(violation.quantity)
    setQuantityInput(String(violation.quantity))
    setNote(violation.note)
    window.setTimeout(() => document.querySelector<HTMLInputElement>("input[placeholder^='Tên học sinh']")?.scrollIntoView({ block: "center", behavior: "smooth" }), 0)
  }

  function formatDate(d: Date) {
    const day = String(d.getDate()).padStart(2, "0")
    const month = String(d.getMonth() + 1).padStart(2, "0")
    const year = d.getFullYear()

    return `${day}/${month}/${year}`
  }

  function formatTime(d: Date) {
    const h = String(d.getHours()).padStart(2, "0")
    const m = String(d.getMinutes()).padStart(2, "0")
    const s = String(d.getSeconds()).padStart(2, "0")

    return `${h}:${m}:${s}`
  }

  function formatDateISO(date: string) {
    if (!date) return ""
    const [y, m, d] = date.split("-")
    if (!y || !m || !d) return ""
    return `${d}/${m}/${y}`
  }

  // Must be local date (VN). Using toISOString() would use UTC and break around midnight.
  const todayISO = useMemo(() => localISODate(time), [time])
  const viewingDateISO = session?.date || todayISO
  const viewingToday = viewingDateISO === todayISO

  const signed = session?.status === "signed"
  const needsResign = !signed && !!session?.signature_signed_at

  const selectedRule = useMemo(
    () => (ruleId != null ? rules.find((r) => r.id === ruleId) : null),
    [ruleId, rules],
  )

  const bonusPoints = Number(session?.bonus_points || 0)
  const totalScore = dutyTotalScore(violations, 0)
  const totalWithBonus = dutyTotalScore(violations, bonusPoints)

  return (
    <div className="edp-mobile-shell flex flex-col bg-slate-50">
      <Navbar />

      <div className="flex-1 max-w-md mx-auto w-full px-4 pt-4 pb-28 space-y-4">
        <div className="overflow-hidden rounded-[28px] bg-gradient-to-br from-[#2e77df] via-[#2b6fd0] to-[#1f5fc0] text-white shadow-[0_18px_42px_rgba(30,64,175,0.28)]">
          <div className="p-5">
            <div className="text-sm opacity-90">
              {routeSessionId
                ? `Phiếu trực ngày ${formatDateISO(viewingDateISO)}`
                : "Ca trực hôm nay"}
            </div>

            <div className="mt-2 flex items-end justify-between gap-3">
              <div>
                <div className="text-4xl font-semibold tracking-tight tabular-nums">
                  {formatTime(time)}
                </div>
                <div className="mt-1 text-sm opacity-85">{formatDate(time)}</div>
              </div>
              <div className="rounded-2xl bg-white/12 px-4 py-3 text-right">
                <div className="text-[11px] uppercase tracking-[0.12em] opacity-75">
                  Lớp trực
                </div>
                <div className="mt-1 text-sm font-semibold">{dutyClass || "--"}</div>
              </div>
            </div>

            <div className="mt-4 grid grid-cols-2 gap-3">
              <div className="rounded-2xl bg-white/10 px-4 py-3">
                <div className="text-[11px] opacity-80">Lớp cờ đỏ</div>
                <div className="mt-0.5 text-lg font-semibold">{className || "--"}</div>
              </div>

              {week ? (
                <div className="rounded-2xl bg-white/10 px-4 py-3 text-sm">
                  Tuần {week.week_number}
                  <div className="mt-1 text-[11px] opacity-80">
                    {formatDateISO(week.start_date)} - {formatDateISO(week.end_date)}
                  </div>
                </div>
              ) : (
                <div className="rounded-2xl bg-white/10 px-4 py-3 text-sm opacity-85">
                  Đang tải tuần
                </div>
              )}
            </div>

          </div>
        </div>

        {routeSessionId && !viewingToday && (
          <div className="rounded-[28px] bg-white p-4 shadow-sm ring-1 ring-blue-50">
            <div className="flex items-center gap-2">
              <div className="text-sm font-semibold text-gray-900">
                Bạn đang xem phiếu ngày {formatDateISO(viewingDateISO)}
              </div>
              <span className="ml-auto rounded-full bg-amber-50 px-2.5 py-1 text-[11px] font-semibold text-amber-800">
                Phiếu khác ngày
              </span>
            </div>

            <div className="mt-3 flex gap-2">
              <button
                onClick={() => void goToCurrentDuty()}
                className="min-h-12 rounded-2xl bg-[#2e77df] px-4 py-3 text-sm font-semibold text-white shadow-sm active:scale-[0.98]"
              >
                Về phiếu hôm nay
              </button>
              <button
                onClick={() => navigate("/co_do/dashboard")}
                className="min-h-12 rounded-2xl bg-white px-4 py-3 text-sm font-semibold text-gray-900 shadow-sm ring-1 ring-blue-50 active:scale-[0.98]"
              >
                Về Dashboard
              </button>
            </div>
          </div>
        )}

        {loading && (
          <div className="rounded-[28px] bg-white p-5 shadow-sm ring-1 ring-blue-50">
            <div className="space-y-3 animate-pulse">
              <div className="h-4 w-32 rounded-full bg-slate-100" />
              <div className="h-5 w-48 rounded-full bg-slate-100" />
              <div className="h-28 rounded-2xl bg-slate-100" />
            </div>
          </div>
        )}

        {!loading && !session && (
          <div className="rounded-[28px] bg-white p-5 shadow-sm ring-1 ring-blue-50">
            <div className="text-sm font-semibold text-gray-900">Trạng thái</div>
            <div className="mt-1 text-sm text-gray-600">
              {routeSessionId
                ? "Không tìm thấy phiếu trực này."
                : <>Chưa bắt đầu ca trực. Vui lòng bấm <b>Bắt đầu trực</b> từ Dashboard để tạo phiếu cho ngày hôm nay.</>
              }
            </div>
          </div>
        )}

        {session && (
          <DutyEvidencePanel
            session={session as OfflineDutySession}
            onSessionChanged={async () => {
              if (routeSessionId) await loadSessionById(routeSessionId)
              else await loadSession()
            }}
          />
        )}

        {session && (
          <div className="rounded-[28px] bg-white p-5 shadow-sm ring-1 ring-blue-50">
            <div className="flex items-center gap-2">
              <div className="text-sm font-semibold text-gray-900">Vi phạm</div>
              {signed ? (
                <span className="ml-auto rounded-full bg-emerald-50 px-2.5 py-1 text-[11px] font-semibold text-emerald-700">
                  Đã ký
                </span>
              ) : (
                <span className="ml-auto rounded-full bg-blue-50 px-2.5 py-1 text-[11px] font-semibold text-blue-700">
                  Nháp
                </span>
              )}
            </div>

            {needsResign && (
              <div className="mt-3 rounded-2xl bg-amber-50 px-4 py-3 text-sm text-amber-800 ring-1 ring-amber-100">
                Phiếu đã ký trước đó nhưng vừa được chỉnh sửa, cần chụp ảnh và ký lại.
              </div>
            )}

            <div className="mt-3 space-y-3">
              <RuleSelector rules={rules} value={ruleId} onChange={setRuleId} />

              <div className="grid grid-cols-2 gap-3">
                <div className="rounded-2xl border border-blue-100 bg-white px-4 py-3 shadow-sm">
                  <div className="text-[11px] text-gray-500">Số lần</div>
                    <input
                      type="number"
                      min={1}
                      value={quantityInput}
                      onChange={(e) => {
                        setQuantityInput(e.target.value)
                      }}
                      onBlur={() => {
                        const val = Number(quantityInput)

                        if (!quantityInput || isNaN(val) || val < 1) {
                          setQuantity(1)
                          setQuantityInput("1")
                        } else {
                          setQuantity(val)
                          setQuantityInput(String(val))
                        }
                      }}
                      className="mt-1 w-full bg-transparent text-[16px] font-semibold text-gray-900 outline-none"
                    />
                </div>

                <div className="rounded-2xl border border-blue-100 bg-white px-4 py-3 shadow-sm">
                  <div className="text-[11px] text-gray-500">Điểm</div>
                  <div className="mt-1 text-[15px] font-semibold text-gray-900">
                    {selectedRule ? selectedRule.score_delta : "--"}
                  </div>
                </div>
              </div>

              <div className="rounded-2xl border border-blue-100 bg-white px-4 py-3 shadow-sm">
                <div className="text-[11px] text-gray-500">Ghi chú *</div>
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  className="mt-1 w-full bg-transparent text-[16px] text-gray-900 outline-none"
                  placeholder="Tên học sinh vi phạm hoặc ghi 'Không'"
                  required
                  onFocus={(e) => {
                    e.currentTarget.scrollIntoView({
                      block: "center",
                      behavior: "smooth",
                    })
                  }}
                />
              </div>

              <div className="sticky bottom-[calc(env(safe-area-inset-bottom)+0.75rem+var(--edp-keyboard-offset,0px))] z-20 rounded-[24px] bg-white/95 pt-3 backdrop-blur">
                {editingViolation && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingViolation(null)
                      setRuleId(null)
                      setQuantity(1)
                      setQuantityInput("1")
                      setNote("")
                    }}
                    className="mb-2 w-full min-h-11 rounded-2xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700"
                  >
                    Hủy sửa
                  </button>
                )}
                <button
                  onClick={async () => {
                    try {
                      if (!ruleId) {
                        toast.error("Chọn lỗi vi phạm")
                        return
                      }
                      if (!note.trim()) {
                        toast.error("Ghi tên học sinh vi phạm hoặc ghi 'Không'")
                        return
                      }
                      await saveViolation()
                      toast.success(editingViolation ? "Đã sửa vi phạm" : "Đã thêm vi phạm")
                    } catch (err) {
                      console.error(err)
                      toast.error("Không thể thêm vi phạm")
                    }
                  }}
                  className="w-full min-h-14 rounded-2xl bg-[#2e77df] px-4 py-3 text-[15px] font-semibold text-white shadow-sm transition active:scale-[0.98]"
                >
                  {editingViolation ? "Lưu thay đổi" : "Thêm vi phạm"}
                </button>
              </div>
            </div>
          </div>
        )}

        {session && (
          <div className="rounded-[28px] bg-white p-5 shadow-sm ring-1 ring-blue-50">
            <div className="flex items-center gap-2">
              <div className="text-sm font-semibold text-gray-900">
                Danh sách vi phạm
              </div>
              <div className="ml-auto text-xs text-gray-500">
                {violations.length} mục
              </div>
            </div>

            {violations.length === 0 && (
              <div className="mt-3 rounded-2xl border border-dashed border-blue-100 bg-blue-50/30 px-4 py-4 text-sm text-gray-600">
                Chưa có vi phạm nào được ghi nhận.
              </div>
            )}

            <div className="mt-3 space-y-2">
              {violations.map((v) => (
                <div key={v.id} className="rounded-2xl border border-blue-100 bg-white px-4 py-3 shadow-sm">
                  <div className="flex items-start gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[15px] font-semibold text-gray-900">
                        {v.name}
                      </div>
                      <div className="mt-0.5 text-xs text-gray-500">
                        x{v.quantity} ({v.score_delta} mỗi lần)
                      </div>
                      {v.note ? (
                        <div className="mt-1 text-xs text-gray-600">
                          Ghi chú: {v.note}
                        </div>
                      ) : null}
                    </div>

                    <div className="flex flex-col items-end gap-2">
                      <div className="rounded-full bg-red-50 px-2.5 py-1 text-xs font-semibold text-red-600">
                        {effectiveViolationScore(v)}
                      </div>

                      <button
                        onClick={() => beginEditViolation(v)}
                        className="text-xs font-semibold text-[#2e77df]"
                      >
                        Sửa
                      </button>

                      <button
                        onClick={async () => {
                          try {
                            await removeViolation(v.id)
                            toast.success("Đã xóa")
                          } catch (err) {
                            console.error(err)
                            toast.error("Không thể xóa")
                          }
                        }}
                        className="text-xs font-semibold text-red-600"
                      >
                        Xóa
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {session && (
          <div className="rounded-[28px] bg-white p-5 text-center shadow-sm ring-1 ring-blue-50">
            <div className="text-sm text-gray-600">Tổng điểm</div>
            <div
              className={`mt-1 text-4xl font-semibold ${
                totalWithBonus >= 0 ? "text-emerald-700" : "text-red-600"
              }`}
            >
              {totalWithBonus > 0 ? `+${totalWithBonus}` : String(totalWithBonus)}
            </div>

            <div className="mt-3 grid grid-cols-2 gap-3 text-left">
              <div className="rounded-2xl bg-slate-50 px-4 py-3">
                <div className="text-[11px] text-gray-500">Vi phạm</div>
                <div className="mt-0.5 text-sm font-semibold text-gray-900">
                  {totalScore > 0 ? `+${totalScore}` : String(totalScore)}
                </div>
              </div>
              <div className="rounded-2xl bg-slate-50 px-4 py-3">
                <div className="text-[11px] text-gray-500">Cộng sổ đầu bài</div>
                <div className="mt-0.5 text-sm font-semibold text-[#2e77df]">
                  +{bonusPoints}
                </div>
              </div>
            </div>

            <button
              onClick={async () => {
                setShowSign(true)
              }}
              className="mt-4 w-full rounded-2xl bg-emerald-600 px-4 py-3 text-[15px] font-semibold text-white shadow-sm transition"
            >
              {signed ? "Ký lại" : "Ký xác nhận"}
            </button>

            {signed && (
              <div className="mt-3 space-y-2">
                <div className="text-xs text-gray-500">
                  Đã ký xác nhận lúc {session?.signed_at || "--"}
                </div>
                {session?.signature_svg ? (
                  <div className="overflow-hidden rounded-2xl ring-1 ring-blue-100">
                    <SignatureDisplay svg={session.signature_svg} />
                  </div>
                ) : session?.confirmation_method === "admin_override" ? (
                  <div className="text-xs text-gray-500">Admin override</div>
                ) : session?.confirmation_method === "legacy_photo" ? (
                  <div className="text-xs text-gray-500">Đã xác nhận bằng ảnh chụp khuôn mặt</div>
                ) : null}
              </div>
            )}
          </div>
        )}

        <CodoDutySignSheet
          open={showSign && !!session}
          session={session}
          onClose={() => setShowSign(false)}
          onSigned={async () => {
            if (routeSessionId) {
              await loadSessionById(routeSessionId)
            } else {
              await loadSession()
            }
          }}
        />
      </div>

      <Footer />
    </div>
  )
}
