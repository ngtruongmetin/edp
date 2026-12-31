import axios from "axios"
import type {
  DutyFailureClass,
  DutyFailureDisposition,
  DutyGenerationContext,
  DutyOfflineOperation,
} from "./types"

export interface ClassifiedDutyFailure {
  failureClass: DutyFailureClass
  disposition: DutyFailureDisposition
  message: string
}

function responseCode(error: unknown) {
  return axios.isAxiosError(error) && typeof error.response?.data?.code === "string"
    ? error.response.data.code
    : ""
}

export function classifyDutyFailure(error: unknown): ClassifiedDutyFailure {
  const message = axios.isAxiosError(error) && typeof error.response?.data?.error === "string"
    ? error.response.data.error
    : error instanceof Error ? error.message : "KhÃ´ng thá»ƒ Ä‘á»“ng bá»™."
  const code = responseCode(error)

  if (code === "GENERATION_CLOSED") {
    return { failureClass: "generation_closed", disposition: "quarantined", message }
  }
  if (code === "IDEMPOTENCY_CONFLICT") {
    return { failureClass: "idempotency_conflict", disposition: "quarantined", message }
  }
  if (code === "GENERATION_REQUIRED" || code === "GENERATION_CAPABILITY_INVALID") {
    return { failureClass: code === "GENERATION_REQUIRED" ? "generation_required" : "generation_capability_invalid", disposition: "quarantined", message }
  }
  if (error instanceof Error && error.message === "OFFLINE_GENERATION_UNAVAILABLE") {
    return { failureClass: "generation_required", disposition: "quarantined", message: "Bootstrap chưa cấp generation/capability hợp lệ." }
  }
  if (code === "MAINTENANCE_MODE") {
    return { failureClass: "maintenance_mode", disposition: "paused", message }
  }
  if (axios.isAxiosError(error)) {
    const status = error.response?.status
    if (!status || status === 408 || status === 429 || status >= 500) {
      return { failureClass: status ? "server" : "network", disposition: "retryable", message }
    }
    return { failureClass: "validation", disposition: "terminal", message }
  }
  return { failureClass: "network", disposition: "retryable", message }
}

export function operationDisposition(operation: DutyOfflineOperation, activeGeneration: number | DutyGenerationContext | undefined) {
  if (operation.status === "unknown" || operation.failureDisposition === "unknown" || (operation.status === "failed" && !operation.failureDisposition)) return "unknown" as const
  if (operation.status === "quarantined" || operation.failureDisposition === "quarantined") return "quarantined" as const
  if (operation.school_year_id == null || operation.generation == null || !operation.generation_capability || !operation.installation_id) {
    return "unknown" as const
  }
  const expectedGeneration = typeof activeGeneration === "number" ? activeGeneration : activeGeneration?.generation
  const expectedYear = typeof activeGeneration === "object" ? activeGeneration.school_year_id : undefined
  const expectedInstallation = typeof activeGeneration === "object" ? activeGeneration.installation_id : undefined
  if (expectedGeneration != null && operation.generation !== expectedGeneration) return "stale" as const
  if (expectedYear != null && operation.school_year_id !== expectedYear) return "stale" as const
  if (expectedInstallation && operation.installation_id !== expectedInstallation) return "stale" as const
  return "current" as const
}

export function isExplicitlyRetryable(operation: DutyOfflineOperation) {
  return operation.failureDisposition === "retryable" || operation.failureDisposition === "paused"
}
