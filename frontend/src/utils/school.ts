import { useEffect, useState } from "react"
import { api } from "../api/api"

export type SchoolInfo = { schoolName: string; schoolLogo: string; demoMode: boolean; demoPin?: string }
const fallback: SchoolInfo = { schoolName: "Trường THPT Nguyễn Trãi - Bình Dương", schoolLogo: "/logo.png", demoMode: false }
let cached: SchoolInfo | null = null
let pending: Promise<SchoolInfo> | null = null

export function useSchool() {
  const [school, setSchool] = useState(cached || fallback)
  useEffect(() => {
    if (!pending) pending = api.get<SchoolInfo>("/system-settings/public").then(res => {
      cached = res.data
      return res.data
    }).catch(() => fallback).finally(() => { pending = null })
    let active = true
    pending.then(value => { if (active) setSchool(value) })
    return () => { active = false }
  }, [])
  return school
}
