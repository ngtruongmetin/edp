import { api } from "../api/api"

export type LifecycleOperation = {
  operation_id: string
  kind: "RESET" | "SEED"
  status: "RUNNING" | "BLOCKED" | "RETRYABLE_FAILURE" | "COMPLETE"
  phase: string
  blockers?: Array<{ code: string; message?: string; count?: number }>
}

export type LifecycleStatus = {
  state: "UNINITIALIZED" | "DRAFT" | "ACTIVE" | "CLOSING" | "RESETTING" | "READY_FOR_SEED" | "INITIALIZING"
  school_year_id?: number | null
  generation?: number
  maintenance: boolean
  active_operation?: LifecycleOperation | null
  backup_restore?: { configured: boolean; verified: boolean; restored_at?: string | null; blockers?: string[] }
  connected_clients?: Array<{ client_id: string; state: "SYNCING" | "PENDING" | "DRAINED" | "DISCARDED" | "STALE" }>
  gate?: { can_reset: boolean; can_seed: boolean; can_activate: boolean; blockers: string[] }
}

export type PreflightResult = {
  counts: Record<string, number>
  ownership_exceptions: Array<{ code: string; count?: number; detail?: string }>
  queue_exceptions: Array<{ code: string; count?: number; detail?: string }>
  backup_restore: LifecycleStatus["backup_restore"]
  blockers: string[]
}

export type ManifestValidation = {
  valid: boolean
  digest?: string
  blockers: string[]
  class_count?: number
  roster_count?: number
  scoring_version?: string
}

export type OperationResponse = { operation_id: string; status: string; phase: string; blockers?: string[] }

export const lifecycleApi = {
  status: () => api.get<LifecycleStatus>("/school-year-lifecycle/status").then((response) => response.data),
  preflight: (schoolYearId: number) => api.post<PreflightResult>("/school-year-lifecycle/preflight", { school_year_id: schoolYearId }).then((response) => response.data),
  validateManifest: (manifest: unknown) => api.post<ManifestValidation>("/school-year-lifecycle/bootstrap/validate", { manifest }).then((response) => response.data),
  maintenance: (payload: { cutoff_at?: string; operation_id: string }) => api.post<OperationResponse>("/school-year-lifecycle/maintenance", payload).then((response) => response.data),
  startReset: (payload: { school_year_id: number; operation_id: string }) => api.post<OperationResponse>("/school-year-lifecycle/resets", payload).then((response) => response.data),
  operation: (operationId: string) => api.get<OperationResponse>(`/school-year-lifecycle/operations/${encodeURIComponent(operationId)}`).then((response) => response.data),
  resume: (operationId: string) => api.post<OperationResponse>(`/school-year-lifecycle/operations/${encodeURIComponent(operationId)}/resume`).then((response) => response.data),
  bootstrap: (manifest: unknown) => api.post<OperationResponse>("/school-year-lifecycle/bootstrap", { manifest }).then((response) => response.data),
  activate: () => api.post<OperationResponse>("/school-year-lifecycle/activate").then((response) => response.data),
}

export function canStartReset(status: LifecycleStatus | null, preflight: PreflightResult | null) {
  return Boolean(status?.state === "ACTIVE" && status.gate?.can_reset && preflight && preflight.blockers.length === 0 && preflight.ownership_exceptions.length === 0 && preflight.queue_exceptions.length === 0 && status.backup_restore?.configured && status.backup_restore.verified)
}

export function canResume(operation: LifecycleOperation | null | undefined) {
  return Boolean(operation?.operation_id && operation.status === "RETRYABLE_FAILURE")
}

export function canActivate(status: LifecycleStatus | null, validation: ManifestValidation | null) {
  return Boolean(status?.state === "INITIALIZING" && status.maintenance && status.gate?.can_activate && validation?.valid && validation.blockers.length === 0)
}

export function isMissingLifecycleApi(error: unknown) {
  const status = (error as { response?: { status?: number } })?.response?.status
  return status === 404 || status === 501
}

export function beginSingleFlight(lock: { current: boolean }) {
  if (lock.current) return false
  lock.current = true
  return true
}

export function endSingleFlight(lock: { current: boolean }) {
  lock.current = false
}

export function hasLifecycleAdminAccess(role: string | undefined) {
  return role === "admin"
}
