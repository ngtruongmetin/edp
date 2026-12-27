# School-Year Lifecycle Architecture

## Purpose And Status

This is a design-only proposal for annual EDP operations. The owner has
approved complete purge of old-year operational data and school-year files
from the active EDP system, with no queryable historical school-year archive.
Backup location and retention are required deployment configuration under
SY-15; no value is hard-coded. This does not authorize a schema, API, runtime,
reset, seed, or database change; implementation mechanics are tracked in
[`school-year-lifecycle-decision-register.md`](school-year-lifecycle-decision-register.md).

Related designs: [year-end reset](year-end-reset-design.md),
[bootstrap and seed](school-year-bootstrap-design.md), and
[reset test plan](school-year-reset-test-plan.md). The phase-by-phase
[implementation plan](school-year-lifecycle-implementation-plan.md) is the
source-change handoff. The current consistency
protocol remains governed by the [backend foundation](backend-consistency-foundation.md)
and [session materialization gates](session-materialization-implementation-gates.md).

## Current Source Facts

- `school_years -> semesters -> months -> schedule_weeks` is the only direct
  school-year hierarchy. `semesters.school_year_id` is present, months point
  to semester, and weeks point to month. See
  [`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L44),
  [`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L53),
  [`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L64), and
  [`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L76).
