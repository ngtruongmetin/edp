import { useEffect, useState } from "react"
import { useNavigate } from "react-router-dom"

import { api } from "../../api/api"
import Footer from "../../components/Footer"
import Navbar from "../../components/Navbar"
import { usePageTitle } from "../../utils/usePageTitle"

type ClassType = {
  id: number
  name: string
  grade: number
  is_active: number
}

const shortcutItems = [
  { label: "Quản lý luật", hint: "Nhóm lỗi và điểm trừ", path: "/admin/rules" },
  { label: "Quản lý lớp", hint: "Danh sách lớp và tài khoản", path: "/admin/classes" },
  { label: "Thời khóa biểu", hint: "Cấu hình lịch học", path: "/admin/timetable" },
  { label: "Quản lý thời gian", hint: "Tạo học kỳ và tháng", path: "/admin/time-management" },
  { label: "Lịch trực", hint: "Tạo tuần và phân công trực", path: "/admin/schedule" },
  { label: "Phiếu trực", hint: "Theo dõi phiếu đã tạo", path: "/admin/duty" },
  { label: "Minh chứng nghỉ học", hint: "Duyệt miễn trừ vắng có phép", path: "/admin/absence-evidences" },
  { label: "Thống kê vi phạm", hint: "Phân tích nề nếp theo tuần", path: "/admin/violation-statistics" },
  { label: "Tổng kết tuần", hint: "Kết quả thi đua tuần", path: "/admin/weekly-summary" },
  { label: "Tổng kết tháng", hint: "Điểm thi đua theo tháng", path: "/admin/month-summary" },
  { label: "Tổng kết học kỳ", hint: "Báo cáo học kỳ", path: "/admin/semester-summary" },
  { label: "Tổng kết năm học", hint: "Báo cáo năm học", path: "/admin/year-summary" },
  { label: "Cấu hình hệ thống", hint: "AI và tham số hệ thống", path: "/admin/system-settings" },
  { label: "Vòng đời năm học", hint: "Preflight, maintenance và seed có kiểm soát", path: "/admin/school-year-lifecycle" },
]

export default function AdminDashboard() {
  usePageTitle("EDP | Bảng điều khiển quản trị")

  const navigate = useNavigate()

  const [classes, setClasses] = useState<ClassType[]>([])
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    void loadClasses()
  }, [])

  async function loadClasses() {
    try {
      setLoading(true)
      const res = await api.get<ClassType[]>("/classes/admin")
      setClasses(res.data || [])
    } catch (err) {
      console.error(err)
    } finally {
      setLoading(false)
    }
  }

  const total = classes.length
  const active = classes.filter((item) => item.is_active).length
  const disabled = total - active

  return (
    <div className="min-h-screen flex flex-col bg-[radial-gradient(circle_at_top,#edf5ff_0%,#f8fbff_34%,#f3f6fb_100%)]">
      <Navbar />

      <div className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-6 px-4 py-6 sm:px-6 lg:px-8">
        <section className="edp-glass-panel rounded-[32px] px-6 py-6 text-slate-900">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-center">
            <div className="min-w-0 flex-1">
              <div className="text-xs font-semibold uppercase tracking-[0.24em] text-[#2e77df]/70">
                Tổng quan quản trị
              </div>
              <h1 className="mt-3 text-3xl font-semibold tracking-tight text-slate-900">
                Bảng điều khiển quản trị
              </h1>
              <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-600">
                Tổng quan nhanh hệ thống EduDiscipline Platform, các lối tắt quản trị và thiết lập tài khoản quản trị.
              </p>
            </div>

            <div className="grid grid-cols-3 gap-3 lg:min-w-[360px]">
              <div className="rounded-[24px] border border-white/70 bg-white/70 px-4 py-4 shadow-[0_12px_24px_rgba(15,23,42,0.06)]">
                <div className="text-xs text-slate-500">Tổng số lớp</div>
                <div className="mt-2 text-2xl font-semibold text-slate-900">{loading ? "--" : total}</div>
              </div>
              <div className="rounded-[24px] border border-white/70 bg-white/70 px-4 py-4 shadow-[0_12px_24px_rgba(15,23,42,0.06)]">
                <div className="text-xs text-slate-500">Đang hoạt động</div>
                <div className="mt-2 text-2xl font-semibold text-emerald-600">{loading ? "--" : active}</div>
              </div>
              <div className="rounded-[24px] border border-white/70 bg-white/70 px-4 py-4 shadow-[0_12px_24px_rgba(15,23,42,0.06)]">
                <div className="text-xs text-slate-500">Đã vô hiệu</div>
                <div className="mt-2 text-2xl font-semibold text-rose-600">{loading ? "--" : disabled}</div>
              </div>
            </div>
          </div>
        </section>

        <section>
          <div className="edp-glass-panel rounded-[32px] p-5 sm:p-6">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-lg font-semibold text-slate-900">Lối tắt quản trị</h2>
                <p className="mt-1 text-sm text-slate-500">Đi tới nhanh các màn hình quản lý chính của hệ thống.</p>
              </div>
            </div>

            <div className="mt-5 space-y-3">
              {[shortcutItems.slice(0, 2), shortcutItems.slice(2, 5), shortcutItems.slice(5, 8), shortcutItems.slice(8, 12), shortcutItems.slice(12)].map((group, index) => (
              <div key={index} className={`grid grid-cols-1 gap-3 ${index === 3 ? "md:grid-cols-4" : index === 4 ? "" : index === 0 ? "md:grid-cols-2" : "md:grid-cols-3"}`}>
              {group.map((item) => (
                <button
                  key={item.path}
                  type="button"
                  onClick={() => navigate(item.path)}
                  className="rounded-[24px] border border-white/70 bg-white/78 px-4 py-4 text-left shadow-[0_16px_30px_rgba(15,23,42,0.06)] transition duration-200 hover:-translate-y-0.5 hover:bg-white active:scale-[0.99]"
                >
                  <div className="text-sm font-semibold text-slate-900">{item.label}</div>
                  <div className="mt-2 hidden text-xs leading-5 text-slate-500 sm:block">{item.hint}</div>
                </button>
              ))}
              </div>
              ))}
            </div>
          </div>

        </section>
      </div>

      <Footer />

    </div>
  )
}
