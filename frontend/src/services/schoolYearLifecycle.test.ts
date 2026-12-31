import { describe, expect, it } from "vitest"
import { beginSingleFlight, canActivate, canResume, canStartReset, endSingleFlight, hasLifecycleAdminAccess, isMissingLifecycleApi, type LifecycleStatus, type PreflightResult } from "./schoolYearLifecycle"

const cleanPreflight: PreflightResult = { counts: { old_year_rows: 0 }, ownership_exceptions: [], queue_exceptions: [], backup_restore: { configured: true, verified: true }, blockers: [] }
const activeStatus: LifecycleStatus = { state: "ACTIVE", maintenance: false, school_year_id: 20, generation: 4, backup_restore: { configured: true, verified: true }, gate: { can_reset: true, can_seed: false, can_activate: false, blockers: [] } }

describe("school year lifecycle UI gates", () => {
  it("requires clean preflight and verified backup before reset", () => {
    expect(canStartReset(activeStatus, cleanPreflight)).toBe(true)
    expect(canStartReset({ ...activeStatus, backup_restore: { configured: true, verified: false } }, cleanPreflight)).toBe(false)
    expect(canStartReset(activeStatus, { ...cleanPreflight, blockers: ["FILE_DEAD_LETTER"] })).toBe(false)
  })

  it("allows only the admin role to enter the lifecycle page", () => {
    expect(hasLifecycleAdminAccess("admin")).toBe(true)
    expect(hasLifecycleAdminAccess("gvcn")).toBe(false)
    expect(hasLifecycleAdminAccess(undefined)).toBe(false)
  })

  it("keeps server maintenance state while permitting gated reset transition", () => {
    expect(canStartReset({ ...activeStatus, maintenance: true }, cleanPreflight)).toBe(true)
    expect(canStartReset({ ...activeStatus, gate: { ...activeStatus.gate!, can_reset: false } }, cleanPreflight)).toBe(false)
  })

  it("blocks reset when a stale or syncing client appears in queue exceptions", () => {
    expect(canStartReset(activeStatus, { ...cleanPreflight, queue_exceptions: [{ code: "STALE_CLIENT", detail: "client-1" }] })).toBe(false)
    expect(canStartReset(activeStatus, { ...cleanPreflight, queue_exceptions: [{ code: "SYNCING_CLIENT", count: 1 }] })).toBe(false)
  })

  it("permits resume only for a server-reported retryable operation", () => {
    expect(canResume({ operation_id: "op-1", kind: "RESET", status: "RETRYABLE_FAILURE", phase: "PURGE" })).toBe(true)
    expect(canResume({ operation_id: "op-1", kind: "RESET", status: "BLOCKED", phase: "PREFLIGHT" })).toBe(false)
    expect(canResume(null)).toBe(false)
  })

  it("blocks a second submit while an operation is in flight", () => {
    const lock = { current: false }
    expect(beginSingleFlight(lock)).toBe(true)
    expect(beginSingleFlight(lock)).toBe(false)
    endSingleFlight(lock)
    expect(beginSingleFlight(lock)).toBe(true)
  })

  it("can recover a running operation from server status after reload", () => {
    const reloadedStatus: LifecycleStatus = { ...activeStatus, state: "RESETTING", maintenance: true, active_operation: { operation_id: "op-reloaded", kind: "RESET", status: "RETRYABLE_FAILURE", phase: "FILES" } }
    expect(reloadedStatus.active_operation?.operation_id).toBe("op-reloaded")
    expect(canResume(reloadedStatus.active_operation)).toBe(true)
  })

  it("keeps activation locked unless initializing under maintenance and backend gate passes", () => {
    const validation = { valid: true, blockers: [], digest: "sha256:test" }
    const initializing = { ...activeStatus, state: "INITIALIZING" as const, maintenance: true, gate: { can_reset: false, can_seed: true, can_activate: true, blockers: [] } }
    expect(canActivate(initializing, validation)).toBe(true)
    expect(canActivate({ ...initializing, maintenance: false }, validation)).toBe(false)
    expect(canActivate(initializing, { ...validation, blockers: ["MISSING_PERMISSION"] })).toBe(false)
  })

  it("recognizes missing backend lifecycle endpoints distinctly", () => {
    expect(isMissingLifecycleApi({ response: { status: 404 } })).toBe(true)
    expect(isMissingLifecycleApi({ response: { status: 501 } })).toBe(true)
    expect(isMissingLifecycleApi({ response: { status: 409 } })).toBe(false)
  })
})
