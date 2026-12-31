# School-Year Lifecycle Implementation Plan

## Status And Scope

Implementation plan only. It is the handoff for the first source-change day;
it does not change or authorize runtime behavior by itself. Owner policy is
fixed: purge all old-year operational DB rows and managed bytes, no in-app
historical archive, preserve platform identity/config needed for the next
year, use new class IDs, fence old generations, verify DB and files before
activation. SY-02/08/10/12/13 engineering choices are closed in the
[decision register](school-year-lifecycle-decision-register.md). SY-15
requires configured encrypted external backup plus successful isolated
restore before purge. A deployment without that configuration cannot reset.

## Source Anchors

- Startup calls `initDb()` and starts the Duty scheduler before listening:
  [`server.js`](../backend/server.js#L98). `initDb()` runs the fixed default
  hierarchy upsert at [`init.js`](../backend/utils/init.js#L403), implemented
  at [`init.js`](../backend/utils/init.js#L155). This must stop being a year
  selector.
- Router mounts are in [`server.js`](../backend/server.js#L77). Lifecycle
  enforcement must precede the existing `/api` route mounts and still recheck
  lifecycle state inside each mutation transaction.
- Schedule hierarchy APIs are in
  [`schedule/routes.js`](../backend/modules/schedule/routes.js#L772); class
  create/delete/deactivate are in
  [`classes/routes.js`](../backend/modules/classes/routes.js#L82).
- Duty online/session writers and delete are in
  [`duty/routes.js`](../backend/modules/duty/routes.js#L2602) and
  [`duty/routes.js`](../backend/modules/duty/routes.js#L5606). Offline
  manifest/bootstrap/status/create/claim/operations are in
  [`offlineRoutes.js`](../backend/modules/duty/offlineRoutes.js#L329).
- Absence, support, bonus, rules and settings writers are mounted from
  [`server.js`](../backend/server.js#L80) through
  [`server.js`](../backend/server.js#L90); detailed writer coverage is in
  [`backend-write-path-inventory.md`](backend-write-path-inventory.md).
- PostgreSQL schema is initialized from
  [`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L1).
  There is no checked-in general migration framework. The implementation must
  add an ordered, ledgered migration runner before destructive lifecycle work.
- Browser queue contract is in
  [`types.ts`](../frontend/src/offline/duty/types.ts#L1), local persistence in
  [`storage.ts`](../frontend/src/offline/duty/storage.ts), reconciliation in
  [`repository.ts`](../frontend/src/offline/duty/repository.ts), and sending
  in [`syncEngine.ts`](../frontend/src/offline/duty/syncEngine.ts).
- Rust currently models operation and sync contracts in
  [`duty.rs`](../crates/edp-core/src/duty.rs),
  [`duty_sync.rs`](../crates/edp-application/src/duty_sync.rs) and
  [`edp-sync`](../crates/edp-sync/src/lib.rs); no current Rust DTO has a year
  generation. `edp-api` has no Duty gateway yet. WASM, GPUI and mobile FFI
  must use the same contract when they add Duty sync.
- Admin navigation is in [`App.tsx`](../frontend/src/App.tsx#L80); existing
  schedule hierarchy UI is `AdminTimeManagement.tsx`, not a lifecycle tool.

## Target Contracts

### Lifecycle Control

Use one durable platform control row containing `state`, active
`school_year_id`, monotonically increasing `generation`, maintenance flag and
phase (`ANNOUNCED_SYNC_WINDOW`/`CUTOFF`), window ID/cutoff, revision and
current operation ID. Per-reset/seed operation rows hold phase,
cursor and sanitized progress only while incomplete. When the new year is
ACTIVE, delete old reset operation details and manifests; only current state
and generation high-water remain. A `BLOCKED` or `RETRYABLE_FAILURE` is an
operation status while lifecycle remains in maintenance, not a transition to
ACTIVE.

| Transition | Guard |
| --- | --- |
| `DRAFT -> ACTIVE` | Initial seed, account mapping, scoring and permissions all validate; one active generation is committed. |
| `ACTIVE -> CLOSING` | Admin operation claim is exclusive; preflight passed; announced queue window completed; lifecycle row update closes mutation intake and increments revision. |
| `CLOSING -> RESETTING` | All admitted transactions/leases/workers drained, no server-side unknown state, external encrypted backup restored/verified, ownership manifest has no unresolved item. |
| `RESETTING -> READY_FOR_SEED` | Generation fence advanced; every DB phase committed; all old-year DB records and managed bytes have zero-count verification; no pending/failed/dead-letter cleanup remains. |
| `READY_FOR_SEED -> INITIALIZING` | Versioned manifest/digest validates; exclusive seed batch claimed; all purge postconditions still hold. |
| `INITIALIZING -> ACTIVE` | New classes/assignments, account mappings, scoring snapshot and access checks pass atomically. |

Transitions use compare-and-set on lifecycle revision and operation ID.
Same-operation retries return current phase; a different concurrent reset or
seed is rejected. Once `RESETTING` starts there is no transition back to the
old ACTIVE generation. Failures stay in maintenance and resume by cursor.

Lifecycle API proposal, all admin-authorized except client bootstrap/status:

| Endpoint | Contract |
| --- | --- |
| `GET /api/school-year-lifecycle/status` | Current state, active year/generation, maintenance flag and active operation summary; no old-year report/archive. |
| `POST /api/school-year-lifecycle/preflight` | Dry-run by immutable target year ID; returns scoped counts, queue/server-worker states, ownership gaps, storage inventory and backup/restore status. No mutation. |
| `POST /api/school-year-lifecycle/maintenance` | Announces a pre-cutoff sync/discard window while lifecycle remains ACTIVE; returns its operation/window ID. Queue routes remain generation-validated during the bounded window; compliant clients stop local capture and drain/discard. Server cannot prove device-local queue creation time or unreachable queue state. |
| `POST /api/school-year-lifecycle/resets` | Commits the cutoff, transitions to CLOSING and claims one global reset operation ID. Duplicate request returns current operation; concurrent different operation conflicts. |
| `GET /api/school-year-lifecycle/operations/:id` | Current resumable phase/status/counts only. Old detailed row is removed after activation. |
| `POST /api/school-year-lifecycle/operations/:id/resume` | Resumes the first incomplete idempotent phase; cannot bypass failed verification. |
| `POST /api/school-year-lifecycle/bootstrap/validate` | Validates versioned manifest, digest, roster, calendar, assignments, account mapping and scoring snapshot. |
| `POST /api/school-year-lifecycle/bootstrap` | Starts/resumes idempotent `seed_batch_id`; no ACTIVE state until all validation passes. |

Stable write errors: `503 MAINTENANCE_MODE` after admission closes,
`409 GENERATION_CLOSED` for an older generation, `428 GENERATION_REQUIRED`
for a legacy mutation missing year/generation after enforcement, and `409
IDEMPOTENCY_CONFLICT` for same-generation operation ID with changed payload.
Responses preserve current success fields while adding generation data
additively during rollout. A stale error is terminal for that queued operation:
browser/Rust workers stop auto-retry, quarantine the old queue, require an
explicit local clear/discard action, then download a fresh bootstrap. They
never retag old operations.

### Generation Envelope

Every new mutation carries server-issued `school_year_id`, `generation`, a
signed `generation_capability` bound to installation/class/year/generation,
`operation_id` when operation-backed, and a versioned payload hash. The
capability supplements, but never replaces, the existing authenticated server
session. Sign the capability with a versioned, domain-separated HMAC derived
from the existing server-managed session secret; do not add a hard-coded key
or trust a client-provided generation value by itself. Session create/claim
also carries its client session alias. The backend validates capability
signature and compares its claims to lifecycle DB state before looking up
alias/session/operation ID, then repeats the state/generation check under the
mutation transaction. No local clock-derived year is accepted. Operation
uniqueness is scoped to generation; old ledgers and receipts are purged after
the fence is advanced. Each client mints fresh operation and session-alias
UUIDs after bootstrap; a logical operation identity is
`(generation, operation_id)`. Old queue entries retain their old signed
capability and cannot be retagged by changing an unsigned generation field.
No historical UUID registry is retained because that would keep per-operation
data after the approved purge.

## Schema And Migration Plan

Add an ordered migration ledger and scripts because current `initDb()` schema
application is not a versioned migration system. Never execute destructive
DDL/DML from normal startup. Proposed additive structures:

- `school_year_lifecycle`: singleton state, active year, generation high-water,
  maintenance flag, revision and active operation pointer.
- `school_year_lifecycle_operations`: reset/seed operation ID, target year,
  generation, kind/status/phase/cursor and sanitized counts. Keep only while an
  operation is incomplete; delete reset details after new ACTIVE transition.
- `school_year_seed_batches`: year ID, batch ID, manifest version/digest,
  status and phase cursor; unique `(school_year_id, batch_id)`.
- Versioned immutable `school_year_scoring_snapshots` and snapshot rule rows,
  keyed by year and manifest version/digest. Do not silently copy mutable
  global `rules` into a new year without an approved manifest.
- `classes.school_year_id`, normalized name and source/import key; replace
  global name uniqueness with `(school_year_id, normalized_name)` after
  replacing name-based FKs with immutable class IDs.
- `school_year_id` on mixed/text-period tables whose year cannot be enforced
  by a required FK path. Sessions carry a direct year/generation snapshot.
  Child violations/signatures can inherit via required session FK.
- Class ID FKs in schedule assignments/versions, Duty sessions, timetable
  entries, bonus/scoring rows and other current class-name references. Preserve
  display name separately for responses/reports during compatibility.
- `generation` on current-year aliases and operation rows; operation unique
  key is `(generation, operation_id)`. These remain normal in-year records and
  are fully deleted with the old year.
- Attachment identity/year/owner/hash/state and file lifecycle outbox rows
  that survive only until committed byte cleanup is verified. Old-year
  attachment metadata and outbox rows are then purged.
- `accounts.class_id` becomes `ON DELETE SET NULL` (or equivalent migration
  semantics) after existing account-to-class links are explicitly cleared
  before class purge. Preserve account IDs/credentials; only the approved
  roster mapping can attach a new class ID.

Backfill current active-year ownership while data is still needed. Derive
session/evidence/weekly rows through week -> month -> semester; map text month,
semester and year keys against actual hierarchy and validate class identity.
Resolve support items through linked year/class/session and classify shared
settings explicitly. Any unmapped row/file blocks migration/reset; do not
guess by class-name/date. Migration DoD includes exact pre/post row counts,
FK validation and rollback rehearsal before constraints become NOT NULL.

## Transaction And Lock Order

All business write transactions acquire locks in this order:

1. Platform lifecycle singleton `FOR SHARE`; reset/maintenance transition
   obtains it `FOR UPDATE`, waits for admitted mutations, then closes intake.
2. Affected week rows ascending by ID (`FOR SHARE` for effective assignment
   reads; `FOR UPDATE` for schedule/close writes).
3. Lease/fence row when the operation uses a sync lease.
4. Class rows ascending by immutable class ID when validating class state.
5. Session rows ascending by ID.
6. Operation IDs and attachment IDs in stable sorted order.
7. Domain mutation, operation ledger, audit/revision and file outbox intent;
   commit once.

For every writer, generation validation is repeated under this lock scope.
Lifecycle transition never takes a week/session lock before singleton control.
Reset worker claims only one reset globally and purges in bounded transactions
after CLOSING holds the exclusive maintenance barrier. File I/O occurs after
SQL commit; worker does not hold domain locks while deleting bytes.

## Ordered Implementation Phases

### Phase 0: Deployed Inventory And Release Preconditions

**Source/config:** add a read-only catalog/storage inventory command under
`backend/scripts/` and document the operator reset/restore checklist. Compare
deployed FK/index schema with `schema.postgresql.sql`; enumerate every
`backend/assets` root, external volume, scheduler/cron and direct DB writer.
Resolve existing classes, period-key rows, support records and current roster
mapping without changing them. Deployment supplies encrypted backup location,
credentials/ACL, configurable retention and isolated restore target.

**Tests:** catalog fixture covers all FK actions; inventory fixtures include
referenced, orphan, missing and shared files; backup restore drill validates
DB and file manifest. **DoD:** no unknown production table/storage/writer;
backup and restore verify; data mapping and rollback evidence are signed off.
This phase can run in parallel with Phase 1's additive lifecycle-control
foundation. It is a hard prerequisite only for data backfill, constraints that
depend on ownership, enforcement cutover and every destructive reset phase.

### Phase 1: Lifecycle Schema, Migration And Startup Gate

**Files:** new `backend/sql/migrations/` ordered migration(s), migration
ledger/runner under `backend/scripts/` and `backend/utils/`; add explicit
migration commands to `backend/package.json`; update
`backend/sql/schema.postgresql.sql`; update `backend/utils/init.js` and
`backend/server.js`. First add lifecycle control/operation tables and a
migration ledger additively. Remove fixed 2026-2027/09-2026 startup upsert and
implicit year-summary seed, replacing it with validated durable lifecycle
bootstrap. Defer class/record ownership backfill and destructive constraints
until Phase 0 mapping passes. A server in CLOSING/RESETTING/READY_FOR_SEED/
INITIALIZING must not start normal scheduler or writes.

**Tests:** fresh install, control-row migration replay, additive upgrade on
existing DB, server restart in every lifecycle state and absent default-year
case. **DoD:** migration is versioned/idempotent, no destructive backfill has
run without Phase 0 mapping, startup never creates/selects a hard-coded year,
and incomplete lifecycle states stay gated.

### Phase 2: Backend Mutation Gate And Generation Fence

**Files:** add `backend/modules/school-year-lifecycle/{routes,service,repository}.js`
and a shared transaction gate/helper under `backend/utils/`. Mount before
feature routers in `backend/server.js`, but enforce again in transaction.
Wire all mutation surfaces from W01-W29, starting with
`modules/duty/routes.js`, `duty/offlineRoutes.js`, `classes/routes.js`,
`schedule/routes.js`, then bonus/rules/system-settings/absence/support. Reads
and login remain available as specified; mutations require generation after
cohort cutover. Protect background `dutyAutoCreate`, backfill and maintenance
scripts too. Do not implement only offline-route middleware.

**Tests:** two concurrent writers against maintenance cutoff; every writer
returns MAINTENANCE_MODE after cutoff; stale and missing generation rejection
before operation/alias/session query; old and new generation same operation UUID
isolation; direct worker/CLI bypass tests.
**DoD:** source inventory W01-W29 has a generation check row for every writer,
and no mutation can commit after the exclusive cutoff.

### Phase 3: Client Queue Disposition And Compatibility

**Files:** add generation/year to browser DTOs and persisted IndexedDB records
in `frontend/src/offline/duty/types.ts`, `storage.ts`, `repository.ts`,
`syncEngine.ts` and `DutyOfflineContext.tsx`; surface maintenance/stale state
in `frontend/src/pages/co_do/CodoDashboard.tsx`. Persist a stable random
installation ID in platform storage; it is diagnostic/binding data, never
authorization. Update Rust
`crates/edp-core/src/duty.rs`, `edp-application/src/duty_sync.rs`,
`edp-sync/src/lib.rs`, and introduce generation-aware request envelope/gateway
under `crates/edp-api` when its Duty adapter is added. Keep WASM, GPUI and
mobile FFI contracts aligned before they are enrolled as writers.

**Queue handling:** before cutoff, connected clients sync or explicitly
discard; `syncing` is drained. Retryable/permanent failure requires a visible
disposition. An unreachable device is not falsely reported empty and does not
block reset forever. Its old generation is rejected on return; it must
quarantine/clear its old queue and rebootstrap. Never keep old ledger/receipt
rows to help a replay. Current browser `failed` is not enough to distinguish
retryable from permanent; add a stable failure class/error code and disposition
field. Legacy ambiguous `failed` records are treated as unknown until the
reachable client reconciles or explicitly discards them.

**Tests:** IndexedDB upgrade and queue state tests, Node contract tests, Rust
serde/queue tests, cross-platform fixtures for every error code, lost response
old-generation retry, unreachable-device scenario and operation ID reuse.
**DoD:** all supported writers attach server-issued year/generation; legacy
mutations are rejected after cutover; old queues cannot auto-retry or retag.

### Phase 4: Materialization And Schedule Ownership

**Files:** consolidate the six GET callers, startup/midnight scheduler,
backfill CLI, `/api/duty/create` and offline create/claim through one bounded
service in `backend/modules/duty/` plus `backend/utils/dutyAutoCreate.js` and
`dutyBackfill.js`. Add class IDs/year scope to `classes/routes.js` and
`schedule/routes.js`; preserve old response fields during transition. Adapt
offline manifest/bootstrap to return year/generation.

**Tests:** concurrent GET/scheduler/backfill/online/offline creates; class
same-name across years with different IDs; generation mismatch; schedule save
versus materialize lock orders; closed/reopened-week parity; startup under
maintenance and no old session recreation.
**DoD:** all W01-W05 producers call one materializer, persisted sessions bind
to exactly one year/class ID/generation, and old generation cannot create or
claim a new session.

### Phase 5: Database Purge Worker

**Files:** lifecycle service/repository and a resumable worker under
`backend/modules/school-year-lifecycle/`; migration-defined year keys; class
account detach; period-key cleanup in `duty/routes.js` scoring paths; explicit
support/absence references in `modules/support/routes.js` and
`modules/absence-evidences/routes.js`. Maintain a fixed reviewed FK dependency
manifest generated from deployed catalog. Batch delete dependencies before
parents. Purge completed reset details when new year activates.

**Tests:** every FK CASCADE/RESTRICT/SET NULL edge, text-key month/semester/year
summary and adjustment rows, JSON assignment history, support references,
class-account detach, account credential preservation, partial-batch restart,
and zero-row query across all in-scope tables.
**DoD:** old-year operational DB rows count is zero; no unresolved source
ownership gap; platform accounts/config remain; generation high-water is greater
than old generation; no historical query path can return old-year data.

### Phase 6: Filesystem Outbox And Reconciliation

**Files:** extend `backend/modules/duty/dutyFiles.js`,
`modules/absence-evidences/routes.js`, `modules/support/routes.js` and create
the lifecycle outbox worker/storage adapter. Make stable attachment identity,
year ownership, hash, size and state authoritative. Resolve backend assets
volume and any external stores from Phase 0 inventory.

**Tests:** DB commit then worker crash; retry/delete twice; file missing;
orphan with proven old-year ownership; unknown/shared file blocks; concurrent
upload/download drain; dead-letter retry; rollback leaves bytes intact;
all managed roots zero-old-year scan.
**DoD:** every required old-year file is physically absent and verified;
outbox has no pending/retry/dead-letter items; reset cannot complete on
unverified or unknown files.

### Phase 7: Seed, Account Mapping And Scoring Activation

**Files:** lifecycle bootstrap service plus new `backend/scripts/` manifest
validator/import command; update class/account paths in `classes/routes.js`,
auth/account class resolution, `schedule/routes.js`, rules/scoring consumers
in `duty/routes.js` and bonus routes. Define versioned manifest schema and
immutable scoring snapshot tables; do not auto-inherit prior-year rules.

**Tests:** manifest digest drift, same batch retry, concurrent batch, duplicate
class names in same vs different years, account identity preservation and
roster mapping, unused-account disabling, scoring snapshot mismatch, complete
permissions and schedule validation.
**DoD:** manifest, class set, assignments, account mapping and exact scoring
snapshot validate; IDs are new; no old links/data exist; ACTIVE is committed
only after all validations pass.

### Phase 8: Admin Workflow And Maintenance UI

**Files:** add `frontend/src/pages/admin/AdminSchoolYearLifecycle.tsx`, a
small lifecycle service under `frontend/src/services/`, and route/nav entries
in `frontend/src/App.tsx` and `frontend/src/pages/admin/AdminLayout.tsx`. Use existing admin patterns and
API contracts; do not expose detailed old-year reports after activation.

UI flow: validate manifest and backup/restore; show exact preflight counts and
ownership/queue exceptions; schedule maintenance; present connected-client
sync/discard disposition; start/resume reset; show current phase and blocked
reason; require manifest approval; apply account mapping; validate scoring;
activate. Maintenance remains on until every backend/file/permission check
passes. UI cannot override server gates.

**Tests:** admin role, double-submit, reload during reset, resume, stale client,
failed backup, file dead-letter, validation failure and activation gate.
**DoD:** all steps are recoverable by operation ID; no UI action can mark a
failed reset complete or activate a partial seed.

### Phase 9: Staged Rollout And Recovery Drill

Deploy schema read-compatible first, then Node lifecycle/observability with
generation observation, then browser clients, then Rust clients when their
Duty gateway exists. Require generation by server cohort only after every
writer and direct job is inventoried. Schedule a non-production full restore
and reset rehearsal; then perform production reset only through the approved
maintenance workflow. No partial old/new dual-write window is allowed.

**Tests:** full reset/seed E2E, multi-replica maintenance, worker restart at
every phase, backup restore, old browser/Rust requests, all W01-W29 writer
coverage, full DB/file zero scans and report/scoring isolation.
**DoD:** every phase below passes, operational runbook/config is installed,
no bypass writer remains, and rollback/restore boundaries are rehearsed.

## Rollback And Recovery

Before generation cutoff/purge, cancel maintenance only if no cutoff or
mutation barrier committed. After cutoff but before purge, retry/drain may
continue; reopening the old year requires an explicit audited transition and
all old queues remain on the same generation. Once DB purge or physical file
delete begins, transaction rollback cannot reconstruct earlier committed
batches. Retry forward from phase cursor. If retry cannot recover, restore the
mandatory external backup into isolated recovery, validate it, then follow an
explicit operational recovery decision. Never restore old-generation writes
to the active new year, never lower high-water generation, and never deploy
old writers that omit generation. No downgrade may delete lifecycle control
or generation history.

## Overall Definition Of Done

- `ACTIVE -> CLOSING -> RESETTING -> READY_FOR_SEED -> INITIALIZING -> ACTIVE`
  transitions are guarded, idempotent, exclusive and restartable.
- Every Node/Rust/browser writer validates generation before old identity
  lookup and transactionally at mutation; stale generation never mutates.
- Server-visible work is drained/disposed; unreachable device queues are
  fenced and require local clear/rebootstrap.
- External encrypted backup restores successfully before purge.
- Full deployed-schema FK inventory is mapped; every old-year DB table and
  mixed/text-key reference is purged; zero-old-year DB scan passes.
- Every old-year managed byte is removed by committed outbox; zero-old-year
  storage scan passes; no dead-letter/pending item remains.
- New class identities, account mapping, versioned seed manifest and scoring
  snapshot validate; same names work with new IDs and no old joins.
- Permissions, schedules, reports, scoring and bootstrap all isolate the new
  generation; platform identities/config remain available.
- The system remains in maintenance until all checks pass. Backup retention is
  configured externally; no in-app historical archive exists.
