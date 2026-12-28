import { describe, expect, it } from "vitest"
import { classifyDutyFailure, operationDisposition } from "./queueDisposition"
import type { DutyOfflineOperation } from "./types"

function operation(overrides: Partial<DutyOfflineOperation> = {}): DutyOfflineOperation {
  return {
    id: "op-1",
    clientId: "session-1",
    ownerClass: "12A1",
    school_year_id: 4,
    generation: 9,
    generation_capability: "capability",
    installation_id: "install-1",
    kind: "add_violation",
    createdAt: "2026-12-28T00:00:00.000Z",
    payload: {},
    attachmentIds: [],
    status: "pending",
    retryCount: 0,
    nextAttemptAt: 0,
    ...overrides,
  }
}

describe("offline Duty queue disposition", () => {
  it("quarantines closed-generation and idempotency-conflict responses", () => {
    expect(classifyDutyFailure({
      isAxiosError: true,
      response: { status: 409, data: { code: "GENERATION_CLOSED", error: "closed" } },
    })).toMatchObject({ failureClass: "generation_closed", disposition: "quarantined" })
    expect(classifyDutyFailure({
      isAxiosError: true,
      response: { status: 409, data: { code: "IDEMPOTENCY_CONFLICT", error: "conflict" } },
    })).toMatchObject({ failureClass: "idempotency_conflict", disposition: "quarantined" })
  })

  it("pauses maintenance and retries transient network failures", () => {
    expect(classifyDutyFailure({
      isAxiosError: true,
      response: { status: 503, data: { code: "MAINTENANCE_MODE", error: "maintenance" } },
    })).toMatchObject({ failureClass: "maintenance_mode", disposition: "paused" })
    expect(classifyDutyFailure({ isAxiosError: true, request: {} })).toMatchObject({ disposition: "retryable" })
  })

  it("treats legacy failed records without disposition as unknown and blocks old generations", () => {
    expect(operationDisposition(operation({ status: "failed" }), 9)).toBe("unknown")
    expect(operationDisposition(operation(), 10)).toBe("stale")
    expect(operationDisposition(operation(), 9)).toBe("current")
  })
})
