import { useRef, useState } from "react"
import { createPortal } from "react-dom"
import toast from "react-hot-toast"
import { api } from "../api/api"
import { getApiErrorMessage } from "../utils/getApiErrorMessage"
import ModalShell from "./ModalShell"

type Row = { class_name: string; delta: number; reason: string }
type Props = { period: "month" | "semester" | "year"; periodKey: string; closed: boolean; onChanged: () => Promise<void> }

export default function PeriodAdjustmentTools({ period, periodKey, closed, onChanged }: Props) {
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [data, setData] = useState<{ fileData: string; fileName: string; key: string; rows: Row[]; skipped: number } | null>(null)
  const endpoint = `/duty/admin/${period}/adjustment`
  const button = "rounded-2xl bg-white px-4 py-2.5 text-sm font-semibold text-gray-900 shadow-sm ring-1 ring-blue-50 disabled:opacity-50"

  async function selectFile(file: File) {
    setBusy(true)
    try {
      const url = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result || ""))
        reader.onerror = () => reject(new Error("Không thể đọc file"))
        reader.readAsDataURL(file)
      })
      const fileData = url.split(",")[1] || ""
      const response = await api.post(`${endpoint}/import`, { [`${period}_key`]: periodKey, file_name: file.name, file_data: fileData })
      setData({ fileData, fileName: file.name, key: periodKey, rows: response.data.rows, skipped: response.data.skipped })
    } catch (error) { toast.error(getApiErrorMessage(error, "Không thể đọc file Excel")) }
    finally { setBusy(false); if (input.current) input.current.value = "" }
  }
  async function submit() {
    if (!data) return
    setBusy(true)
    try {
      const response = await api.post(`${endpoint}/import`, { [`${period}_key`]: data.key, file_name: data.fileName, file_data: data.fileData, confirm: true })
      setData(null)
      toast.success(`Đã nhập ${response.data.imported} lớp`)
      await onChanged()
    } catch (error) { toast.error(getApiErrorMessage(error, "Không thể nhập Excel")) }
    finally { setBusy(false) }
  }
  async function download() {
    try {
      const response = await api.get(`${endpoint}/template`, { responseType: "blob" })
      const url = URL.createObjectURL(response.data)
      const link = document.createElement("a")
      link.href = url; link.download = `template_${period}_adjustments.xlsx`; link.click(); URL.revokeObjectURL(url)
    } catch (error) { toast.error(getApiErrorMessage(error, "Không tải được file mẫu")) }
  }
  async function deleteAll() {
    if (!confirm(`Xóa điểm phong trào của tất cả lớp trong kỳ ${periodKey}?`)) return
    setBusy(true)
    try {
      const response = await api.delete(`${endpoint}/all`, { data: { [`${period}_key`]: periodKey } })
      toast.success(`Đã xóa điểm phong trào của ${response.data.deleted} lớp`)
      await onChanged()
    } catch (error) { toast.error(getApiErrorMessage(error, "Không thể xóa điểm phong trào")) }
    finally { setBusy(false) }
  }
  return <>
    <button className={button} disabled={!periodKey || closed || busy} onClick={() => input.current?.click()}>Nhập Excel điểm phong trào</button>
    <input ref={input} type="file" accept=".xlsx,.xls" className="hidden" onChange={e => { const file = e.target.files?.[0]; if (file) void selectFile(file) }} />
    <button className={button} onClick={() => void download()}>Tải file mẫu</button>
    <button className={`${button} text-red-600`} disabled={!periodKey || closed || busy} onClick={() => void deleteAll()}>Xóa điểm phong trào tất cả lớp</button>
    {data && createPortal(<ModalShell className="flex max-h-[calc(100dvh-2rem)] max-w-2xl flex-col overflow-hidden p-6" onClose={busy ? undefined : () => setData(null)}>
      <h2 className="pr-12 text-lg font-semibold">Xem trước điểm phong trào</h2>
      <p className="mt-2 text-sm text-gray-600">Kỳ: {data.key} · {data.rows.length} lớp · Bỏ qua {data.skipped} hàng. Điểm và lý do hiện có của các lớp này sẽ bị ghi đè.</p>
      <div className="mt-4 min-h-0 overflow-auto"><table className="w-full text-left text-sm"><thead><tr><th className="p-2">Lớp</th><th className="p-2">Điểm</th><th className="p-2">Lý do</th></tr></thead><tbody>{data.rows.map(row => <tr key={row.class_name} className="border-t"><td className="p-2">{row.class_name}</td><td className="p-2">{row.delta > 0 ? `+${row.delta}` : row.delta}</td><td className="p-2">{row.reason}</td></tr>)}</tbody></table></div>
      <div className="mt-5 flex justify-end gap-3"><button className={button} disabled={busy} onClick={() => setData(null)}>Hủy</button><button className="rounded-2xl bg-[#2e77df] px-4 py-2.5 text-sm font-semibold text-white disabled:opacity-50" disabled={busy || closed || data.key !== periodKey} onClick={() => void submit()}>{busy ? "Đang nhập..." : "Import"}</button></div>
    </ModalShell>, document.body)}
  </>
}
