# Session Materialization Decision Register

## Authority And Status

This register records owner-confirmed policy choices separately from source
and implementation readiness. The owner confirmed SM-01=B, SM-05=A, SM-06=A,
SM-07=A, SM-08=C, SM-10=C, SM-12=C, SM-13=A*, SM-14=B and SM-15=A*.
SM-01/05/06/07/08/10/12/13/14/15 are `APPROVED` at policy level. The owner
has confirmed complete old-year operational database and file purge at
year-end, resolving the annual boundary of SM-13/SM-15. SM-09, SM-11 and SM-16
remain source/implementation gaps. No confirmation authorizes source, API or
schema work.
See the [`owner decision brief`](session-materialization-owner-decision-brief.md)
for the accepted meaning and lifecycle alignment.

Status meanings:

- `OWNER_REQUIRED`: product/business owner must choose the policy.
- `ENGINEERING_DECISION`: source and consistency invariants support a
  technical choice without changing business policy.
- `BLOCKED_BY_SOURCE`: current code/schema cannot represent or enforce the
  required state; implementation needs further source coverage or an approved
  schema/API phase.
- `NEEDS_CLARIFICATION`: the owner approved a rule but a stated scope boundary
  still lacks a complete decision.
- `APPROVED`: owner-confirmed policy only; implementation can still be blocked
  by missing source/schema support.
- `WAITING`: no owner response has been received for that item.

The register supersedes schedule-key advisory-lock recommendations for W01-W05
in earlier target tables in `backend-consistency-foundation.md`,
`backend-write-path-inventory.md`, `backend-protocol-coverage-matrix.md`,
`sync-protocol-decision-register.md` and
`sync-transaction-and-lock-order.md`. Those documents remain current-state
evidence; their session-create key lock text is superseded. Duplicate session
creation is protected by the existing unique index for non-null dates. A week
row lock may coordinate assignment reads with schedule writes.

## Decision Summary

