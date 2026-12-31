import {
  effectiveViolationQuantity,
  effectiveViolationScore,
  exemptedViolationQuantity,
  type DutyScoringViolation,
} from "../dutyCore"

export { effectiveViolationQuantity, effectiveViolationScore, exemptedViolationQuantity }

export function violationQuantityLabel(violation: DutyScoringViolation) {
  const effective = effectiveViolationQuantity(violation)
  const exempted = exemptedViolationQuantity(violation)
  if (!exempted) return `x${effective}`
  if (!effective) return `x${violation.quantity || 0} - Đã miễn trừ`
  return `x${effective} còn hiệu lực, đã miễn trừ ${exempted}`
}

export function totalDutyScore(violationScore: number, bonusPoints: number) {
  return Number((violationScore + bonusPoints).toFixed(1))
}
