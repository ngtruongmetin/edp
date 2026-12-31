# Backend Consistency Foundation

## Status And Scope

Design proposal for the 29 production writer paths inventoried in
[`backend-write-path-inventory.md`](backend-write-path-inventory.md). This
document does not approve product policy, change runtime behavior, or specify
an implementation migration. Lease/fencing remains a later layer and must not
be used to imply that non-lease writers are already consistent.

Owner-confirmed Session Materialization choices and their reset-scope gaps are
recorded in
[`session-materialization-decision-register.md`](session-materialization-decision-register.md)
and supersede this document's earlier W01-W05 owner-decision wording. They do
not approve the remaining W06-W29 policy or implementation.

The goal is a set of local, domain-sized transaction boundaries. A request
that edits a session, an administrative rule update, a score-cache rebuild,
and a file cleanup do not belong in one system-wide transaction.

## Consistency Model

1. PostgreSQL is authoritative for business state. A transaction covers all
   related authoritative row changes, their audit/revision updates, and any
   durable intent to perform external work.
2. Locks are acquired in a documented order and only for the rows/keyspace
   needed by that domain operation. Multi-row sets are sorted by stable ID.
3. A materializer is an idempotent producer keyed by the business identity;
   unique constraints remain the final duplicate guard.
4. Derived scores/caches are rebuildable projections with their own input
   version/watermark. They do not become authoritative because they are stored.
5. Filesystem/object storage is outside SQL atomicity. SQL records desired
   attachment state and an outbox/reconciliation intent; workers converge
   bytes to committed state.
6. Revision/lease/fence enforcement is introduced only after every writer in
   the enforcement cohort either participates or is explicitly excluded.

`lifecycle control -> week -> lease -> session(s) -> operation ID ->
replay/hash -> revision -> mutation -> ledger` is the proposed order for the
later Duty operation protocol in `sync-transaction-and-lock-order.md`. Policy
and materialization transactions take lifecycle control first, then use week/
schedule serialization where they intersect; they do not take a client lease
unless they mutate a leased persisted session. Rules/settings versions and
cache publication are separate domains.

## Writer Classification And Target Strategy

“Version impact” below describes the proposed domain version or revision, not
columns that exist today. Existing transaction/lock facts remain in the
inventory and coverage matrix. Rows naming multiple IDs share a strategy but
remain separate writers.

