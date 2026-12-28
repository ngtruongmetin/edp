import { api } from "../../api/api"
import { DUTY_STORAGE_CHANGED_EVENT, dutyStorage } from "./storage"
import type { DutyOfflineOperation, DutySyncStatus, OfflineDutySession } from "./types"
import { NetworkMonitor } from "./networkMonitor"
import { getDutyRepository, generationHeaders } from "./repository"
import { classifyDutyFailure, isExplicitlyRetryable, operationDisposition } from "./queueDisposition"

type StatusListener = (status: DutySyncStatus) => void

type CompletedOperationStatus = {
  operation_id: string
  operation_type: string
  response: Record<string, unknown>
}

type OperationStatusResponse = {
  completed: CompletedOperationStatus[]
  deleted_session_client_ids: string[]
}

const BASE_RETRY_MS = 1_000
const MAX_RETRY_MS = 60_000

export class DutySyncEngine {
  readonly ownerClass: string
  private running = false
  private enabled: boolean
  private stopped = false
  private retryTimer: number | null = null
  private listeners = new Set<StatusListener>()
  private networkMonitor: NetworkMonitor
  private unsubscribeNetwork: () => void
  private status: DutySyncStatus = {
    isOnline: navigator.onLine,
    phase: navigator.onLine ? "idle" : "offline",
    pending: 0,
    pendingOperations: 0,
    completed: 0,
    total: 0,
  }

  readonly handleStorageChanged = () => {
    void this.refreshStatus()
    if (navigator.onLine) void this.sync()
  }

  readonly handleOnline = () => {
    this.setStatus({ isOnline: true, phase: "idle", lastError: undefined })
    void this.sync()
  }

  readonly handleOffline = () => {
    this.clearRetryTimer()
    this.setStatus({ isOnline: false, phase: "offline" })
  }

  constructor(ownerClass: string, enabled = false) {
    this.ownerClass = ownerClass
    this.enabled = enabled
    window.addEventListener(DUTY_STORAGE_CHANGED_EVENT, this.handleStorageChanged)
    this.networkMonitor = new NetworkMonitor()
    this.unsubscribeNetwork = this.networkMonitor.subscribe((online) => {
      if (online) this.handleOnline()
      else this.handleOffline()
    })
    void this.refreshStatus()
  }

  subscribe(listener: StatusListener) {
    this.listeners.add(listener)
    listener(this.status)
    return () => {
      this.listeners.delete(listener)
    }
  }

  destroy() {
    this.stopped = true
    this.clearRetryTimer()
    window.removeEventListener(DUTY_STORAGE_CHANGED_EVENT, this.handleStorageChanged)
    this.unsubscribeNetwork()
    this.networkMonitor.destroy()
    this.listeners.clear()
  }

