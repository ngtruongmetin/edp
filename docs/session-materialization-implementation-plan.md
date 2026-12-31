# Session Materialization Implementation Plan

## Status

Implementation readiness audit for W01-W05. This is a design artifact only;
no source, API or schema change is included. Owner choices have resolved the
GET, alias-sharing, timestamp, closed-week repair and deactivation policies.
Overall status remains **BLOCKED** because annual reset/tombstone behavior,
timestamp storage and the reset source/runbook are unresolved. Transaction
mechanics for W01-W04 remain bounded.
The current status ledger is
[`session-materialization-decision-register.md`](session-materialization-decision-register.md);
executable review criteria are in
[`session-materialization-implementation-gates.md`](session-materialization-implementation-gates.md).

Current behavior was traced in `backend/modules/duty/routes.js`,
`backend/modules/duty/offlineRoutes.js`, `backend/utils/dutyAutoCreate.js`,
`backend/utils/dutyBackfill.js`, `backend/utils/time.js`, `backend/server.js`,
`backend/modules/schedule/routes.js` and `backend/sql/schema.postgresql.sql`.

## Current Behavior Trace

| Entry point | Input / schedule identity | Date and assignment behavior | Existing, duplicate and transaction behavior | Response / side effects |
| --- | --- | --- | --- | --- |
| GET materializer W01 | Six Duty GET call sites pass `{weekId,date}`; insert key is `(week_id,date,assignment.red_class)`. `/bancansu` aliases use the same ban_can_su handlers. | `time.today()` is UTC shifted by fixed +07:00. `/current` resolves week using `time.now()` instead of the passed date. Other handlers resolve week/current-week then pass today. Assignment is `schedule_assignments_for_date(week,date)`. Callers, not helper, skip Sunday and summarized weeks. | Manual `BEGIN`/`COMMIT`; multi-row `INSERT ... SELECT ... WHERE NOT EXISTS ... ON CONFLICT (week_id,date,red_class) DO NOTHING`; no explicit lock. Existing sessions are untouched. Callers do not consistently await it; `/current` starts its session SELECT outside the week-close callback. Most ignore materializer errors. | Internal callback is `{created}` and is discarded by HTTP. Existing route envelopes remain `{}`, `{session,violations}`, or week/session lists. No alias, evidence or signature rows. |
| Startup repair W02 | No request input. `runMidnightJob()` derives today, finds one week and materializes every assignment red class for that date. | Fixed +07:00 `time.today()`; Sunday check uses JS local Date parsing. Week lookup compares date `23:59:59` with week bounds. Skips Sunday and any `week_closings` row; no-week is a no-op. | Same insert/transaction pattern, separate copy of helper. No cluster leader. `server.start()` awaits `initDb()`, invokes scheduler, then calls `app.listen`; repair itself is not awaited. Every Node replica runs it. | Console log only for positive created count; errors logged. No HTTP response. Scheduler also arms timers and one-minute week-state sync. |
| Midnight scheduler W02 | No request input; same date/week/assignment keys as startup repair. | Timeout targets host-local midnight; recurrence is a 24-hour interval. Business date is fixed +07:00, so timer boundary may differ if host TZ differs. Sunday and `week_closings` are skipped. | Same private helper and transaction. Unique index arbitrates concurrent replica attempts. | Logs positive created count or errors; no API response. |
| Manual backfill W03 | CLI date arguments, processed sequentially. Each date may create one session per scheduled red class. | Raw date strings are compared lexically to fixed +07:00 today; future strings and Sundays are skipped. No date format validation. Week lookup uses date `23:59:59`. No week logs/continues. It does not check `week_closings` or summarized status. Assignment uses effective-date SQL function. | Separate insert helper; one transaction per date. Unique index avoids duplicate keys. Errors are logged and processing continues; no durable checkpoint. | Logs per-date created count or skip/error; closes DB at normal completion. No aliases/files. |
| Online `POST /api/duty/create` W04 | No body. Authenticated co_do class supplies red class; key is `(week_id,today,red_class)`. | Today is fixed +07:00; week lookup uses current `time.now()`. Requires current week, not summarized, and an assignment. Does not explicitly reject Sunday. Assignment is read outside a transaction. | Reads existing row then returns it without comparing stored duty class to current assignment. New insert is a separate statement with no conflict clause, so concurrent create may produce HTTP 500 on unique violation. No encompassing transaction. | `{success:true,existing:boolean,session_id}`. No alias/files. New row uses `draft`, server `time.now()`. Frontend then loads by ID. |
| Offline `POST /api/duty/offline/sessions` W05 | Body: UUID `client_id`, `date`, `duty_class`; authenticated class is red class. Session key is week/date/red class. | Date must match `YYYY-MM-DD`, be <= fixed +07:00 today; week lookup uses date `23:59:59`; assignment is effective for date. Requires week open and assignment. No Sunday rejection. Existing-alias branch checks date and duty class but not persisted week or session red class. | Explicit transaction. Resolves alias first. New row uses `ON CONFLICT (week_id,date,red_class) DO NOTHING`, then rereads winner and checks duty class. Alias insert uses global UUID `ON CONFLICT DO NOTHING` without checking the mapped session. `duty_sessions.client_id` has a separate unique index and its conflict is not handled by schedule-targeted conflict clause. Existing row may get its primary client_id filled; status/assignment snapshot are not rewritten. | `{success:true,session_id,session}` where session includes selected fields and create/resolve `existing`. New session `created_at` may come from request; alias timestamp is server time. No evidence/signature initialization. |
| Offline `POST .../sessions/claim` W05 | Body: `client_id`, `session_id`; red class from auth. No schedule key is resolved. | Reads by ID + red class. No date, week-open, assignment, Sunday or future checks. | Explicit transaction; `client_id=COALESCE(...)` update then alias insert with `ON CONFLICT DO NOTHING`. It does not verify an existing UUID maps to this session. Unique collision on primary client_id may abort. | `{success:true,client_id,session_id}` only. No other effects. |