| IDs | Domain / shared tables | Target transaction boundary and lock | Version impact | Side effects / dependencies |
| --- | --- | --- | --- | --- |
| W01 | Session materialization; `schedule_weeks`, `schedule_assignments`, `duty_sessions` | Per-key transaction; week `FOR SHARE` only to coordinate effective assignment read with schedule writer `FOR UPDATE`; unique session index arbitrates duplicate insert | Assignment/materialization input version captured; new session starts its own revision | No file effect. Depends on W16/W17 and must converge with W02-W04/W05. |
| W02 | Scheduler materialization; same as W01 plus `week_closings` | Same service as W01; no schedule-key advisory lock; optional singleton job lock only reduces duplicate scans | Same as W01; week-status version only if status changes | No file effect. Depends on W15/W16; no process-local leadership assumption. |
| W03 | Backfill; same session tables | Invoke same per-key materialization service for each requested date; bounded per-key transactions and resumable reporting | Same as W01 | CLI output/checkpoint; depends on W01/W02/W16 and must use the same uniqueness/alias resolution. |
| W04 | Online session create; session/schedule tables | One transaction for validation and resolve/insert; unique session index handles same-key race | New session revision baseline; schedule version recorded or validated | No file effect. Depends on W01-W03/W05 and W16. |
| W05 | Offline session create/claim; `duty_sessions`, `duty_session_client_ids`, future lease state | One transaction for resolve/insert and verified alias mapping; unique session and alias constraints are independent; lease acquisition is later | Session baseline and later lease fence | No file effect. Must converge with W01-W04. Alias conflicts are classified, not swallowed. |
| W06 | Offline violations; violations/session/revision log/operation ledger | One per-operation transaction: week, later lease, session, op ID, revision check, domain mutation, signed-state reconciliation, revision/log/receipt | Session revision +1 per accepted operation | No external effect. Depends on W14 and common transaction helper; retries depend on W06 ledger hash policy. |
| W07 | Offline evidence; evidence/session/log/ledger | DB transaction records attachment lifecycle and receipt; file staging/finalization/deletion happens from outbox after commit | Session revision +1 when reference state changes | File outbox. Depends on W14 and evidence lifecycle; never hold SQL locks during file I/O. |
| W08 | Offline signing; signature/session/log/ledger | One DB transaction for validated sign, snapshot/status, revision/log/receipt and attachment intent | Session revision +1; signed snapshot binds defined input versions | Photo via outbox. Depends on W14/W07 and signature uniqueness/replay policy. |
| W09 | Online co_do violations; same tables as W06 | One transaction per request using session lock/revision and same domain mutation path as W06; idempotency only if request identity is supplied | Session revision +1 | No files. Depends on W06/W14; smart merge remains business behavior, not idempotency. |
| W10 | Admin violation CRUD; same tables as W09 | Same session transaction/order; privileged authorization replaces client lease requirement, not row serialization | Session revision +1 | No files. Depends on W09/W14 and must invalidate stale queued revisions. |
| W11 | Online evidence; evidence/session/log | SQL transaction for reference, signed state, audit and outbox event | Session revision +1 | Upload/delete outbox. Depends on W07/W14. |
| W12 | Online/admin signing; signature/session/log | One session transaction for signature and session snapshot/status; unique/replay semantics explicit | Session revision +1 | Photo outbox where present. Depends on W08/W14. |
| W13 | Session deletion; session, aliases, ledger and evidence/signatures | In-year archive/tombstone transaction coordinates week/session and records cleanup intent; approved annual purge deletes old-year rows/files after stale-generation fence and verification | Preserve platform generation high-water mark; purge year-owned session state | Outbox cleanup. Depends on W07/W08/W29 and annual reset gate. |
| W14 | Signed-state/revision helpers; session/log/evidence/signature | Become pure transaction-scoped helpers that accept the caller's DB client and locked session; no independent post-commit writes | Same revision increment owned by caller, not helper | No file effect. Dependencies W06-W13; lazy repair requires explicit bounded repair transaction. |
| W15 | Week lifecycle; `schedule_weeks` | Single-week row lock/update transaction; bulk sync is bounded per-week transactions, each idempotent | `week_state_version` only on actual state transition | No file effect. Must precede week/session lock in paths sharing the row; GET middleware write policy remains an owner decision. |
| W16 | Schedule/assignments; week/assignment/version rows | One transaction per week mutation, lock week first, replace assignments and append version together | `assignment_revision` per week | No file effect. Materializers W01-W05 validate under same week lock. |
| W17 | Calendar/period hierarchy; year/semester/month and period keys | One transaction per hierarchy edit and dependent rekey; lock hierarchy in parent-to-child order and affected period rows sorted | `calendar_revision` per affected period; not global | May rewrite period metadata/caches; depends on W26 and approved rekey/history policy. |
| W18 | Rules; `rules` | One transaction per CRUD/import batch, stable rule locks/order, validate references and publish all-or-none | `rules_revision` per logical committed ruleset change | No files. Affects validation and score interpretation; depends on queued-operation conflict policy. |
| W19 | Startup repair/migration; multiple tables | Run as explicit startup gate or separately versioned migration; each repair idempotent and transaction-scoped where possible; server listener starts only after required gate succeeds | Per-domain migration/schema marker; do not use as runtime revision | No files. Depends on deployment ordering and old/new binary compatibility. |
| W20 | Rules import CLI; `rules` | Reuse W18 ruleset import service/transaction; dry-run and digest/receipt for repeatable import | `rules_revision` once per committed ruleset | Workbook input only. Depends on W18; direct SQL path cannot remain an untracked bypass. |
| W21 | Gradebook batch; daily/weekly bonus/upload markers | One bounded batch transaction: lock week then affected session IDs sorted, validate timetable/settings versions, apply rows/reconcile, mark upload and revisions | Affected session revisions; week score-input version | In-memory upload only. Depends on W22-W24/W27 and W26 cache invalidation. |
| W22 | Daily bonus; daily/weekly bonus and affected sessions | One transaction per day/batch; week then sorted sessions, update daily row, reconcile weekly bonus and append audit atomically | Affected session revisions + week score-input version | No files. Depends on W21/W23 and W26. |
| W23 | Weekly bonus/reconcile/clear; weekly/daily bonus/upload markers | One week-scoped transaction; lock week and bonus rows in stable order; reconcile is deterministic from authoritative daily rows + policy | Week score-input version; session revision only if bonus is part of session aggregate contract | No files. Depends on W21/W22/W27 and W26. |
| W24 | Timetable; timetable/entries | One transaction per import/delete with stable timetable identity and effective date | `timetable_revision` scoped by timetable/effective period | No file effect. Invalidates interpretation of later W21 imports; does not rewrite accepted history silently. |
| W25 | Absence evidence/exemption; absence rows and score projections, affected duty rows | Evidence mutation transaction first determines affected session set, then locks weeks/sessions sorted, changes authoritative exemption and audit rows atomically | Affected session revisions + relevant score-input versions | File outbox for evidence. Depends on W14/W26; large batches need bounded explicit workflow, not one unbounded transaction. |
| W26 | Score caches/period close/adjustment; weekly/month/semester/year scores and summaries | Separate authoritative adjustment/close transaction, followed by versioned projection build and atomic publication per period; lock period/week inputs at snapshot | `score_input_version` and `cache_built_from_version`; close revision | Spreadsheet parse in memory. Depends on W17/W21-W25/W27 and must distinguish preview from authoritative edits. |
| W27 | Settings/policy; system settings | Validate and upsert a logical setting bundle in one transaction; publish cache from committed version, with cross-replica DB version/read-through | `policy_revision` by policy namespace | No files. Depends on W18/W21-W23/W26; no process-local cache may define authority. |
| W28 | Support/attachments; ticket/message/attachment and links | Ticket transaction persists attachment intent/reference; upload and cleanup via outbox; ticket locks stay local unless validating a live linked object | Ticket revision; no Duty revision unless operation changes Duty/absence state | File outbox separate namespace. Depends on W07 lifecycle primitives; no Duty lease for link-only changes. |
| W29 | Class lifecycle; classes and all class-owned/history tables | In-year deactivate/archive; block new assignment while published effective-date assignments remain valid. Approved annual reset purges old-year class identities and all dependent operational rows/files | `class_lifecycle_revision`, plus impacted assignment/score versions | Spreadsheet side effect and evidence/signature bytes need reconciliation. Current reset source/runbook is absent. Depends on W13/W17/W25/W26/W28. |

