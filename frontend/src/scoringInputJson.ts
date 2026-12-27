import type { DutyScoringViolation } from "./dutyCore"

export function scoringInputJson(value: DutyScoringViolation | DutyScoringViolation[]) {
  return JSON.stringify(value, (key, item: unknown) => {
    if (typeof item !== "number") return item
    if (Number.isNaN(item)) return key === "effective_quantity" ? "NaN" : null
    if (!Number.isFinite(item)) return String(item)
    return item
  }) ?? "null"
}