| ID | Decision | Status | Frozen proposal / evidence |
| --- | --- | --- | --- |
| SM-01 | Alias authority | `APPROVED` | Owner choice B: a second authenticated client/device may add its own UUID alias to the same persisted session. Existing UUID mappings are never transferred. `duty_session_client_ids` remains the authoritative UUID-to-session mapping; a wrong-session conflict fails closed. |
| SM-02 | Alias points to another session | `ENGINEERING_DECISION` | Fail the transaction with a stable conflict (proposed HTTP 409 `ALIAS_CONFLICT`). Never remap or report success. Current `ON CONFLICT DO NOTHING` without reread can hide the mismatch. |
| SM-03 | Alias mapping cannot be verified | `ENGINEERING_DECISION` | Fail closed on query/DB error, red-class mismatch, missing referenced row, or a UUID mapping to another session. Do not attach primary `client_id` and do not continue materialization as if alias were safe. |
| SM-04 | Automatic alias repair/reassignment | `ENGINEERING_DECISION` | No automatic remap, transfer, or orphan alias repair. Only an audited explicit admin repair workflow may change an established mapping, and that workflow is outside W01-W05. |
| SM-05 | GET continues materializing | `APPROVED` | Owner choice A: keep GET auto-materialization for compatibility. The date-wide helper may create every missing assignment key, not just the requesting class. |
| SM-06 | GET waits for materialization | `APPROVED` | Owner choice A: await materialization before the current read query. No “processing” response. This changes latency and makes failure handling observable, as accepted by owner. |
| SM-07 | GET materialization failure response | `APPROVED` | Owner choice A: fail the GET instead of returning a successful but incomplete view. Successful response bodies remain route-specific and unchanged. Exact HTTP mapping is an engineering detail; proposal is 503 for a materialization/database failure with `{error}` and no raw SQL. |
| SM-08 | Offline `created_at` authority | `APPROVED` | Owner choice C: separate client intent time from server receipt/materialization time. Client time is untrusted metadata and never replaces server time. Existing `session.created_at` should mean server materialization time for compatibility. |
| SM-09 | Separate intent/received/materialized timestamps | `BLOCKED_BY_SOURCE` | Owner approved SM-08=C. Current session schema has one nullable `created_at`; session-create has no receipt record and the create endpoint has no operation ledger row. Durable client intent, server receipt and materialization times need additive storage/API design. `created_at` should mean server materialization time; never substitute client time. |
| SM-10 | Backfill closed/summarized weeks | `APPROVED` | Owner choice C: reopen the affected week, run scoped repair, then reclose through the existing close workflow. Do not let the CLI silently bypass the closed-week state. |
| SM-11 | Audit trail for closed-week repair | `BLOCKED_BY_SOURCE` | Owner approved reopen -> repair -> reclose. Current `week_closings` stores one mutable `closed_at`; reopen sets it NULL and reclose overwrites it. CLI reports only to stdout and has no actor/reason/result trail. Source does not retain the sequence or prove a repair completed. |
| SM-12 | Backfill when closed-week writes are disallowed | `APPROVED` | Owner choice C: missing historical sessions are repaired only through reopen -> scoped repair -> reclose. No implicit reopen or direct closed-week bypass. |
| SM-13 | Session delete versus materialize | `APPROVED` | Owner choice A* is approved in-year: tombstone/archive prevents implicit create-again. At year-end, purge all old-year sessions and tombstones under the approved complete purge policy. Advance the platform generation high-water mark first; backend rejects old-generation requests before alias/session/operation lookup. |
| SM-14 | Class deactivation semantics | `APPROVED` | Owner choice B: reject new/changed assignments to inactive classes; preserve already-published effective-dated assignments and allow their sessions to materialize. Preserve historical sessions. |
| SM-15 | Class deletion and dependent history/files | `APPROVED` | Owner choice A* is approved in-year: deactivate/archive instead of opportunistic physical delete. At year-end, purge old-year class identities and all dependent operational records/files; same class names can be seeded with new IDs after purge. |
| SM-16 | Delete/materialize lock and recovery protocol | `BLOCKED_BY_SOURCE` | Source trace: [`duty/routes.js:598,5607-5628`](../backend/modules/duty/routes.js) does a week-unlocked precheck then one DELETE; [`classes/routes.js:167-197`](../backend/modules/classes/routes.js) locks class then deletes/cascades; GET/scheduler/backfill can insert missing keys. No tombstone, reset epoch or outbox exists. No tracked year-reset workflow is present; [`init.js:155-240,404-411`](../backend/utils/init.js) seeds fixed 2026-2027. Reset ordering/recovery cannot be verified. |
| SM-17 | Duplicate session-key lock | `ENGINEERING_DECISION` | Do not add an advisory lock. `uq_duty_sessions_week_date_red` serializes competing inserts for non-null date. `WHERE NOT EXISTS` is not the arbiter. Enforce a valid, non-null date in service input; schema currently permits null and the unique index would allow multiple null dates. Use a subsequent SELECT after targeted `ON CONFLICT DO NOTHING` under READ COMMITTED. |
| SM-18 | Assignment read versus schedule save | `ENGINEERING_DECISION` | When creating a missing row from an effective assignment, lock the week row `FOR SHARE` before reading the assignment; current save locks it `FOR UPDATE`. Compatible readers remain concurrent. Do not take this lock for pure alias lookup unless close policy requires it. |
| SM-19 | Existing session materialization | `ENGINEERING_DECISION` | Insert-if-absent only. Return the persisted row and never rewrite duty class, status, timestamp, aliases other than explicit alias attachment, or child records as part of materialization. |
| SM-20 | Reopened week detection across adapters | `ENGINEERING_DECISION` | `dutyAutoCreate.js:25-33,87-107` currently treats any `week_closings` row as closed, even when `closed_at=NULL`; `duty/routes.js:333-337` checks synchronized week status and backfill has no closed check. The shared service must treat the owner-approved reopened state as open for explicitly scoped repair while keeping scheduler work date-scoped. Add PostgreSQL contract tests. |
| SM-21 | School-year lifecycle/reset gate | `BLOCKED_BY_SOURCE` | Owner policy for complete active-system DB/file purge, queue disposition, account rollover, versioned seed/scoring and maintenance downtime is closed in SY-02/03/09/10/12/13. Implementation remains blocked: source has no reset, generation fence, year-scoped class ownership, file reconciliation or year bootstrap. Use platform high-water and reject stale requests before lookup; purge old-year operation ledgers/receipts. External encrypted backup/restore is required by SY-15 deployment config. |

