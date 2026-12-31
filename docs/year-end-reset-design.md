# Year-End Reset Design

## Scope And Guardrails

Reset is a controlled operation for a persisted `school_year_id` and reset
operation ID. It is not a bulk delete by year name, class name, date range, or
`TRUNCATE`. It must coordinate every backend writer, scheduler, materializer,
offline client, database row and external file. Owner policy is approved:
every old-year operational record and school-year-specific file is purged from
active EDP. There is no queryable in-app historical archive. A verified,
encrypted external backup is mandatory; deployment supplies its destination,
access and retention configuration under SY-15.

Source facts and schema gaps are documented in
[`school-year-lifecycle-architecture.md`](school-year-lifecycle-architecture.md).
The source-change roadmap is in
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md).
Current class/session deletion is not a safe annual reset mechanism: cascades
remove DB ledger/evidence metadata but do not remove filesystem bytes; period
summary tables have text keys without hierarchy FKs; support and exemption FKs
may restrict or null references. See the table inventory below and
[`backend-write-path-inventory.md`](backend-write-path-inventory.md).

## Reset Operation Record

Proposed durable `lifecycle_operations` row: UUID operation ID, kind, target
school-year ID, old and next generation, status, current phase, phase cursor,
preflight report/hash, backup reference, actor/reason, timestamps, counts,
last error code, retry count, and version. Each phase has idempotent start,
progress and completion records. A unique active operation per school year
and a global lifecycle advisory/control-row lock prevent two admins or
replicas from resetting/seeding concurrently. PostgreSQL row locks and
transactional compare-and-set are authoritative; process memory is not.

## Ordered Phases

### 1. Preflight

Resolve exactly one target year by immutable ID, verify the declared end date
and produce a dry-run report grouped by table, file category and disposition.
Validate FK closure and find rows/files with unknown ownership. Check the
mandatory configured external backup and restore-verification result, active
requests, session leases, scheduler/materializer runs, open weeks, in-flight
uploads/downloads, missing file bytes, orphan files, disk capacity and DB
connectivity. Missing backup configuration or failed restore verification
blocks purge (SY-15).

Do not silently skip server-visible work. Before maintenance, give connected
clients a sync/discard window. Pending and retryable operations may sync before
cutoff or be explicitly discarded by the authenticated client; permanently
failed operations require an explicit disposition while the client is
reachable. A `syncing` operation/transaction/lease must finish or roll back.
Any server-side operation with unknown outcome blocks reset until reconciled.
Current EDP does not own a durable queue for disconnected devices: the server
cannot prove their local pending/failed items are gone. They do not block reset
indefinitely; the mandatory generation fence makes all their later requests
stale. Store server-side counts and manifest digest, not old operation payloads
or receipts. Do not treat backup as an in-app archive.

### 2. Close Intake And Drain

Schedule maintenance and announce a pre-cutoff sync/discard window while the
year is ACTIVE. Reachable clients stop creating local work and drain existing
generation-valid queue operations; permanently failed items require explicit
discard. At the server cutoff transition
`ACTIVE -> CLOSING` and reject every new mutation targeting the old year,
including direct/admin writes, uploads, class/schedule edits, queue operations,
background work and materializers. Requests already inside a transaction
finish or roll back before the barrier is acknowledged. Set lifecycle
generation closed and fence worker leases. Wait for in-flight DB transactions,
leases and file transfers to drain; timeout leaves `CLOSING` and resumable,
not reset-complete. Scheduler checks state before selecting work and each
materializer checks it transactionally before insert. No frontend-only lock.

After the barrier, final server-side transaction/lease/worker reconciliation
must show zero unresolved operations. Device-only queues on disconnected
clients are not observable and are fenced by the new generation. Advance the
durable platform-level minimum accepted generation before deleting any old-year operational ledger or
alias. This high-water mark, not a retained per-operation tombstone, rejects
every stale request before ID lookup.

### 3. Verified Backup And Freeze Inventory

After the generation cutoff and drain, create a transactionally consistent,
encrypted backup outside active EDP database and managed file storage. Restore
it to an isolated environment and verify database and file-manifest integrity
before any purge. Destination, access and retention come from approved
deployment configuration; no duration is hard-coded. Backup is not mounted or
queried by the EDP app. Failed backup/restore verification leaves the year in
maintenance without beginning purge.

Transition to `RESETTING`. Capture an immutable manifest of target row counts,
IDs and managed files for verification. This is a temporary reset control
artifact, not an operational archive, and is purged after successful
completion. Stop any legacy writer cohort that cannot carry/enforce
generation. Do not create an active-EDP historical snapshot or export. If an
external backup is required, and its location/access/retention are governed by
deployment configuration under SY-15.

### 4. Database Purge