## Database Facts

Schema has unique `uq_duty_sessions_week_date_red` on
`(week_id,date,red_class)`, unique nullable `duty_sessions.client_id`, and
primary key `duty_session_client_ids.client_id`. Base schedule assignments
have no uniqueness constraint on red class. A session stores week/date and
class names, not school year/semester; those are reached through
`week_id -> month_id -> semester_id -> school_year_id`. Schedule week update
can change `month_id` even when sessions exist, provided week dates/times do
not change. Thus the linked academic period is not a stable historical
snapshot today; session creation parity only guarantees the same week link at
the point of creation, not immutable period attribution. The
`schedule_assignments_for_date` function selects the latest effective version
or falls back to base rows and joins class names; it does not filter inactive
classes.

Schedule assignment save currently locks the week `FOR UPDATE`, appends a
dated version, and rejects changed assignments if a session exists on/after
the effective date. Materializers do not currently acquire a matching lock.
The repo does not set transaction isolation; proposals assume PostgreSQL
default READ COMMITTED and require bounded handling of serialization/deadlock
errors if deployment overrides it.

## Semantic Parity Contract

### Required For Every New Session

- Identity is exactly one `(week_id,date,red_class)`.
- Resolve `week_id` from normalized date; do not trust a submitted week ID
  without verifying it corresponds to that date.
- Red class comes from authenticated identity, not request body.
- Duty class comes from `schedule_assignments_for_date(week,date)` for the
  effective date. Zero rows means no assignment. More than one distinct duty
  class for one red class is integrity failure; unordered `LIMIT 1` is not a
  selection policy.
- New status is `draft`. Resolve-existing preserves status, signing fields,
  child rows and stored assignment snapshot. Materialization is
  insert-if-absent, not a repair/update operation.
- Same week ID means the same linked school year/semester at the materialized
  transaction snapshot; do not duplicate hierarchy columns on session without
  an approved historical snapshot policy. The current week update route can
  move a week to a different month while sessions exist, so period attribution
  is mutable after materialization.
- New sessions have no evidence/signature placeholders. Alias/file work is
  entry-point dependent and separate from session identity.
- `created_at` is metadata, not schedule identity. Current W05 accepts a
  client timestamp, but owner approved separate intent/receipt/materialization
  time (SM-08=C). Persisted `session.created_at` is intended to be server
  materialization time; durable separation is blocked because current schema
  has one timestamp and no session-create receipt record.

### Entry-Point-Dependent State

- Offline create/claim can create alias rows and fill the legacy primary
  `duty_sessions.client_id`; other producers do not.
- HTTP response, authorization, Sunday/closed/future checks, logs and
  timestamp source belong to adapters.
- Backfill targets historical days and currently does not reject closed weeks;
  current GET/scheduler use current day and skip closed/summarized weeks.
  This is a policy difference, not a different session identity.
- Offline create can reject claimed duty class mismatch. Alias conflict
  behavior must become explicit; silently accepting an alias owned elsewhere
  is not a parity invariant.

### Existing Session Policy

When the key exists, return the row unchanged. Never replace `duty_class`
from a newer schedule or alter signed/history state during GET. If legacy data
has a mismatch, surface/measure it for repair. Offline create may reject a
client duty-class mismatch but must not update the existing row. Whether an
alias may attach to an existing row with a stale assignment snapshot needs
owner approval.

## Service And Adapter Boundaries

Use transaction-scoped service operations:

1. `resolveOrCreateScheduledSession({date, redClass, source, createdAt?})`
   resolves week and effective assignment on the server, ensures one session,
   and returns canonical row plus created/existing outcome.