### Owner Confirmation

| ID | Confirmed choice | Policy status |
| --- | --- | --- |
| SM-01 | B: another client may add its own alias to the same session; never transfer an existing UUID mapping. | `APPROVED` |
| SM-05 | A: keep GET auto-materialization. | `APPROVED` |
| SM-06 | A: wait for materialization before GET response. | `APPROVED` |
| SM-07 | A: return an error if materialization fails. Exact status/envelope mapping remains engineering work. | `APPROVED` |
| SM-08 | C: distinguish client intent from server receipt/materialization time; client time is not authoritative. | `APPROVED` |
| SM-10 | C: reopen -> repair -> reclose a closed week. | `APPROVED` |
| SM-12 | C: missing historical sessions use the same reopen -> repair -> reclose flow. | `APPROVED` |
| SM-13 | A*: in-year tombstone/archive; complete old-year session/tombstone purge at reset, fenced by the next generation. | `APPROVED` |
| SM-14 | B: block new assignments to inactive classes but preserve published effective-date assignments and history. | `APPROVED` |
| SM-15 | A*: in-year archive/deactivate; purge old-year class identity and all dependent records/files at reset. | `APPROVED` |

## Alias Policy Detail

The authenticated class is authoritative for caller authorization, not for the
meaning of a UUID. `duty_session_client_ids` is the durable UUID-to-session
mapping; `duty_sessions.client_id` is a separate unique legacy primary pointer
and must not override a contradictory mapping table row. A create retry with
the same UUID and same session is idempotent. A UUID already mapped to a
different session is a conflict. A missing mapping may be inserted only after
the target session and red class are verified in the same transaction.

There is no automatic repair. If the map row is missing but the primary
pointer names the UUID, the service must not guess that the pointer is
authoritative; fail closed and require audited repair. If a referenced
session has already disappeared, FK cascade may have removed the alias row;
the service cannot distinguish that from a never-used UUID without retained
tombstone/history.

## GET And Timestamp Policy Detail

If owner keeps GET materialization, the success response body stays route
specific: `/current` returns `{}` or `{session,violations}`; week routes retain
their current week/session list envelopes. The service result and created
count are not added to the public JSON contract. The preferred consistent
behavior is to await the materializer and then execute the current read query.
Failure response status is an owner decision because current implementations
mostly ignore helper failures, and a new `processing` status would be an API
change.

The data model currently cannot express `intent_created_at`,
`server_received_at`, and `materialized_at` separately. If product needs all
three, use a later additive design with explicit ownership, precision,
timezone and retention; do not store an old/future client value in the
authoritative session timestamp. A future timestamp must not move schedule
identity or bypass the future-date check.

## Backfill And Deletion Policy Detail

Closed-week policy is owner-confirmed: explicitly reopen, repair the approved
date/week scope, then reclose through the existing weekly scoring workflow.
The CLI itself has no week-state gate, actor, reason or durable run record;
the workflow must be orchestrated and observed by an operator. The current
`week_closings` row contains one mutable `closed_at`; reopening sets it to
NULL and reclose overwrites it. It does not preserve an event history. The
required audit/recovery treatment remains `BLOCKED_BY_SOURCE` until a concrete
existing audit path or later additive design is identified.

