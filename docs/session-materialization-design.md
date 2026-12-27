# Session Materialization Design

## Status

Design proposal for W01-W05 in
[`backend-write-path-inventory.md`](backend-write-path-inventory.md). It does
not change source or runtime behavior. Owner confirmed GET auto-materialization
and wait/error semantics, second-client aliases, separate offline/server
timestamps, reopen-repair-reclose, prospective class deactivation, and
in-year session/class archive policy. Year-end reset scope and implementation
remain blocked by missing source/schema support.

## Current Producers

- Six Duty GET handlers call `ensureDailySessionsForDate`.
- Startup repair and local-midnight/daily scheduler call
  `dutyAutoCreate.js`; each Node replica currently starts it.
- `dutyBackfill.js` is a separate manual CLI implementation.
- `POST /api/duty/create` is used by the online frontend.
- Offline `/api/duty/offline/sessions` and `/sessions/claim` create/resolve
  sessions and client aliases.

These producers currently have different code paths. Existing unique
`(week_id,date,red_class)` plus alias uniqueness protect against some duplicate
rows, but do not make eligibility reads, alias ownership, effects or errors
uniform.

## Canonical Operation

All producers should call one backend materialization service with normalized
business date, week ID, red class, source/reason, and optional client alias.
The service owns server-side eligibility validation; callers cannot supply
assignment facts as authority. The database transaction is per schedule key
or bounded date batch, not a whole-week/system transaction.

1. Resolve week by normalized date. When reading an effective assignment and
   creating a missing row, take `schedule_weeks FOR SHARE` before assignment
   lookup and insert. Existing schedule saves use `FOR UPDATE` on this same
   week row.
2. Resolve the effective assignment using `schedule_assignments_for_date`.
   Missing assignment is a no-assignment result; multiple distinct duty
   classes for one red class is an integrity error.
3. Insert the canonical key with targeted `ON CONFLICT
   (week_id,date,red_class) DO NOTHING RETURNING ...`. The unique index is the
   duplicate-creation arbiter; `WHERE NOT EXISTS` is only an optimization. If
   no row was inserted, select the winner and preserve all existing fields.
4. Add an optional offline alias only after verifying that any existing UUID
   maps to this same session/red class. Alias uniqueness is independent from
   session-key uniqueness; never silently accept a UUID mapped elsewhere.
5. Return canonical row plus created/existing outcome to the adapter. Commit
   before non-database work; HTTP, CLI and scheduler adapters keep their own
   response contracts.

Do not take a schedule-key advisory lock for duplicate prevention. PostgreSQL
unique-index arbitration already serializes inserts for this key. The week
`FOR SHARE` lock coordinates assignment state with schedule writers and does
not replace that unique index.

For a batch, enumerate candidate keys from a stable schedule snapshot, sort by
`(week_id,date,red_class)`, and either commit bounded chunks or one transaction
per key. The preferred default is per key (or a small bounded chunk) so one
invalid date does not roll back unrelated sessions. The operation is
idempotent; duplicate calls return the same canonical row.

## Producer Policy

| Producer | Target behavior |
| --- | --- |
| GET handlers | Keep date-wide GET materialization. Await it before the current read query. On failure return an error; retain each route's successful JSON envelope. |
| Startup initialization | A startup repair may call the service for a bounded configured horizon. Failure is observable and must not mark the whole server ready as if complete if that initialization is required for serving. It need not be a single distributed leader because key-level idempotency makes duplicate calls safe. |
| Midnight scheduler | Each replica may attempt work safely through unique-index arbitration; a DB-backed singleton job lock only reduces duplicate scans. Use the approved business date. |
| Manual backfill CLI | Calls the shared service by bounded scope. For a closed week, require an explicit reopen -> repair -> reclose workflow; current CLI is not that workflow. |
| Offline create | Resolve/create and attach a new client alias to the same persisted session. Verify existing UUID mapping and never transfer it. Timestamp is handled separately under SM-08/09. |
| `/api/duty/create` | Preserve authorization and eligibility checks, call same service, return the existing response contract. It must not perform separate check-then-insert callbacks. |

## GET Side-Effect Decision

Owner choice is to keep GET materialization and wait for it. The first GET for
a date can create all missing assignment sessions for that date; a GET whose
requested session exists still fills any other missing date key. Existing
session contents are never rewritten. Successful response envelopes remain
unchanged. A materializer/database failure is an error, with 503 proposed for
transient infrastructure failure; exact status mapping remains engineering
work. GET uses the shared transaction service and unique schedule-key index.