## Class Lifecycle And Historical Data

Deactivation, archive and annual purge are distinct. Owner approved prospective
deactivation: block new/changed assignments to inactive classes while keeping
already-published effective-date assignments eligible. `schedule_assignments_for_date`
does not filter inactive classes, and schedule save permits an unchanged
existing pair while rejecting a new pair that contains an inactive class.
Deactivation does not erase sessions, aliases, ledgers, evidence or scores.

Owner approved in-year session tombstone/archive and class deactivate/archive,
and has now approved complete purge of old-year operational rows and files
from active EDP with no queryable in-app historical archive (SY-03/SY-09).
`classes` still has global unique name and no year ID; aliases and operation
IDs have no year/generation key; cascades erase rows without removing bytes.
Implementation needs the generation high-water fence before lookup, audited
table/storage ownership, an incomplete-reset barrier, full zero-row/zero-file
verification, and safe startup/seed behavior. External encrypted backup and
isolated restore are mandatory; destination, access and retention are
deployment configuration under SY-15 and block reset when absent.

Scoring must remain reproducible from authoritative inputs while that year is
active. A class rename/deactivation must not silently rewrite current-year
score meaning. At year reset, old score rows, projections and inputs are
purged; no historical score lookup remains in active EDP. Period rekey and
class identity mapping must still be resolved to complete the purge safely.

## Multi-Writer Dependencies And Boundaries

- Session creation writers W01-W05 share one canonical materializer and one
  schedule key lock. Database uniqueness resolves the final race; aliases are
  inserted only after canonical session resolution.
- Session mutation writers W06-W14 share transaction-scoped domain helpers.
  Admin and online paths serialize on session rows even before lease rollout.
- W15/W16 are leading coordination points for week-scoped writes. W17 calendar
  transactions must not acquire session rows before period/week locks.
- Scoring input writers W18, W21-W25, W27 advance their own versions. They do
  not all need a session revision if they do not alter per-session aggregate
  state; W21/W22/W25 do because their authoritative inputs are attached to
  specific sessions.
- W26 builds projections from a captured set of input versions and publishes
  only if those versions still match. A stale build is discarded/retried.
- W07/W08/W11/W12/W13/W25/W28 persist file intent transactionally and perform
  bytes after commit. The outbox worker never holds domain locks while doing
  slow filesystem or network calls.

## Owner Decisions Required

1. GET auto-materialization, wait-before-read and error-on-failure are owner
   approved. Exact HTTP error status/body mapping remains an engineering
   contract detail.
2. Prospective class deactivation is owner approved: block new/changed
   assignments while already-published effective-date assignments remain
   eligible.