The proposed lock order for a future coordinated lifecycle operation is:

1. Affected schedule week rows ascending, where the operation can enumerate
   them without locks.
2. Class rows ascending by stable class ID/name where lifecycle state is
   checked or changed.
3. Persisted session rows ascending by ID.
4. Alias and attachment/reference rows ascending by stable identity.
5. Ledger/tombstone/outbox rows.

Materialization that needs assignment state uses week `FOR SHARE`; if class
active state is part of approved eligibility, it also locks the referenced
class rows in stable order before insert. Class deactivation is a row update
and can serialize against `FOR SHARE`; the current SQL assignment function
does not filter `is_active`. Class delete must be changed to follow the
compatible cross-domain order and must not physically cascade until the
retention/outbox policy is implementable. The current session delete route
does not follow this order. Its DELETE is one statement after an unlocked week
check; FK actions cascade violation, signature, revision-log, alias, ledger and
evidence rows, RESTRICT when absence-exemption logs reference the session,
and SET NULL support links. Evidence/signature bytes are not part of those
actions. A unique session key does not distinguish an
intentionally deleted key from a never-materialized key; a no-recreation
policy requires a durable tombstone or restriction.

## School-Year Lifecycle Source Trace

The inspected repository does not contain an end-of-year reset workflow.
`backend/package.json` scripts named `reset:*` reset account credentials/PINs;
`seed:accounts` creates or updates accounts for classes that already exist and
`seed:admin` seeds an admin. No checked-in command resets school-year data or
seeds classes. QA scripts create/delete temporary fixtures and are not a
production lifecycle contract.

Relevant source paths include `backend/modules/duty/routes.js` (session
precheck/delete and six GET call sites), `backend/modules/duty/offlineRoutes.js`
(create/claim aliases), `backend/utils/dutyAutoCreate.js` (startup/midnight),
`backend/utils/dutyBackfill.js` (manual date CLI), `backend/modules/classes/
routes.js` (deactivate/delete), `backend/modules/schedule/routes.js`
(school-year/semester/month/week operations), `backend/utils/init.js` (startup
hierarchy), and `backend/sql/schema.postgresql.sql` (FK/unique behavior).

Specific deletion/materialization behavior:

- `backend/modules/duty/routes.js:598` reads the session/week and checks week
  unlock; `:5607-5628` then issues a standalone `DELETE FROM duty_sessions`.
  The precheck and delete are not one transaction with a shared lock.
- `backend/modules/classes/routes.js:167-197` locks the class row `FOR UPDATE`,
  checks assignment-version JSON history, then deletes the class. It does not
  enumerate all referenced sessions/files. `:211-225` toggles `is_active` with
  a standalone UPDATE.
- Session deletion cascades violations, signatures, revision logs, aliases,
  operation ledger (through aliases), evidence metadata and daily bonuses.
  Absence exemption logs can RESTRICT; support session links can SET NULL.
  Class deletion cascades several class-name rows. Filesystem bytes are not FK
  controlled and the delete routes do not clean them.
- W01 GET materializer is in `backend/modules/duty/routes.js:340` with call
  sites at `:2620,:2802,:2882,:5821,:5889,:6074`. W02 is in
  `backend/utils/dutyAutoCreate.js:25-33,36-82,87-136`; W03 is in
  `backend/utils/dutyBackfill.js:24-117`. These insert missing keys and
  have no tombstone/generation check.
- W05 create/claim is `backend/modules/duty/offlineRoutes.js:397-504`.
  Session-create accepts date/client UUID but no school-year/reset generation;
  aliases and operation ledger have no year scope.
- `backend/modules/schedule/routes.js:773+` creates school years and has
  child period operations, but no school-year DELETE/reset route. Existing
  `backend/utils/init.js:155-240,404-411` startup seeding is fixed to
  2026-2027/09-2026, not a reset-aware seed process.

