import { Link, Outlet, useLocation } from "react-router-dom"
import RequireRole from "../../components/RequireRole"

export default function AdminLayout(){
  const location = useLocation()

  return(

    <RequireRole role="admin">
      {location.pathname === "/admin/school-year-lifecycle" && <div className="border-b border-slate-200 bg-white px-4 py-2 text-sm"><Link to="/admin/dashboard" className="text-slate-600 hover:text-slate-950">Quản trị</Link><span className="px-2 text-slate-400">/</span><span className="font-medium">Vòng đời năm học</span></div>}
      <Outlet />

    </RequireRole>

  )

}