  async sync() {
    if (!this.enabled || this.running || this.stopped || !navigator.onLine) return
    this.running = true
    this.clearRetryTimer()

    try {
      try {
        await this.repository().syncOfflineData()
      } catch (error) {
        const failure = classifyDutyFailure(error)
        if (failure.disposition === "quarantined") {
          const queued = await dutyStorage.listOperations(this.ownerClass, true)
          const sessions = await this.repository().listSessions()
          for (const session of sessions) await dutyStorage.putSession({ ...session, generationDisposition: "unknown" })
          await this.repository().quarantineOperations(queued, failure.failureClass, failure.message)
        }
        this.setStatus({
          isOnline: navigator.onLine,
          phase: failure.failureClass === "maintenance_mode" ? "maintenance" : failure.disposition === "quarantined" ? "stale" : "error",
          lastError: failure.message,
          failureClass: failure.failureClass,
          failureDisposition: failure.disposition,
        })
        if (failure.disposition === "retryable") this.scheduleRetry(BASE_RETRY_MS)
        return
      }
      const generationContext = await this.repository().getGenerationContext()
      let operations = await dutyStorage.listOperations(this.ownerClass)
      operations = await this.reconcileCompletedOperations(operations)
      const sessions = await this.repository().listSessions()
      const unresolvedSessions = sessions.filter((item) => {
        const hasContext = item.school_year_id != null && item.generation != null && item.generation_capability && item.installation_id
        const stale = generationContext && (item.school_year_id !== generationContext.school_year_id || item.generation !== generationContext.generation || item.installation_id !== generationContext.installation_id)
        return item.generationDisposition === "unknown" || item.generationDisposition === "quarantined" || !hasContext || Boolean(stale)
      })
      if (unresolvedSessions.length) {
        const stale = unresolvedSessions.some((item) => generationContext && item.school_year_id != null && item.generation != null && (
          item.school_year_id !== generationContext.school_year_id ||
          item.generation !== generationContext.generation ||
          item.installation_id !== generationContext.installation_id
        ))
        for (const session of unresolvedSessions) {
          await dutyStorage.putSession({ ...session, generationDisposition: stale ? "quarantined" : "unknown" })
        }
        const legacyIds = new Set(unresolvedSessions.map((item) => item.clientId))
        const affected = operations.filter((item) => legacyIds.has(item.clientId))
        await this.repository().quarantineOperations(affected, stale ? "generation_closed" : "unknown", "Session cục bộ không thuộc generation đang hoạt động.")
        this.setStatus({ isOnline: navigator.onLine, phase: stale ? "stale" : "quarantined", pending: unresolvedSessions.length, pendingOperations: affected.length, lastError: "Có session cục bộ không thuộc generation đang hoạt động. Hãy đối soát hoặc xóa rõ ràng.", failureClass: stale ? "generation_closed" : "unknown", failureDisposition: stale ? "quarantined" : "unknown", generation: generationContext?.generation })
        return
      }
      const stale = operations.filter((item) => operationDisposition(item, generationContext || undefined) === "stale")
      if (stale.length) {
        await this.repository().quarantineOperations(stale, "generation_closed", "Hàng đợi thuộc generation cũ. Hãy loại bỏ hàng đợi đã cách ly và tải bootstrap mới.")
        this.setStatus({ isOnline: navigator.onLine, phase: "stale", pending: stale.length, pendingOperations: stale.length, lastError: "Hàng đợi thuộc generation cũ và đã được cách ly.", failureClass: "generation_closed", failureDisposition: "quarantined", generation: generationContext?.generation })
        return
      }
      const unknown = operations.filter((item) => operationDisposition(item, generationContext || undefined) === "unknown")
      if (unknown.length) {
        for (const item of unknown) {
          if (item.status === "unknown") continue
          await dutyStorage.putOperation({ ...item, status: "unknown", failureClass: "unknown", failureDisposition: "unknown", lastError: "Legacy queue record has no verified generation or disposition." })
        }
        this.setStatus({ isOnline: navigator.onLine, phase: "quarantined", pending: unknown.length, pendingOperations: unknown.length, lastError: "Một số thao tác cũ chưa có generation xác minh. Hãy đối soát hoặc loại bỏ rõ ràng.", failureClass: "unknown", failureDisposition: "unknown", generation: generationContext?.generation })
        return
      }
      if (!operations.length) {
        this.setStatus({ isOnline: true, phase: "synced", pending: 0, pendingOperations: 0, total: 0, completed: 0, lastError: undefined })
        return
      }

      const total = new Set(operations.map((item) => item.clientId)).size
      this.setStatus({ isOnline: true, phase: "syncing", pending: total, pendingOperations: operations.length, total, completed: 0, lastError: undefined })

      while (!this.stopped && navigator.onLine) {
        operations = await dutyStorage.listOperations(this.ownerClass)
        const seenSessions = new Set<string>()
        const syncable: DutyOfflineOperation[] = []
        for (const item of operations) {
          if (seenSessions.has(item.clientId)) continue
          seenSessions.add(item.clientId)
          if (item.status === "pending" || item.status === "syncing") syncable.push(item)
        }
        const next = syncable.find((item) => item.nextAttemptAt <= Date.now())
        if (!next) {
          if (syncable.length) {
            const nextAttemptAt = Math.min(...syncable.map((item) => item.nextAttemptAt))
            this.scheduleRetry(Math.max(250, nextAttemptAt - Date.now()))
          }
          break
        }

        try {
          await dutyStorage.putOperation({ ...next, status: "syncing", lastError: undefined })
          await this.execute(next)
          await dutyStorage.putOperation({ ...next, status: "completed", completedAt: new Date().toISOString(), lastError: undefined })
          const remainingOperations = await dutyStorage.listOperations(this.ownerClass)
          const remaining = new Set(remainingOperations.map((item) => item.clientId)).size
          this.setStatus({ isOnline: true, phase: remaining ? "syncing" : "synced", pending: remaining, pendingOperations: remainingOperations.length, total, completed: total - remaining })
          if (!remainingOperations.length) break
        } catch (error) {
          const retryCount = next.retryCount + 1
          const delay = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * 2 ** Math.min(retryCount - 1, 8))
          const failure = classifyDutyFailure(error)
          const message = failure.message
          if (failure.disposition === "quarantined") {
            if (failure.failureClass === "generation_closed") {
              const all = await dutyStorage.listOperations(this.ownerClass, true)
              await this.repository().quarantineOperations(all.filter((item) => item.generation === next.generation), failure.failureClass, message)
            } else {
              await dutyStorage.putOperation({ ...next, status: "quarantined", failureClass: failure.failureClass, failureDisposition: failure.disposition, retryCount, nextAttemptAt: Number.MAX_SAFE_INTEGER, lastError: message })
            }
            this.setStatus({ isOnline: navigator.onLine, phase: failure.failureClass === "generation_closed" ? "stale" : "quarantined", lastError: message, failureClass: failure.failureClass, failureDisposition: failure.disposition })
            break
          }
          await dutyStorage.putOperation({
            ...next,
            status: failure.disposition === "retryable" ? "pending" : "failed",
            retryCount,
            nextAttemptAt: failure.disposition === "retryable" ? Date.now() + delay : Number.MAX_SAFE_INTEGER,
            lastError: message,
            failureClass: failure.failureClass,
            failureDisposition: failure.disposition,
          })
          const paused = failure.disposition === "paused"
          const terminal = failure.disposition === "terminal"
          this.setStatus({ isOnline: navigator.onLine, phase: paused ? "maintenance" : "error", lastError: message, failureClass: failure.failureClass, failureDisposition: failure.disposition })
          if (terminal) continue
          if (!paused) this.scheduleRetry(delay)
          break
        }
      }
    } finally {
      this.running = false
      await this.refreshStatus()
    }
  }

  async retryFailed() {
    const operations = await dutyStorage.listOperations(this.ownerClass)
    for (const item of operations.filter((operation) => operation.status === "failed" && isExplicitlyRetryable(operation))) {
      await dutyStorage.putOperation({ ...item, status: "pending", nextAttemptAt: 0, lastError: undefined, failureClass: undefined, failureDisposition: undefined })
    }
    await this.sync()
  }

  async discardQuarantinedQueue() {
    await this.repository().discardQuarantinedQueue()
    this.setStatus({ isOnline: navigator.onLine, phase: "idle", lastError: undefined, failureClass: undefined, failureDisposition: undefined })
    await this.sync()
  }

  private repository() {
    return getDutyRepository(this.ownerClass)
  }

  private async execute(operation: DutyOfflineOperation) {
    const session = await dutyStorage.getSession(operation.clientId)
    if (!session) throw new Error("Phiếu trực cục bộ không còn tồn tại.")
    const config = this.operationConfig(operation)
    switch (operation.kind) {
      case "create_session":
        await this.createSession(session, operation)
        return
      case "add_violation":
        await this.addViolation(session, operation)
        return
      case "update_violation":
        await this.updateViolation(session, operation)
        return
      case "delete_violation":
        await api.post(`/duty/offline/sessions/${session.clientId}/violations/delete`, { operation_id: operation.id, ...operation.payload }, config)
        return
      case "upload_evidence":
        await this.uploadEvidence(session, operation)
        return
      case "delete_evidence":
        await api.post(`/duty/offline/sessions/${session.clientId}/evidences/delete`, { operation_id: operation.id, ...operation.payload }, config)
        return
      case "sign":
        await this.sign(session, operation)
        return
    }
  }

  private operationConfig(operation: DutyOfflineOperation) {
    const headers = generationHeaders({
      school_year_id: Number(operation.school_year_id),
      generation: Number(operation.generation),
      generation_capability: String(operation.generation_capability || ""),
      installation_id: String(operation.installation_id || ""),
    })
    if (!headers) throw new Error("OFFLINE_GENERATION_UNAVAILABLE")
    return { headers }
  }

  private async reconcileCompletedOperations(operations: DutyOfflineOperation[]) {
    const reconcilable = operations.filter((item) => item.kind !== "create_session")
    const clientIds = [...new Set(operations.map((item) => item.clientId))]
    const sessions = await Promise.all(clientIds.map((clientId) => dutyStorage.getSession(clientId)))
    const knownSessionClientIds = sessions
      .filter((session) => Boolean(session?.serverId))
      .map((session) => session!.clientId)
    if (!reconcilable.length && !knownSessionClientIds.length) return operations

    try {
      const response = await api.post<OperationStatusResponse>("/duty/offline/operations/status", {
        operation_ids: reconcilable.map((item) => item.id),
        known_session_client_ids: knownSessionClientIds,
      })
      const completedIds = new Set(response.data.completed.map((item) => item.operation_id))
      const deletedClientIds = new Set(response.data.deleted_session_client_ids || [])
      if (!completedIds.size && !deletedClientIds.size) return operations

      for (const operation of operations) {
        const completed = completedIds.has(operation.id)
        const deleted = deletedClientIds.has(operation.clientId)
        if (!completed && !deleted) continue
        await dutyStorage.putOperation({
          ...operation,
          status: completed ? "completed" : "cancelled",
          completedAt: completed ? operation.completedAt || new Date().toISOString() : operation.completedAt,
          lastError: undefined,
        })
      }
      for (const clientId of deletedClientIds) {
        await dutyStorage.deleteAttachmentsForSession(clientId)
        await dutyStorage.deleteSession(clientId)
      }
      return operations.filter((item) => !completedIds.has(item.id) && !deletedClientIds.has(item.clientId))
    } catch (error) {
      console.warn("Khong the doi soat hang doi dong bo voi may chu.", error)
      return operations
    }
  }

  private async createSession(session: OfflineDutySession, operation: DutyOfflineOperation) {
    const response = await api.post("/duty/offline/sessions", { ...operation.payload, duty_class: session.dutyClass }, this.operationConfig(operation))
    const current = await dutyStorage.getSession(session.clientId)
    if (!current) return
    await dutyStorage.putSession({
      ...current,
      serverId: Number(response.data.session_id),
      updatedAt: new Date().toISOString(),
    })
  }

  private async addViolation(session: OfflineDutySession, operation: DutyOfflineOperation) {
    const response = await api.post(`/duty/offline/sessions/${session.clientId}/violations`, { operation_id: operation.id, ...operation.payload }, this.operationConfig(operation))
    const violationClientId = String(operation.payload.violation_client_id || "")
    const current = await dutyStorage.getSession(session.clientId)
    if (!current) return
    await dutyStorage.putSession({
      ...current,
      violations: current.violations.map((item) => item.clientId === violationClientId ? { ...item, id: Number(response.data.id), serverId: Number(response.data.id), score_delta: Number(response.data.score_delta ?? item.score_delta) } : item),
      updatedAt: new Date().toISOString(),
    })
  }

  private async updateViolation(session: OfflineDutySession, operation: DutyOfflineOperation) {
    const response = await api.post(`/duty/offline/sessions/${session.clientId}/violations/update`, { operation_id: operation.id, ...operation.payload }, this.operationConfig(operation))
    const violationClientId = String(operation.payload.violation_client_id || "")
    const current = await dutyStorage.getSession(session.clientId)
    if (!current || !violationClientId) return
    await dutyStorage.putSession({
      ...current,
      violations: current.violations.map((item) => item.clientId === violationClientId
        ? { ...item, score_delta: Number(response.data.score_delta ?? item.score_delta) }
        : item),
      updatedAt: new Date().toISOString(),
    })
  }

  private async uploadEvidence(session: OfflineDutySession, operation: DutyOfflineOperation) {
    const attachment = await dutyStorage.getAttachment(operation.attachmentIds[0])
    if (!attachment) throw new Error("Ảnh minh chứng cục bộ không còn tồn tại.")
    const form = new FormData()
    form.append("operation_id", operation.id)
    form.append("file", attachment.blob, attachment.fileName)
    const response = await api.post(`/duty/offline/sessions/${session.clientId}/evidences`, form, this.operationConfig(operation))
    await dutyStorage.putAttachment({
      ...attachment,
      serverId: Number(response.data.id),
      serverUrl: String(response.data.url || ""),
    })
  }

  private async sign(session: OfflineDutySession, operation: DutyOfflineOperation) {
    const form = new FormData()
    form.append("operation_id", operation.id)
    if (operation.attachmentIds[0]) {
      const attachment = await dutyStorage.getAttachment(operation.attachmentIds[0])
      if (!attachment) throw new Error("Ảnh chữ ký cục bộ không còn tồn tại.")
      form.append("photo", attachment.blob, attachment.fileName)
    }
    if (typeof operation.payload.signature_svg === "string" && operation.payload.signature_svg) {
      form.append("signature_svg", operation.payload.signature_svg)
      form.append("signature_width", String(operation.payload.signature_width || 600))
      form.append("signature_height", String(operation.payload.signature_height || 240))
    }
    const response = await api.post(`/duty/offline/sessions/${session.clientId}/sign`, form, this.operationConfig(operation))
    const current = await dutyStorage.getSession(session.clientId)
    if (!current) return
    await dutyStorage.putSession({
      ...current,
      status: "signed",
      signedAt: String(response.data.signed_at || current.signedAt || new Date().toISOString()),
      signatureSignedAt: String(response.data.signed_at || current.signatureSignedAt || new Date().toISOString()),
      signaturePhotoPath: String(response.data.photo_path || current.signaturePhotoPath || "") || null,
      signatureSvg: String(response.data.signature_svg || current.signatureSvg || "") || null,
      confirmationMethod: response.data.confirmation_method || current.confirmationMethod || null,
      updatedAt: new Date().toISOString(),
    })
  }

  private async refreshStatus() {
    const active = await dutyStorage.listOperations(this.ownerClass)
    const syncing = active.filter((item) => item.status === "syncing").length
    const failed = active.filter((item) => item.status === "failed").length
    const stale = active.some((item) => item.failureClass === "generation_closed" || item.status === "quarantined")
    const unknown = active.some((item) => item.status === "unknown" || item.failureDisposition === "unknown")
    const maintenance = active.some((item) => item.failureClass === "maintenance_mode" && item.failureDisposition === "paused")
    const pendingSessions = new Set(active.map((item) => item.clientId)).size
    const preservePhase = ["maintenance", "stale", "quarantined", "error"].includes(this.status.phase)
    const phase = !navigator.onLine ? "offline" : stale ? "stale" : unknown ? "quarantined" : maintenance ? "maintenance" : syncing ? "syncing" : failed ? "error" : active.length || preservePhase ? this.status.phase : "synced"
    const firstFailure = active.find((item) => item.lastError)
    const generationContext = await this.repository().getGenerationContext()
    this.setStatus({
      isOnline: navigator.onLine,
      phase,
      pending: pendingSessions,
      pendingOperations: active.length,
      total: Math.max(this.status.total, pendingSessions),
      completed: pendingSessions ? Math.max(0, this.status.total - pendingSessions) : this.status.total,
      lastError: firstFailure?.lastError || this.status.lastError,
      failureClass: firstFailure?.failureClass || this.status.failureClass,
      failureDisposition: firstFailure?.failureDisposition || this.status.failureDisposition,
      generation: generationContext?.generation,
    })
  }

  private scheduleRetry(delay: number) {
    this.clearRetryTimer()
    this.retryTimer = window.setTimeout(() => void this.sync(), delay)
  }

  private clearRetryTimer() {
    if (this.retryTimer != null) window.clearTimeout(this.retryTimer)
    this.retryTimer = null
  }

  private setStatus(patch: Partial<DutySyncStatus>) {
    this.status = { ...this.status, ...patch }
    this.listeners.forEach((listener) => listener(this.status))
  }
}
