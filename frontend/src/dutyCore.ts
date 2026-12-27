import init, {
  duty_total_score_json,
  effective_violation_quantity_json,
  exempted_violation_quantity_json,
  score_violation_json,
} from "./generated/edp-wasm/edp_wasm"
import { scoringInputJson } from "./scoringInputJson"

export interface DutyScoringViolation {
  quantity?: number | string | null
  exempted_quantity?: number | string | null
  effective_quantity?: number | string | null
  score_delta?: number | string | null
}

let initialized = false

export async function initializeDutyCore() {
  await init()
  initialized = true
}

function requireInitialized() {
  if (!initialized) throw new Error("DUTY_CORE_NOT_INITIALIZED")
}

export function effectiveViolationQuantity(violation: DutyScoringViolation) {
  requireInitialized()
  return effective_violation_quantity_json(scoringInputJson(violation))
}

export function exemptedViolationQuantity(violation: DutyScoringViolation) {
  requireInitialized()
  return exempted_violation_quantity_json(scoringInputJson(violation))
}

export function effectiveViolationScore(violation: DutyScoringViolation) {
  requireInitialized()
  return score_violation_json(scoringInputJson(violation))
}

export function dutyTotalScore(violations: DutyScoringViolation[], bonusPoints: number) {
  requireInitialized()
  return duty_total_score_json(scoringInputJson(violations), bonusPoints)
}