2. `attachSessionAlias({sessionId, redClass, clientId})` resolves or inserts
   the global alias and verifies conflicts map to the same session/class. It
   never transfers an alias.

The service returns domain outcomes, not HTTP objects, CLI text or localized
messages. Adapters map outcomes such as `CREATED`, `EXISTING`, `NO_ASSIGNMENT`,
`WEEK_CLOSED`, `ALIAS_CONFLICT`, `ASSIGNMENT_AMBIGUOUS` and transient retry
exhaustion to their own contracts.

- GET preserves each route's role and successful JSON envelope, awaits the
  date-wide materializer, then executes the current SELECT. Materializer
  failure returns an error; exact status mapping remains engineering work.
- Startup/scheduler preserve their current gates and logging initially. Startup
  repair is not a readiness gate today.
- CLI validates/reports dates and calls the service. Its closed-week/history
  policy must be chosen explicitly.
- Online create preserves `{success,existing,session_id}` and current status
  family while combining check/insert transactionally.
- Offline create preserves `{success,session_id,session}`; claim preserves
  `{success,client_id,session_id}`. Both use service alias attachment and
  verify collisions.

## Concurrency Design

The unique index guarantees at most one row per non-null schedule key. Under
READ COMMITTED, a concurrent targeted `INSERT ... ON CONFLICT
(week_id,date,red_class) DO NOTHING RETURNING ...` waits for the competing
insert. One wins; the other returns no row, then a subsequent SELECT observes
the committed winner. `WHERE NOT EXISTS` is an optimization, not a lock. Do
not add a schedule-key advisory lock for duplicate prevention.

For creation that reads effective assignments, acquire
`schedule_weeks FOR SHARE` before the assignment read and insert. Existing
schedule save takes `FOR UPDATE` on that same row, so the assignment snapshot
is serialized with schedule changes while multiple materializers can hold
compatible shared locks. This lock does not replace the unique index. Pure
resolve of an already-known session need not acquire it unless close-state
semantics require it.

| Race | Required outcome |
| --- | --- |
| Two GETs / two scheduler replicas / GET vs scheduler / CLI vs GET | Unique index admits one row; every caller resolves the same row. No leader or advisory lock required for correctness. |
| Offline create vs materializer | One session row; offline transaction attaches a verified alias after resolving the canonical key and assignment. |
| Assignment save vs materialize | Week shared/exclusive locks serialize. Materializer-first means schedule save sees the session and follows current 409 policy; save-first means materializer uses committed effective assignment. |
| Existing session edited while materializer runs | Insert conflict does not update row. Reread preserves committed state/children. Alias attachment is separately serialized by normal tuple/unique locks. |
| Session deletion vs materialize | Unique key alone does not define lifecycle. Owner approved in-year tombstone/archive and complete annual purge of old sessions/dependents. No reset epoch/fence, year ownership or source runbook exists; W13/W29 lifecycle work blocks this race. |
| Same alias UUID races across sessions | Alias PK arbitrates; loser rereads and compares owner. Same mapping is idempotent; different mapping returns explicit conflict. |

Do not use `FOR UPDATE` on existing session solely to preserve it: the
materializer does not update it. Alias pointer mutation has its own normal row
lock. Class/session deletion coordination remains outside this slice.

### Conflict Handling

- Session key: targeted conflict clause, then select winner in a subsequent
  statement. Never map expected duplicate to HTTP 500.
- Alias: targeted conflict clause then read/verify `session_id` and `red_class`.
  Different owner is a conflict, not success.
- `duty_sessions.client_id`: separate unique constraint. Either stop writing
  it after verifying consumers or classify its collision separately; schedule
  conflict handling will not catch it.
- Duplicate base assignments with different duty classes: integrity error,
  not arbitrary winner.
- Retry only safe serialization/deadlock cases with a bounded count. Alias
  ownership and invalid assignment conflicts are not blind retry cases.

## API Compatibility And Risks

Service and adapters stay separate; each entry point keeps its own response.
Owner confirmed synchronous GET materialization/error, second-client aliases,
distinct timestamp meanings, reopen/repair/reclose, prospective deactivation
and in-year archive. The owner has also approved complete active-system purge
of old-year operational rows and files, resolving the annual purge boundary.
Engineering still needs exact GET status mapping and durable timestamp
representation; generation fencing, ownership mapping and reset execution
remain unimplemented. Historical period attribution remains unresolved.

## School-Year Lifecycle Source Findings

No tracked year-end reset workflow was found. `backend/package.json` only
defines credential/PIN resets and account/admin seed scripts. Admin APIs can
add a school year and manage semesters/months, but no school-year delete
route or class seed/reset command exists. `classes.name` is globally unique;
classes do not carry school-year IDs. `classes.id` uses an identity sequence.

