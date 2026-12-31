# Scoring Versioning Design

## Status

Design proposal for scoring inputs and caches referenced by W15-W27. Proposed
version fields below do not exist unless stated in the source inventory. This
document does not decide scoring policy or alter score results.

## Authority And Derived State

Authoritative inputs are Duty violations and approved exemptions, evidence and
signatures when they affect validity, daily bonus facts, weekly bonus policy
and accepted gradebook import facts, active rules, schedule assignments,
timetable bindings, scoring settings, period hierarchy, and explicit admin
adjustments/close decisions. Existing raw/input tables remain authoritative
only after field-level audit confirms their semantics.

`weekly_scores`, `month_scores`, `semester_scores`, `year_scores`, rank values,
reconciled weekly bonus rows where deterministically derivable, and rendered
summaries are derived projections. They should be reproducible from a captured
authoritative input version and calculation version. A cache row must not be
treated as the only evidence of an admin decision; adjustments and close state
need separate durable authoritative records.

## Version Domains

Use scoped versions, not one global revision:

| Version | Scope / increments on | Consumers |
| --- | --- | --- |
| `duty_sessions.revision` | One persisted session; accepted violation, evidence reference, signature/state, daily bonus or approved exemption mutation that changes its session aggregate | Offline expected-revision checks, signed snapshot and session score inputs |
| `assignment_revision` | One schedule week; assignment create/update/delete and relevant class active/identity change | Materialization eligibility, assignment snapshot, batch scoring |
| `week_state_version` | One week only when its effective state changes | Open/limited/closed validation, materializers and write preconditions |
| `rules_revision` | One logical committed ruleset change/import | Violation validation and score interpretation |
| `timetable_revision` | Timetable identity/effective date scope | Gradebook ZIP interpretation and import audit |
| `policy_revision` | Named policy namespace (base score, bonus rules, grade binding, limited-edit rules) | Scoring calculation and relevant endpoint validation |
| `calendar_revision` | Affected year/semester/month hierarchy or period key | Period membership and cache scope/rekey |
| `score_input_version` | Week/period projection scope, advances when any input in that scope changes | Identifies a coherent projection input set |
| `cache_built_from_version` | Cache publication metadata, set to captured score input version | Freshness check and stale-cache detection |
| `calculation_version` | Scoring algorithm/rule implementation version | Reproducibility across code deployments |

Version increment and authoritative input mutation commit together. A version
is monotonic within its scope and never reset when a session is deleted or
archived. If a session is physically removed, its generation/tombstone must
survive separately if old clients may still refer to it.

## Mutation And Invalidation Map

- W06/W09/W10 violation changes, W07/W11 evidence reference changes, W08/W12
  signing, and W25 approved exemption changes increment affected session
  revisions exactly once per logical operation. W14 computes signed snapshot
  and status within the owning transaction; it does not independently bump a
  version.
- W21/W22 daily bonus changes resolve the affected session set before writes,
  lock IDs sorted, update daily/weekly facts, increment each affected session
  revision, and bump that week's score input version atomically.
- W23 weekly bonus changes bump week score input version. Whether this also
  increments session revisions depends on whether weekly bonus is included in
  the Duty session snapshot/API contract; do not increment all sessions merely
  to invalidate a competition cache.
- W16 assignment changes bump week assignment and score input versions.
  Existing materialized sessions are not silently rewritten; a distinct
  reconciliation policy is needed for assignment edits after creation.
- W18/W20 rule changes bump rules revision and invalidate affected week/period
  projections by reference/version, without rewriting historical accepted
  violations unless explicitly approved.
- W24 timetable changes bump timetable revision. Previously accepted gradebook
  imports retain their captured timetable revision; new imports use the new
  version.
- W27 settings changes update one coherent policy bundle and bump the relevant
  namespace versions. Replica caches are hints: a committed DB version is the
  source of truth, with polling, notification or read-through refresh.
- W17 period hierarchy changes bump affected calendar revisions and invalidate
  projection membership. Whether old period keys are remapped is an owner
  decision.
- W25 exemption and W29 class lifecycle changes invalidate only affected
  scopes; no global counter is required.

## Cache Build And Publication

1. Determine the target week/period and read all relevant input versions in a
   consistent snapshot.
2. Compute from authoritative inputs tagged with those versions and a
   `calculation_version`. Large calculations may run outside the write
   transaction after taking a stable snapshot; they must not hold domain locks
   while doing CPU work.
3. Publish in a short transaction: lock target projection/period row, compare
   captured versions with current versions, replace/upsert cache rows and set
   `cache_built_from_version` only if they still match. If inputs changed,
   discard and retry or leave cache explicitly stale.
4. Close/reopen metadata and admin adjustment are authoritative state changes
   with their own audit/version. Do not report close complete until the
   required cache version is published, unless owner approves a visible
   pending state.

For periods spanning multiple weeks, `score_input_version` may be a monotonic
period watermark advanced by any constituent change, or cache metadata may
store a vector of constituent versions. A single scalar is simpler but can
cause extra recomputes. Choose based on measured period size and query cost;
neither requires a global revision.

## Conflict And Historical Semantics

An offline session operation compares its expected session revision. Changes
to separate rules/assignment/policy versions are checked according to
operation semantics: reject stale validation-sensitive operations, or accept
with captured version and preserve that interpretation. This policy must be
defined per operation. Do not make every policy edit invalidate every session
queue by default.

For historical score reproducibility, persist enough version references (or
an immutable input snapshot) to explain the result at close time. Future
policy changes should not silently recalculate a closed period unless an
explicit reopen/rebuild action is authorized and audited. Reopening and
reclosing should create an observable version transition.

## Owner Decisions Required

- Exact authoritative fields and whether weekly bonus participates in the
  session-level snapshot/revision contract.
- Stale-operation behavior for rule, schedule, timetable and policy version
  changes: reject, revalidate, or preserve captured semantics.
- Whether rule/settings changes affect historical open periods and whether
  closed periods require an explicit reopen.
- Close semantics when projection build is pending or fails.
- Scalar period watermark versus per-week version vector, based on actual
  period size/performance.
- Historical assignment/class rename mapping and audit requirements.

## Risks

Missing one writer produces a falsely fresh cache. Over-broad invalidation
causes unnecessary recompute and user-visible conflicts. Updating derived rows
without an input watermark hides partial/stale results. Calculation-version
changes require reproducibility fixtures and potentially a controlled rebuild.
Backfills must distinguish input corrections from new policy versions.

No implementation or schema change is made by this document.
