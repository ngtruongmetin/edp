import { createRequire } from "node:module"
import { describe, expect, it } from "vitest"
import { scoringInputJson } from "../src/scoringInputJson"

interface DutyScoringViolationOracleInput {
  id?: number
  rule_id?: number
  quantity?: number | string | null
  exempted_quantity?: number | string | null
  effective_quantity?: number | string | null
  score_delta?: number | string | null
  name?: string
  category?: string
  note?: string
}

interface DutyDetailApiResponse {
  session: { id: number; bonus_points: number }
  week: { id: number; week_number: number } | null
  violations: DutyScoringViolationOracleInput[]
}

const require = createRequire(import.meta.url)
const wasm = require("../.tmp/edp-wasm-node/edp_wasm.js") as {
  score_violation_json: (input: string) => number
  effective_violation_quantity_json: (input: string) => number
  exempted_violation_quantity_json: (input: string) => number
  duty_total_score_json: (input: string, bonusPoints: number) => number
}

function typescriptOracleEffectiveQuantity(violation: DutyScoringViolationOracleInput) {
  const effective = Number(violation.effective_quantity)
  if (Number.isFinite(effective)) return Math.max(0, effective)
  return Math.max(0, Number(violation.quantity || 0) - Number(violation.exempted_quantity || 0))
}

function typescriptOracleExemptedQuantity(violation: DutyScoringViolationOracleInput) {
  return Math.max(0, Number(violation.exempted_quantity || 0))
}

function typescriptOracleScore(violation: DutyScoringViolationOracleInput) {
  return Number(violation.score_delta || 0) * typescriptOracleEffectiveQuantity(violation)
}

const cases: DutyScoringViolationOracleInput[] = [
  { quantity: 4, exempted_quantity: 0, score_delta: -2 },
  { quantity: 5, exempted_quantity: 2, score_delta: -3 },
  { quantity: 3, exempted_quantity: 3, score_delta: -5 },
  { quantity: 2, exempted_quantity: 8, score_delta: -5 },
  { quantity: "5", exempted_quantity: "2", score_delta: "-3" },
  { quantity: 5, exempted_quantity: 2, effective_quantity: 1, score_delta: -3 },
  { quantity: 4, exempted_quantity: 2, effective_quantity: null, score_delta: -3 },
  { quantity: "invalid", exempted_quantity: 0, score_delta: -2 },
  { quantity: 4, exempted_quantity: -2, score_delta: 0 },
  { quantity: 1, score_delta: "0x10" },
  { quantity: 1, score_delta: "0b101" },
  { quantity: 1, score_delta: "0o17" },
  { quantity: 1, score_delta: "0xFFFFFFFFFFFFFFFF" },
  { quantity: 1, score_delta: "1.25e2" },
  { quantity: 1, score_delta: "1e309" },
  { quantity: 1, score_delta: "-0x10" },
  { quantity: 4, exempted_quantity: 2, effective_quantity: "0x10", score_delta: -3 },
  { quantity: Number.NaN, exempted_quantity: 0, score_delta: Number.NaN },
  { quantity: Number.POSITIVE_INFINITY, exempted_quantity: 0, score_delta: -2 },
  { quantity: 4, exempted_quantity: 0, effective_quantity: Number.NaN, score_delta: -2 },
  { quantity: 4, exempted_quantity: 0, effective_quantity: Number.POSITIVE_INFINITY, score_delta: -2 },
  { quantity: 1, score_delta: " " },
  { quantity: 1, score_delta: "Infinity" },
  { quantity: 1, score_delta: "inf" },
  { quantity: 1, score_delta: "0x" },
  { quantity: 1, score_delta: "0b2" },
  { quantity: 1, score_delta: "1e+" },
  {},
]

describe("Rust WASM duty scoring parity", () => {
  it.each(cases)("matches the independent TypeScript oracle for %o", (violation) => {
    const input = scoringInputJson(violation)
    expect(wasm.effective_violation_quantity_json(input)).toBe(typescriptOracleEffectiveQuantity(violation))
    expect(wasm.exempted_violation_quantity_json(input)).toBe(typescriptOracleExemptedQuantity(violation))
    expect(wasm.score_violation_json(input)).toBe(typescriptOracleScore(violation))
  })

  it("maps the backend duty detail payload and bonus fields", () => {
    const response: DutyDetailApiResponse = {
      session: { id: 812, bonus_points: 7 },
      week: { id: 19, week_number: 4 },
      violations: [
        {
          id: 44,
          rule_id: 6,
          quantity: 5,
          exempted_quantity: 2,
          effective_quantity: 3,
          score_delta: -3,
          name: "Vắng có phép",
          category: "Chuyên cần",
          note: "API fixture",
        },
      ],
    }
    const violation = response.violations[0]
    expect(wasm.effective_violation_quantity_json(JSON.stringify(violation))).toBe(3)
    expect(wasm.score_violation_json(JSON.stringify(violation))).toBe(-9)
    expect(wasm.duty_total_score_json(scoringInputJson(response.violations), response.session.bonus_points)).toBe(-2)
  })

  it("falls back when JSON serialization omits an undefined effective quantity", () => {
    const violation = {
      quantity: 5,
      exempted_quantity: 2,
      effective_quantity: undefined,
      score_delta: -3,
    }
    expect(wasm.effective_violation_quantity_json(scoringInputJson(violation))).toBe(3)
  })

  it("reports malformed scoring JSON as a binding error", () => {
    expect(() => wasm.score_violation_json("not-json")).toThrow()
  })
})