Use bounded, year-ID-scoped transactions in FK dependency order. Every batch
has a stable phase cursor and can replay. Purge score/cache/adjustment and
AI/report rows; absence exemption links and evidence; old-year support tickets,
messages, attachments and notifications; Duty children (violations,
signatures, revisions, evidence metadata, AI chat, daily bonus); operation
ledgers and aliases; Duty sessions; assignment/version/week rows; bonus
uploads and week closings; months/semesters; old-year class-owned operational
rows and classes; text-key summaries/adjustments after exact scoped mapping;
year-specific audit/report rows; and the school-year hierarchy last. Before
class purge, clear old `accounts.class_id` links in a transaction so the
current `ON DELETE CASCADE` does not delete platform account/credential rows.
Keep those account rows; reattaching them to new class IDs waits on SY-10.
Actual FK order must be generated and reviewed from the deployed PostgreSQL catalog
before implementation. `RESTRICT` references and text-key score tables require
explicit handling, not assumptions.

Do not retain an operational archive, old-year aliases, operation receipts,
ledger rows, detailed reset reports or year-owned audit rows in active EDP.
Keep only platform-level identities/configuration explicitly needed for the
next year, such as admin/account credentials, global rules/roles, global
settings, passkeys and authentication capability. Clear/reinitialize
year-specific settings and class links under the unresolved account rollover
and seed-manifest policies (SY-10/SY-12). A minimal monotonic generation
high-water mark and active-generation control survive as platform control so
stale requests are rejected before any old operation lookup; this is not an
operational archive. Resolve all ownership before deletion; unknown ownership
blocks completion rather than retaining old-year operational records.

### 5. Filesystem Reconciliation

SQL and filesystem cannot share one transaction. Use a transactional outbox
or equivalent durable file lifecycle table: stage file identity, relative
path, owner/year, byte hash/size, operation ID and desired action in the SQL
transaction. Commit DB metadata removal plus `delete_pending` intent, then
reconcile bytes. Delete only allowlisted canonical paths whose committed
ownership row matches the target year and whose hash/reference checks pass.
Never delete before commit.

For each file: `pending -> deleting -> deleted`, retryable `failed`, or
`dead_letter` after configured retry exhaustion. A DB commit followed by
process failure is resumed from outbox. A filesystem failure keeps reset
incomplete and retries with backoff; dead-letter work requires operator repair
and retry and cannot be manually counted as success.
An already-missing file is a discrepancy, not a successful delete; record and
verify its absence and reconcile metadata/outbox state before completion.
Reconcile orphan files through a full reference scan and ownership manifest,
not filename/date guesses. Every old-year managed file, including orphaned
bytes proven to belong to the reset scope, must be removed. Unknown file
ownership blocks reset until resolved. Stage uploads to a temporary area;
freeze blocks new
uploads and waits for in-flight upload/download handles or expires leases
before purge. On DB rollback, staged files remain unreferenced and are removed
only by a separate age/identity-aware reconciliation. No reset deletes a
file before its SQL intent commits.