`backend/utils/init.js` always upserts `2026-2027`, semester 1 and `09/2026`
from `ensureDefaultTimeHierarchy()`. A reset that removes this hierarchy and
restarts the backend can recreate the fixed year. Its year-summary seed also
creates a summary for the configured school-year value when no year summaries
exist. Treating this initializer as the annual reset would therefore produce
mixed state.

The current SQL has no year/generation field on sessions, aliases or operation
IDs. Alias and ledger rows cascade with session deletion. Class delete can
cascade schedule assignments, sessions, scores, evidence metadata and other
class-linked rows, while other FK references can restrict or set null. Files
under duty evidence/signature directories are not removed by that cascade.
There is no outbox, reset epoch or tombstone table. W01/W02 and W03 can insert
missing keys while their week and assignment remain; old offline operations
have no year-generation token to distinguish an expired year.

For the owner-approved reopen -> repair -> reclose workflow, the weekly reopen
route sets `week_closings.closed_at=NULL` and `schedule_weeks.status=limited_edit`.
GET's closure check uses synchronized `schedule_weeks.status`; the scheduler's
`dutyAutoCreate.isWeekClosed()` currently returns true when any `week_closings`
row exists, even with `closed_at=NULL`; the CLI has no closure check. The
shared service/adapters must make reopened state consistent and keep repair
date-scoped. `week_closings` retains only the latest mutable value, not the
reopen/repair/reclose sequence.

These facts do not establish the external reset sequence or deployed storage
ownership. Required before implementation: locate/audit any actual reset
runbook/source and deployed catalog; map every old-year table and managed
storage root; define a reset barrier for all replicas and clients; advance a
platform generation high-water mark before purging aliases, ledgers and
receipts; reject old generation before operation lookup; reconcile DB
references with bytes; prove zero old-year rows and bytes; and verify
startup/seed cannot recreate retired-year state. No operational archive may
remain queryable in active EDP. Backup location/retention remains separate
under SY-15 and is not inferred from purge approval.

## Migration Notes For A Future Reset Design

These are review checks, not an approved reset implementation:

- Deactivate/archive class/session rows during the active year. The owner has
  approved physical purge of all old-year operational rows and files at reset;
  no historical in-app archive remains.
- Block materializers, W04/W05 and mutation routes during reset or prove a
  shared reset epoch across all replicas. Current routes have no reset epoch.
- Advance the platform generation high-water mark before purging aliases,
  operation ledgers and receipts. Reject every old-generation request before
  lookup so deleted operation IDs cannot bind to a new-year session. Do not
  reuse class/session IDs or reset identity sequences.
- Resolve FK restrictions/cascades before deleting metadata; inspect local
  evidence/signature/absence/support bytes and reconcile them before rows are
  purged. SQL cascade alone is not file cleanup.
- Make reset phases resumable and expose an incomplete/blocked state. Do not
  permit the seed phase until full database and managed-storage scans prove
  zero old-year operational rows and file bytes.
- Parameterize or otherwise approve the startup default hierarchy before
  relying on `initDb()` in a new-year reset. Current hard-coded default can
  recreate the old year.
- Seed new class names only after old globally unique names are intentionally
  removed; verify new identity IDs and score queries are scoped to new-year
  weeks/periods.

The proposed lifecycle, reset order, recovery boundary, seed flow and test
cases are now consolidated in
[`school-year-lifecycle-architecture.md`](school-year-lifecycle-architecture.md),
[`year-end-reset-design.md`](year-end-reset-design.md),
[`school-year-bootstrap-design.md`](school-year-bootstrap-design.md), and
[`school-year-reset-test-plan.md`](school-year-reset-test-plan.md). This is a
design proposal, not source evidence or implementation authorization. G1
remains `BLOCKED` pending deployed catalog/external runbook audit, generation
fencing, file reconciliation, startup changes and PostgreSQL recovery tests.
Old-year operation receipts are purged; the platform-level generation
high-water mark survives. Required backup destination/access/retention config
and isolated restore verification follow SY-15.

## Readiness And Order

**BLOCKED** for the full W01-W05 implementation. Owner policy choices are
recorded, but tests are not run and reset/tombstone/file/stale-client
requirements cannot be met from current schema/routes. W01-W04 mechanics can
be implemented only after G1 opens. Recommended sequence: prove PostgreSQL
constraint/lock behavior; implement lifecycle control, generation fence and
reset operations; implement the bounded shared service and synchronous GET
adapters; implement reopen-repair-reclose; then integrate W04/W05 with new
alias and timestamp compatibility tests.

No source or runtime behavior is changed by this plan.

## Test Exit Criteria

See [`session-materialization-test-plan.md`](session-materialization-test-plan.md).