3. In-year session tombstone/archive and class deactivate/archive are owner
   approved. Complete old-year operational DB/file purge is also owner
   approved. Reset source/runbook, high-water enforcement, stale-client
   rejection, ownership mapping and recovery tests remain implementation gaps.
4. Whether approved absence exemptions and daily bonuses increment a Duty
   session revision and how stale queued edits are presented to users.
5. Version granularity and historical semantics for rule, timetable, setting,
   assignment and calendar changes.
6. Whether score caches are synchronously rebuilt on close or may be
   asynchronously published with an explicit pending/stale state.
7. In-year attachment handling and support links remain subject to domain
   policy; at year end, old-year attachment metadata and bytes are completely
   purged under SY-09.
8. Backfill range, treatment of unscheduled dates, timezone/calendar source,
   and whether online create may create outside normal scheduler eligibility.
9. School-year reset recovery and filesystem cleanup sequence; do not infer a
   permanent retention requirement or a blanket cascade policy from FKs.
10. Reopened-week state must be interpreted consistently by GET, scheduler and
    backfill: `dutyAutoCreate.isWeekClosed` currently treats any row as closed
    even when `closed_at` is NULL, while GET checks synchronized week status.

## Protection Status

At design time no writer is fully lease/fence/revision protected. W06 has the
strongest current base because it transactionally records an operation ledger,
but it has no fence, revision, canonical payload hash or explicit session lock.
W01-W05 have only varying transaction/uniqueness protection; W07/W08/W11/W12
cross the SQL/filesystem boundary; W09/W10/W13-W29 have at least one uncovered
write, version, locking or lifecycle concern. W28 is outside Duty lease scope
for link-only changes but remains unprotected for file reconciliation.

## Rollout Outline

1. Owner-approved GET, alias, backfill, in-year deactivation/archive and
   complete year-end database/file purge policies are recorded. Audit the
   deployed catalog and any external reset runbook before lifecycle code.
2. Add observability and additive schema/version/outbox structures with old
   readers tolerant of missing values; deploy read-compatible Node code.
3. Unify materialization and move side-effect intents into transactions;
   preserve synchronous GET behavior and fail GET on materializer failure.
4. Unify online/admin/offline Duty mutation transactions and score-input
   version writes. Gate maintenance scripts and confirm all replicas run a
   compatible version before enforcement.
5. Backfill canonical sessions/aliases and initialize version/outbox state in
   bounded, resumable batches; compare counts and source-to-projection results.
6. Enable protocol by server-controlled cohort, observe conflicts/replays and
   outbox lag, then enable lease/fence enforcement only when every bypass is
   closed for that cohort.

Rollback before lease enforcement can revert application routing while
retaining additive schema and safely retryable outbox rows. After clients hold
leases/fences or consume new revision conflicts, rollback requires first
disabling enforcement, draining/reconciling operations and invalidating lease
epochs; simply deploying old writers would reopen unfenced races. A cache can
be recomputed from authoritative data; destructive class/file cleanup cannot
be rolled back without retained bytes/backups. Migration compatibility and
backup/restore of monotonic fences require explicit release checks.

## First Vertical Slice

After the reset/source gap and lifecycle tests pass, implement one transaction
service for W01-W03, then wire W04/W05 to it. Preserve synchronous GET,
explicit reopen -> repair -> reclose, and no implicit recreation of archived
session generations. The unique index remains the duplicate arbiter; no
schedule-key advisory lock is needed. This slice does not protect violation,
scoring or file writers and must not trigger lease enforcement.

## Verification For This Design-Only Milestone

Check document links, IDs W01-W29, and that recommendations do not claim
existing schema/runtime support. No source, API, schema, migration or runtime
behavior was changed. No tests were run because this deliverable is design
only.

The unified annual proposal is in
[`school-year-lifecycle-architecture.md`](school-year-lifecycle-architecture.md),
with reset recovery and data scope in
[`year-end-reset-design.md`](year-end-reset-design.md), seed compatibility in
[`school-year-bootstrap-design.md`](school-year-bootstrap-design.md), and
acceptance cases in [`school-year-reset-test-plan.md`](school-year-reset-test-plan.md).
The concrete source-change sequence, lock prefix and phase DoD are in the
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md).
It adds lifecycle state, generation fencing, deletion of old-operation
receipts, reset reconciliation and seed batch identity to the target protocol.
Only the platform generation high-water mark survives purge. It does not close
G1: source gaps, deployment backup configuration and implementation/test gates
remain.