- Startup calls `initDb()` on each server start before scheduler and listener
  startup ([`server.js`](../backend/server.js#L98)). `initDb()` calls
  `ensureDefaultTimeHierarchy()` ([`init.js`](../backend/utils/init.js#L403));
  that function upserts the fixed `2026-2027`, semester 1, `09/2026` hierarchy
  ([`init.js`](../backend/utils/init.js#L208)). This runs at every process
  startup. After deleting these default records, startup can recreate them.
  It does not inspect whether another year is active. `system_settings.school_year`
  is a single mutable global value and schedule routes resolve the active year
  from it, with a `2026-2027` fallback ([`schedule/routes.js`](../backend/modules/schedule/routes.js#L93)).
- There is no persisted school-year lifecycle status or database-enforced
  single-active-year invariant in the checked-in schema. School-year routes
  create hierarchy records; there is no year reset/delete endpoint
  ([`schedule/routes.js`](../backend/modules/schedule/routes.js#L772)).
- `classes.name` is globally unique and classes have no year FK
  ([`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L1)).
  Assignments and Duty sessions refer to class names. Session year is
  derivable from its week hierarchy, but class ownership is not.
- Session aliases and operation ledger cascade from a deleted session through
  the alias row ([`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L212)).
  They have no year or generation field. Session uniqueness is week/date/red
  class; it is not an annual generation fence
  ([`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L650)).
- Startup also repairs/seeds settings and creates a year summary only if the
  entire `year_summaries` table is empty ([`init.js`](../backend/utils/init.js#L408)).
  This is not a new-year seed contract.
- `seed:accounts` seeds accounts for existing classes; `seed:admin` creates an
  admin. `reset:*` scripts reset accounts/PINs. There is no checked-in class or
  school-year bootstrap command ([`package.json`](../backend/package.json#L9)).
- The scheduler runs startup repair and daily work before/listener independent
  of any school-year freeze state ([`server.js`](../backend/server.js#L100),
  [`dutyAutoCreate.js`](../backend/utils/dutyAutoCreate.js#L110)).

## Lifecycle Model

The proposed states describe the selected school year and its operational
gate. A future `school_year_lifecycle` singleton/control row (or equivalent
transactional record) should be the authoritative coordination point; a
mutable setting alone is not enough to fence writers.

| State | Operational meaning | Entry condition / allowed work |
| --- | --- | --- |
| `DRAFT` | New year definition is being prepared. | Hierarchy and seed manifest may be prepared; it is not selected for live writes. |
| `ACTIVE` | Exactly one year accepts normal operations. | Seed validation passed and activation committed. |
| `CLOSING` | Maintenance cutoff is committed and all old-year mutation intake is closed. | Preflight passed; connected clients had the pre-cutoff sync/discard window; lifecycle control commits cutoff and drains admitted in-flight writes. |
| `RESETTING` | Old-year writers are fenced; verified backup and purge phases are running. | Server-visible work is drained, device-only queues are covered by generation fencing, and mandatory external backup/restore check passed. |
| `READY_FOR_SEED` | Required old-year DB reset and file reconciliation reached their declared completion boundary. | All mandatory reset phases verified; no old-year request can mutate new-year state. |
| `INITIALIZING` | New-year seed batch is running under one idempotent batch ID. | New hierarchy and class manifest are scoped to a DRAFT year. |
| `ACTIVE` | New year accepts operations. | Post-seed invariants pass, all required rows/files/settings exist, activation is atomic. |

At most one year may be `ACTIVE`. During `CLOSING`, the old year remains the
only active writer scope while the cutoff policy is applied; during reset and
initialization, no year should accept normal operational writes. Existing
non-lifecycle UI access is not an authority to write. Backend middleware and
domain services must check lifecycle state and target year in the transaction.

Before maintenance cutoff, an announced sync/discard window lets reachable
clients stop creating new local work and drain existing generation-valid
queue operations; permanently failed items require explicit discard. At the
cutoff, `CLOSING` is maintenance and rejects every mutation, including queue
drain. In-flight
transactions admitted before cutoff commit or roll back before the barrier is
acknowledged. Reset waits for leases/workers to drain or expire. New-year data
is not exposed as active until seed, account, score and permission
postconditions pass.

Transitions are compare-and-set operations on lifecycle version plus a
single-owner operation row. While incomplete, a transition records actor,
operation ID, source/destination state, timestamps, phase and result so it can
resume. After new-year activation, purge old-year reset IDs, phase details,
counts and reports; retain only current lifecycle state and the monotonic
generation high-water control. Duplicate in-progress requests resolve to the
current operation; competing reset/seed requests fail with conflict. The
proposed state names do not imply that all must be stored on `school_years`.

Failure does not create an alternate ACTIVE transition. A failed phase records
`BLOCKED` or `RETRYABLE_FAILURE` on the reset/seed operation while lifecycle
remains in maintenance (`CLOSING`, `RESETTING` or `INITIALIZING`). Resume uses
the same operation ID and phase cursor. Cancellation is allowed only before
the generation cutoff and before purge. Once purge begins, recovery is retry
or verified external restore into an isolated recovery environment; it is not
a cross-phase rollback.

## Generation And Offline Contract

Add a monotonically increasing server-controlled generation/epoch that is
never reset or reused when operational data is purged. Bootstrap returns
`school_year_id`, `generation`, and a server-signed capability bound to
installation/class/year/generation. The capability supplements but never
replaces the existing authenticated server session. Every operation envelope
from Node, Rust `edp-core`, `edp-application`,
`edp-sync`, `edp-api`, WASM, GPUI, and future mobile clients carries:

```text
operation_id, session_client_id, school_year_id, generation,
generation_capability,
client_intent_created_at (optional/untrusted), payload, payload_hash/version
```

The backend resolves persisted ownership and verifies year/generation,
authenticated class, alias owner, payload hash, lifecycle state, lease/fence,
and same-generation idempotency receipt before any mutation. Local clock never selects the
year. The server returns a stable rejection for a closed generation and an
explicit rebootstrap-required response; clients quarantine the queue for
export/support and must not rewrite its year or IDs.

The backend checks capability signature and a durable platform-level minimum
accepted generation before
looking up operation IDs, aliases, sessions or payload receipts. A request
from any closed generation returns `GENERATION_CLOSED`, whether it previously
committed or not; it is never replayed into the new year. New-year operations
use the new generation and fresh IDs. Old aliases, operation ledgers, payload
hashes and receipts are purged with old-year operational data. The only
generation state retained across reset is a minimal monotonic high-water mark
and active-generation control needed to reject stale clients; it is not an
in-app historical archive. Idempotency keys are generation-scoped so a
same-UUID request in a new generation cannot reinterpret an old request.

## Architecture Decisions And Boundaries

- Make year identity explicit on classes and first-order records that cannot
  safely infer it. Proposed direct `school_year_id`: classes, assignment
  versions/assignments or their owning weeks (weeks already infer it through
  month/semester), duty sessions (defense-in-depth snapshot), absence evidence
  where scoped by week, seed batch, and lifecycle operation. Do not duplicate
  it on every child row if a non-null FK chain provides an enforceable scope.
- Add year-scoped class identity and unique `(school_year_id, normalized_name)`;
  keep immutable class IDs unique across years. Login/API paths must resolve
  class ID rather than globally unique name. Existing name-based FKs need a
  compatibility migration strategy before dropping the global uniqueness.
- Purge all year-owned classes, assignments, sessions, violations, scoring,
  attendance/absence, reports, caches, aliases, operation ledgers, and all
  other old-year operational rows. No old-year operational row remains
  queryable in active EDP after reset. Rows with uncertain ownership block
  reset until mapped; they are not silently retained as an archive.
- Platform-level account identities/credentials, admins, global rules, role
  definitions, system-wide configuration, passkeys, authentication capability
  and the generation high-water mark survive only as needed to operate the
  next year. Year-specific account-to-class links, settings and scoring
  snapshots are reset/reinitialized. Preserve account rows by clearing their
  old `class_id` before class purge (current FK uses `ON DELETE CASCADE`); do
  not let class deletion erase credentials. Reassignment to new class IDs is
  still SY-10. Platform configuration versus year-specific values must be
  explicitly classified in the seed manifest (SY-12).
- Support tickets/messages/attachments and audit/report data that belong to
  the old year are operational data and must be purged, including bytes. Only
  platform-level identity/configuration is outside that purge. Do not retain
  or de-identify old operational records for in-app historical lookup.
- External backups are not active EDP data and are not an in-app archive.
  Deployment must supply location, access and retention under SY-15; reset
  blocks when backup/restore configuration is absent or fails verification.
- Preserve identity sequences; do not reset them. New year gets new IDs.
- No TRUNCATE and no delete-by-class-name/date. Reset selects a persisted year
  ID and traverses FK/explicit year links only. Legacy rows lacking a
  determinable year are `BLOCKED_BY_SOURCE` until audited mapping is complete.
- The active-system purge scope is owner-approved. Backup location/access/
  retention are configured outside the app under SY-15; no old operational
  records may remain queryable in active EDP after successful reset.

## Readiness

The design is adequate to start implementation planning, but not production
implementation. G1 remains BLOCKED: generation high-water enforcement, reset
run record, startup default removal, source ownership mapping, file
outbox/reconciliation, client contract rollout and PostgreSQL lifecycle tests
are not implemented. Purge scope and operational policy are closed. See
[`session-materialization-implementation-gates.md`](session-materialization-implementation-gates.md).