The current stores include `backend/assets/duty-evidences`,
`backend/assets/duty-signatures`, `backend/assets/absence-evidences`, and
`backend/assets/support`; Excel output is a derived artifact, not an
authoritative attachment. Exact support path is established by
[`support/routes.js`](../backend/modules/support/routes.js#L1) and must be
scanned as part of implementation. File writers/deleters currently perform
filesystem work outside an encompassing SQL transaction in
[`dutyFiles.js`](../backend/modules/duty/dutyFiles.js#L7),
[`absence-evidences/routes.js`](../backend/modules/absence-evidences/routes.js#L100),
and [`support/routes.js`](../backend/modules/support/routes.js#L64).

### 6. Verify And Ready

Reconcile all phase counts and FK checks, then perform a full active-database
ownership scan: zero old-year operational rows in every in-scope table,
including text-key reports/caches, aliases and operation ledgers. Scan all
managed storage and verify zero old-year bytes, including orphan files. Verify
no required outbox work, active old-generation worker or materializer remains
and the generation fence rejects old requests. Only then transition to
`READY_FOR_SEED`; purge temporary detailed reset manifests/phase reports after
their final check, and remove old reset operation details after new-year
activation. Reset is not complete while database or filesystem
verification is incomplete, unknown ownership remains, or queue disposition
is incomplete. External backup retention is not an in-app archive; backup
creation and isolated-restore verification are mandatory before purge, while
configured retention duration remains an external deployment setting.

## Failure And Recovery

Recovery resumes the same operation ID from the first incomplete phase and
uses idempotent bounded batches. A kill/restart does not reset phase state.
Class/session deletes are not evidence that all bytes or references are gone.
If scheduler is alive, its state gate keeps it fenced; on restart `initDb()`
must not restore fixed defaults or activate a year while a lifecycle operation
is incomplete. If two admins race, one claims the durable operation and the
other receives its status/409. A phase failure records sanitized error and
leaves the lifecycle frozen.

Rollback is limited. Before freeze, canceling CLOSING may restore ACTIVE if
no cutoff was externally issued. After freeze and before any purge, an
audited abort can unfreeze the same old year if preflight invariants still
hold. After DB deletion or file deletion begins, do not claim transactional
rollback. Recovery uses the mandatory external backup under configured SY-15
policy, restored to an isolated environment; it never restores old-generation
rows into the active new year. Never silently reactivate a partially reset
year. Recovery/restore rehearsal is required before rollout.

## Data Inventory

`Year relation` describes source-proven association. The owner-approved target
is complete purge of all old-year operational data and files from active EDP.
`BLOCKED_BY_SOURCE` means a row/file cannot yet be safely assigned to that
scope; it blocks completion until ownership is mapped. It is not an exception
that permits retaining old operational data.

| Table/File | Quan hệ năm học | FK/Cascade | Dữ liệu cần reset? | Giữ lại? | Rủi ro |
| --- | --- | --- | --- | --- | --- |
| `school_years`, `semesters`, `months`, `schedule_weeks` | Direct hierarchy through semester/month | Semesters cascade from year; month cascades from semester; week restricts month delete | Yes, target hierarchy purged last | No old-year hierarchy | Fixed startup seed can recreate default; text month keys also referenced outside hierarchy |
| `week_closings`, `schedule_assignments`, `schedule_assignment_versions` | Week FK; assignment version week FK | Week cascades for closing/assignments/versions | Yes, purge all target-year rows | No old-year schedule or close history | Reopen history is mutable; JSON class references need scoped mapping |
| `classes`, `accounts` | Classes have no year; accounts follow class FK | Account currently cascades from class; many tables FK by class name | Purge old-year classes and links; clear account class FK first | Platform account identities/credentials survive; reattachment is SY-10 | Current cascade deletes accounts unless link is cleared first |
| `duty_sessions`, aliases, operation ledger | Session -> week yields year; no generation columns | Session children cascade; operation ledger cascades through alias | Yes, purge sessions, aliases, ledgers and receipts | Only platform generation high-water control | Old requests must be rejected before ID lookup |
| `duty_violations`, signatures, revisions, evidence images, AI chat, daily bonus | Session FK or week/session FK | Mostly cascade from session/week | Yes, purge all old-year rows and linked bytes | No queryable old-year detail | File bytes outside FK; daily bonus may have weak nullable links |
| `absence_evidences`, files, exemption logs | Evidence has week; class; child files | Week RESTRICT; files cascade; exemption links may RESTRICT session/violation | Yes, after resolving links and committed file outbox | No old-year evidence or review history | Cannot delete week/session first when restricted |
| `weekly_scores`, weekly bonus, bonus uploads | Week and/or class | Week/class cascade varies | Yes, purge all old-year rows | No old-year standings in app | Class-name and nullable mixed keys |
| Month/semester/year summaries, scores, adjustments | Text period key; some class FK, no hierarchy FK | Class-name FKs cascade; no year FK | Yes, after exact target mapping | No historical report/cache lookup | Mapping is source-blocked until period keys are resolved |
| Timetables/entries | Entries class name; timetable itself has no year key | Class-name cascade | Purge year-specific entries and timetable versions | Global current configuration only if explicitly classified | Unknown effective year blocks reset until mapped |
| GVCN AI reports | Class ID + week ID | Cascades on either class/week | Yes, purge target-year reports and associated data | No old-year report lookup | Inputs may include personal content |
| Support tickets/messages/attachments/notifications | Optional class/week/session links; ticket has no year ID | Mixed RESTRICT/SET NULL/CASCADE | Purge every old-year operational item, including attachments | No old-year support data; other platform records only if explicitly needed next year | Ownership mapping and file bytes must be reconciled |
| Rules, system settings, AI settings, admins, passkeys, auth sessions | Global or mixed | Not year-owned unless year-specific values/links | Keep platform-level data; purge/reset year-specific values and links | Explicit platform-level subset only | Seed manifest must distinguish global and year-specific settings |
| Audit logs / operation receipts / lifecycle records | Mixed or proposed durable global | Some current revision logs cascade from session | Purge old-year audit and operation rows; keep current lifecycle control/high-water only | No historical operational audit archive | Detailed reset phase artifacts are purged after completion |
| Duty, signature, absence, support files | Path/category-specific | Not transactional with SQL | Yes, all old-year bytes via committed idempotent outbox | No old-year managed files | Orphans, missing files, upload/download races |

## Closed Operational Decisions

The decisions are closed: server-visible queue disposition and generation
fencing (SY-02), explicit roster-based account mapping with no name matching
(SY-10), versioned approved seed/scoring manifest (SY-12), maintenance through
all verification with no fixed duration (SY-13), and mandatory encrypted
external backup with isolated restore verification (SY-15). Backup
destination/access/retention values remain deployment configuration. No open
choice authorizes retaining old-year operational data.
