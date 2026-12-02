import { useEffect, useRef, useState } from "react"
import { Navigate } from "react-router-dom"
import toast from "react-hot-toast"

import { api } from "../api/api"
import { useAuth } from "../auth/AuthContext"
import Navbar from "../components/Navbar"
import ClassSelector from "../components/ClassSelector"
import { getDashboardPath } from "../utils/authRoutes"
import { usePageTitle } from "../utils/usePageTitle"
import useKeyboardInsets from "../utils/useKeyboardInsets"
import { getPasskeyErrorMessage, loginWithPasskey } from "../passkeys"
import { useSchool } from "../utils/school"

const roleOptions = [
  { value: "admin", label: "Quản trị" },
  { value: "gvcn", label: "GVCN" },
  { value: "ban_can_su", label: "Ban cán sự" },
  { value: "co_do", label: "Cờ đỏ" },
]

type ClassOption = {
  id: number
  name: string
}

export default function Login() {
  const school = useSchool()
  const [showPasskeyDemo, setShowPasskeyDemo] = useState(false)
  usePageTitle("EDP | Đăng nhập")
  useKeyboardInsets()

  const { user, loading, refresh, isOffline } = useAuth()

  const [role, setRole] = useState("co_do")
  const [classes, setClasses] = useState<ClassOption[]>([])
  const [className, setClassName] = useState("")
  const [username, setUsername] = useState("")
  const [password, setPassword] = useState("")
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)

  const passwordRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (loading || user) return
    loadClasses()
  }, [loading, user])

  if (!loading && user) {
    return <Navigate to={getDashboardPath(user.role)} replace />
  }

  async function loadClasses() {
    try {
      const res = await api.get("/classes")
      setClasses(res.data)
    } catch (err) {
      console.error(err)
    }
  }

  const changeRole = (nextRole: string) => {
    setRole(nextRole)
    setClassName("")
    setUsername("")
    setPassword("")
    setShowPassword(false)

  }

  const submit = async (e?: React.FormEvent) => {
    e?.preventDefault()

    if (submitting) return

    if (isOffline) {
      toast.error("Thiết bị đang ngoại tuyến")
      return
    }

    if (role === "admin") {
      if (!username || !password) {
        toast.error("Vui lòng nhập đủ thông tin")
        return
      }
    } else {
      if (!className) {
        toast.error("Vui lòng chọn lớp")
        return
      }
      if (!password) {
        toast.error("Vui lòng nhập mật khẩu")
        return
      }
    }

    try {
      setSubmitting(true)

      if (role === "admin") {
        await api.post("/auth/admin/login", { username, password })
      } else {
        await api.post("/auth/login", {
          role,
          class_name: className,
          password,
        })
      }

      if (!school.demoMode) sessionStorage.setItem("edp:prompt-passkey-enrollment", "1")
      await refresh()
      window.location.href = getDashboardPath(role)
    } catch (err: unknown) {
      const response = err as { response?: { status?: number; data?: { error?: string } } }
      toast.error(response.response?.status === 429 ? "Quá nhiều lần đăng nhập. Vui lòng thử lại sau." : "Sai thông tin đăng nhập")
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className="edp-mobile-shell bg-slate-50 text-slate-900">
      <Navbar />

      <main className="mx-auto flex min-h-[calc(100dvh-4rem)] max-w-lg items-start px-4 py-4 sm:items-center sm:px-6 sm:py-8">
        <form
          onSubmit={submit}
          className="edp-mobile-panel edp-fade-up w-full overflow-y-auto rounded-[28px] p-5 shadow-[0_12px_36px_rgba(15,23,42,0.08)] sm:p-8"
          style={{
            maxHeight: "calc(100dvh - 5rem)",
            paddingBottom:
              "calc(1.25rem + env(safe-area-inset-bottom) + var(--edp-keyboard-offset, 0px))",
          }}
        >
          <div className="space-y-2">
            <p className="text-sm font-semibold uppercase tracking-[0.14em] text-[#2e77df]">
              Đăng nhập
            </p>
            <p className="max-w-[34ch] text-[15px] leading-6 text-slate-500">
              Chọn vai trò rồi nhập thông tin đăng nhập.
            </p>
          </div>

          <div className="mt-6 grid grid-cols-2 gap-2">
            {roleOptions.map((option) => {
              const active = role === option.value
              return (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => changeRole(option.value)}
                  className={`min-h-14 rounded-2xl border px-4 py-3 text-[15px] font-semibold transition active:scale-[0.98] ${active
                    ? "border-[#2e77df] bg-[#eff6ff] text-[#2e77df]"
                    : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
                    }`}
                  aria-pressed={active}
                >
                  {option.label}
                </button>
              )
            })}
          </div>

          <div className="mt-6 space-y-4">
            {role === "admin" ? (
              <>
                <div>
                  <label className="mb-1.5 block text-sm font-medium text-slate-700">
                    Tên người dùng
                  </label>
                  <input
                    className="edp-input w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 text-slate-900 shadow-sm outline-none transition placeholder:text-slate-400 focus:border-[#2e77df] focus:ring-2 focus:ring-blue-100"
                    placeholder="Tên đăng nhập"
                    value={username}
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => setUsername(e.target.value)}
                    onFocus={(e) => {
                      e.currentTarget.scrollIntoView({
                        block: "center",
                        behavior: "smooth",
                      })
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault()
                        passwordRef.current?.focus()
                      }
                    }}
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-sm font-medium text-slate-700">
                    Mật khẩu
                  </label>
                  <div className="relative">
                    <input
                      ref={passwordRef}
                      type={showPassword ? "text" : "password"}
                      className="edp-input w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 pr-16 text-slate-900 shadow-sm outline-none transition placeholder:text-slate-400 focus:border-[#2e77df] focus:ring-2 focus:ring-blue-100"
                      placeholder="Mật khẩu"
                      value={password}
                      autoComplete="current-password"
                      onChange={(e) => setPassword(e.target.value)}
                      onFocus={(e) => {
                        e.currentTarget.scrollIntoView({
                          block: "center",
                          behavior: "smooth",
                        })
                      }}
                    />
                    <button
                      type="button"
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full px-3 py-1.5 text-sm font-semibold text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 active:scale-[0.98]"
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      {showPassword ? "Ẩn" : "Hiện"}
                    </button>
                  </div>
                </div>
              </>
            ) : (
              <>
                <div>
                  <label className="mb-1.5 block text-sm font-medium text-slate-700">
                    Lớp
                  </label>
                  <ClassSelector
                    classes={classes}
                    value={className}
                    onChange={(name) => {
                      setClassName(name)
                      if (school.demoMode && (name === "10A1" || name === "10A2")) {
                        const prefix = role === "co_do" ? "Cd" : role === "gvcn" ? "Gvcn" : "Bcs"
                        setPassword(prefix + name.toLowerCase())
                      }
                    }}
                  />
                </div>

                <div>
                  <label className="mb-1.5 block text-sm font-medium text-slate-700">
                    Mật khẩu
                  </label>
                  <div className="relative">
                    <input
                      ref={passwordRef}
                      type={showPassword ? "text" : "password"}
                      className="edp-input w-full rounded-2xl border border-slate-200 bg-white px-4 py-3 pr-16 text-slate-900 shadow-sm outline-none transition placeholder:text-slate-400 focus:border-[#2e77df] focus:ring-2 focus:ring-blue-100"
                      placeholder="Mật khẩu"
                      value={password}
                      autoComplete="current-password"
                      onChange={(e) => setPassword(e.target.value)}
                      onFocus={(e) => {
                        e.currentTarget.scrollIntoView({
                          block: "center",
                          behavior: "smooth",
                        })
                      }}
                    />
                    <button
                      type="button"
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-full px-3 py-1.5 text-sm font-semibold text-slate-500 transition hover:bg-slate-100 hover:text-slate-700 active:scale-[0.98]"
                      onClick={() => setShowPassword((v) => !v)}
                    >
                      {showPassword ? "Ẩn" : "Hiện"}
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>

          <button
            type="submit"
            disabled={submitting}
            aria-busy={submitting}
            className="mt-6 min-h-14 w-full rounded-2xl bg-[#2e77df] px-4 py-3 text-[15px] font-semibold text-white shadow-sm transition hover:bg-[#245fc0] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? "Đang đăng nhập..." : "Đăng nhập"}
          </button>

          <button
            type="button"
            disabled={submitting}
            onClick={async () => {
              if (school.demoMode) { setShowPasskeyDemo(true); return }
              try {
                setSubmitting(true)
                const result = await loginWithPasskey()
                toast.success("Đăng nhập bằng Passkey thành công.")
                await refresh()
                window.location.href = getDashboardPath(result.data.role)
              } catch (err) {
                toast.error(getPasskeyErrorMessage(err, "Xác thực Passkey thất bại."))
              } finally {
                setSubmitting(false)
              }
            }}
            className="mt-3 min-h-14 w-full rounded-2xl border border-[#2e77df] bg-white px-4 py-3 text-[15px] font-semibold text-[#2e77df] shadow-sm transition hover:bg-blue-50 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
          >
            Đăng nhập bằng Passkey
          </button>
        </form>
      </main>
      {showPasskeyDemo && <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="demo-passkey-title"><div className="w-full max-w-md rounded-3xl bg-white p-6 shadow-xl"><h2 id="demo-passkey-title" className="text-xl font-semibold">Trải nghiệm Passkey</h2><p className="mt-3 text-sm leading-6 text-slate-600">Bạn đang sử dụng bản demo. Liên hệ với chúng tôi để tìm hiểu phiên bản đầy đủ có tính năng đăng nhập bằng Passkey.</p><a href="https://www.facebook.com/edpstartup" target="_blank" rel="noopener noreferrer" className="mt-5 inline-block rounded-xl bg-[#2e77df] px-5 py-3 font-semibold text-white">Liên hệ fanpage</a><button type="button" onClick={() => setShowPasskeyDemo(false)} className="ml-3 mt-5 rounded-xl px-4 py-3 font-semibold text-slate-600">Đóng</button></div></div>}
    </div>
  )
}