Source facts that affect the owner choices:

- `classes.name` is globally unique and `classes` has no `school_year_id` or
  archive timestamp. `classes.id` is an identity. A same-name class for a
  later year requires removing the old row first; normal inserts get new IDs,
  but sequence-reset behavior is not specified in the repository.
- `system_settings.school_year` is one global setting. Admin routes can add
  school years, semesters and months; no school-year DELETE route exists.
  Week/month/semester deletes have guards and do not form a coordinated year
  reset.
- `week_closings` is FK-cascaded when a week is deleted. Month/semester/year
  summary tables use text period keys and have no hierarchy FK, so deleting
  year/semester/month rows does not define cleanup of all close/score/
  adjustment rows. The month DELETE route explicitly removes month score,
  adjustment and summary rows after checking that no week remains; semester
  DELETE refuses while child months exist. No equivalent year purge route is
  present.
- `initDb()` calls `ensureDefaultTimeHierarchy()`, which upserts school year
  `2026-2027`, semester 1 and month `09/2026`, and contains key-rewrite SQL for
  that month. It seeds a year summary if `year_summaries` is empty. This is
  startup initialization, not an owner-selected reset/seed flow. Deleting
  this default and then restarting can recreate it.
- Session rows have no `school_year_id`; they join through week/month/semester.
  Alias rows store UUID, session ID and red-class name; operation IDs are
  globally unique only while their ledger rows exist. Neither has a
  school-year/reset-generation field. FK cascades remove aliases and ledger
  rows along with a session.
- Class DELETE locks the class row and rejects classes mentioned in
  `schedule_assignment_versions` JSON. Otherwise it deletes the class in a DB
  transaction. FKs cascade assignments, sessions, aliases, ledger, violations,
  signatures, revision logs, evidence metadata and score rows; some references
  can instead RESTRICT (for example support creator class and absence
  exemption logs) or SET NULL (support session link). It updates the Excel
  file after commit. It does not remove duty evidence/signature bytes.
- Session DELETE first checks week unlock outside its DELETE statement, then
  deletes one session. It has no shared week/session lifecycle lock or
  tombstone. `duty_sessions` children cascade, but evidence/signature bytes
  live under `backend/assets/duty-evidences` and
  `backend/assets/duty-signatures`; no class/session reset cleanup is wired
  to those directories.
- GET materialization, startup/midnight scheduler and manual backfill each
  insert missing keys. With no tombstone, any can create a key again if its
  week and assignment still exist. Backfill accepts historical dates and has
  no closed-week check.

**Implication:** the in-year SM-13/SM-15 rule is recorded, but current
schema/routes cannot enforce year-bounded tombstone retirement or reliably
reject stale offline operations after purge. SM-16 remains
`BLOCKED_BY_SOURCE` for the actual reset sequence, interruption recovery, file
reconciliation and reset epoch. Do not infer that all history should be
retained or that all runtime rows may be deleted together. An approved
external backup is distinct from runtime data. SY-15 requires encrypted backup
and verified isolated restore; deployment supplies destination/access/retention.

No source, API, schema or runtime policy changed in this milestone.

## Lifecycle Alignment

The annual reset and bootstrap design is documented in
[`school-year-lifecycle-architecture.md`](school-year-lifecycle-architecture.md),
[`year-end-reset-design.md`](year-end-reset-design.md), and
[`school-year-bootstrap-design.md`](school-year-bootstrap-design.md). These
SY-03/SY-09 approve complete purge of old-year active database records and
managed file bytes, with no queryable in-app archive. SM-13/SM-15 are therefore
`APPROVED` for both in-year behavior and the annual purge boundary. Stale
requests are rejected using the platform generation high-water mark before
operation lookup; old aliases, ledgers and receipts are purged. Backup
destination/access/retention are required deployment configuration under
SY-15; reset blocks until configured backup and isolated restore pass.