## Concurrency, Replicas, And Recovery

- Same-key producers converge through the unique index. A week shared row lock
  is only needed to serialize effective-assignment reads with schedule saves;
  a singleton scheduler lock is only a scan-work optimization.
- Multiple Node replicas can run startup and midnight scans. Duplicate scans
  are safe when all use the canonical service; a leader lock only saves work.
- A crash before commit leaves no session/alias from that transaction. A crash
  after commit but before response is safe to retry: resolve by schedule key
  and alias and return the canonical row.
- A concurrent unique conflict is resolved by re-reading the canonical row in
  a fresh statement after the conflicting insert completes. If transaction
  isolation hides the winning row, retry the key transaction with a bounded
  retry count.
- A legacy alias may identify an existing session even when schedule lookup
  would otherwise select another candidate. Resolve alias first, then verify
  schedule identity and authorization; report mismatch rather than remapping.
- Duplicate session IDs under different aliases represent aliases to one
  canonical session only when each mapping is valid. A second alias claim does
  not transfer control/ownership. Alias lifecycle after class archival or
  session purge requires policy approval.
- Partial batch failure commits only already-completed key transactions and
  records a resumable cursor/summary. Startup and scheduler retries converge
  from persisted state without a separate exactly-once guarantee.

## Observability

Record producer type, normalized date/key, created/resolved/skipped/conflict
counts, transaction retry count, duration and SQL constraint name. Avoid
logging student data or client secrets. Alert on repeated failures, abnormal
conflict rates, sessions outside schedule eligibility, and divergence between
expected assignment keys and persisted sessions. Expose per-replica scheduler
heartbeat, but do not interpret one replica's heartbeat as proof of cluster
completion.

## Decisions Required

- Exact HTTP status/error mapping for awaited GET materialization failures.
- Startup horizon and whether startup completeness gates readiness.
- Source of school timezone/business date and Sunday exceptions for backfill.
- Whether `/api/duty/create` can create only scheduled sessions or has an
  approved exception.
- Backfill range/rate and audit/recovery behavior during reopen -> repair ->
  reclose.
- Year-end reset scope, tombstone retirement, stale offline-client rejection,
  and reconciliation of DB references with filesystem bytes.

No implementation or schema change is made by this document.

## Implementation Readiness Audit

The source trace and contract differences are recorded in
[`session-materialization-implementation-plan.md`](session-materialization-implementation-plan.md).
Tests are specified in
[`session-materialization-test-plan.md`](session-materialization-test-plan.md).
Owner policy choices for GET, alias sharing, timestamps, closed-week repair,
in-year deactivation/archive and complete year-end active-system purge are
recorded. The full W01-W05 slice remains **BLOCKED** by missing generation
fencing, year ownership, startup changes, reset source/runbook, timestamp
storage, file reconciliation and lifecycle tests. Old operation ledgers and
receipts are purged; the platform generation high-water mark rejects stale
requests before operation lookup. W01-W04 transaction mechanics remain bounded
and do not require a schedule-key advisory lock.
Decision status and verifiable implementation gates are maintained in
[`session-materialization-decision-register.md`](session-materialization-decision-register.md)
and [`session-materialization-implementation-gates.md`](session-materialization-implementation-gates.md).

## School-Year Lifecycle Alignment

Within an active year, owner policy is to preserve session/class history and
use tombstone/archive or deactivation rather than opportunistic physical
delete. At year-end, owner policy is to completely purge old-year operational
database rows and managed files, with no queryable in-app historical archive.
The repository does not show that reset process. It has
global class-name uniqueness, no `school_year_id` on classes, no session
generation or reset epoch on aliases/operation IDs, and no file cleanup tied
to class/session delete. Startup also upserts a fixed 2026-2027 hierarchy.

The consolidated proposed lifecycle, reset phases, bootstrap contract and
failure recovery are now in
[`school-year-lifecycle-architecture.md`](school-year-lifecycle-architecture.md),
[`year-end-reset-design.md`](year-end-reset-design.md), and
[`school-year-bootstrap-design.md`](school-year-bootstrap-design.md). The
repository still does not prove production FK drift, external runbooks, file
ownership beyond checked-in stores, or operator SQL, so implementation remains
blocked until those sources are audited. SM-16 and SM-21 remain blocked as
implementation/source gates; purge policy itself is owner-approved. Backup
destination/access/retention are required deployment configuration under
SY-15, with isolated restore verification before purge.
