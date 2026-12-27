# School-Year Bootstrap And Seed Design

The phase/source handoff is the
[`school-year lifecycle implementation plan`](school-year-lifecycle-implementation-plan.md).

## Current State

There is no checked-in class/year seed command. `seed:accounts` creates or
updates accounts for classes already present, and `seed:admin` seeds an admin;
`reset:*` scripts reset account credentials/PINs
([`package.json`](../backend/package.json#L9)). Startup `initDb()` runs on
every server launch and upserts the fixed `2026-2027` year, semester 1 and
`09/2026` month ([`init.js`](../backend/utils/init.js#L155),
[`init.js`](../backend/utils/init.js#L208),
[`init.js`](../backend/utils/init.js#L403)). It can recreate this hierarchy
after reset and does not select the latest/active year. It seeds a year summary
only when the whole table is empty ([`init.js`](../backend/utils/init.js#L408)).
Classes are globally name-unique and have no year ID
([`schema.postgresql.sql`](../backend/sql/schema.postgresql.sql#L1)).

## Proposed Bootstrap Contract

Bootstrap accepts an immutable school-year definition, explicit semester and
month calendar, class manifest (stable external import key, normalized display
name, grade, optional account assignment), assignments, scoring/settings
manifest, actor, `seed_batch_id` and target `school_year_id`. The manifest has
a schema version and digest and is approved before execution. It validates the
complete manifest before writing. Server owns IDs, active year and generation.
Clients do not derive year from local time. Bootstrap returns a signed
generation capability bound to the authenticated installation, class, year
and generation. Mutations carry that capability plus the current server
session; the capability is not an authentication replacement.

## Data Boundary

The active-system reset has no old-year operational archive. Old classes,
assignments, Duty/violation/score/attendance/report/cache rows, aliases,
operation ledgers/receipts, year-specific settings and old-year attachment
metadata/bytes must be absent before seed begins. The backend keeps only the
platform generation high-water mark needed to reject old requests.

Platform account/admin identities and credentials, global rules/roles,
platform configuration and passkeys remain available for the next year.
Clear old account-to-class links before deleting classes; how to reassign
accounts to new class IDs remains SY-10. The seed manifest must identify
platform settings versus new-year settings and scoring inputs (SY-12).
External backups are outside active EDP and are not an in-app archive. A
verified encrypted backup is mandatory before purge; deployment supplies its
destination/access/retention values under SY-15 or reset stays blocked.

Preflight requires old reset operation `READY_FOR_SEED` only after full active
database scan proves zero old-year operational rows and managed-file scan
proves zero old-year bytes. No incomplete seed batch for another year, no
active year conflict, valid calendar ordering,
unique normalized class names inside the target year, complete assignment
references, and approved rules/settings. Mandatory SY-15 backup and isolated
restore evidence must pass. No new-year operational
rows are written before reset readiness.

## Idempotent Phases

1. Create/resolve the DRAFT year by stable year key and create a seed batch
   whose unique `(school_year_id, seed_batch_id)` and manifest digest make
   retries explicit. A changed manifest digest under the same batch is a
   conflict.
2. Upsert semesters/months by stable year-scoped natural keys and weeks by
   explicit calendar identity. Never modify an existing published year to
   match a changed manifest; report drift as conflict.
3. Create classes with new immutable IDs and year-scoped unique names. An
   import key ties retries to the same intended class. A name used in the old
   year is reusable after its old class row has been purged; the new ID must
   differ. Old and new year class rows do not coexist as an archive. Never
   reset sequences or reuse old IDs.
4. Create effective-dated assignments from manifest and record source/version.
   Do not create Duty sessions unless the approved product workflow requires
   them; current materialization remains insert-if-absent and lifecycle-fenced.
5. Install the confirmed, immutable scoring/rules snapshot version and
   year-specific settings. Do not silently inherit prior-year scoring rules.
   Global rules/roles remain platform-level source configuration, but the
   year uses the manifest-approved snapshot.
6. Apply account mapping as a distinct batch from an approved new-year roster.
   Do not match by old class name. Attach teacher/GVCN identities by the
   approved assignment list and student accounts by new-year roster. Unused
   accounts are disabled under platform account lifecycle; unresolved or
   duplicate mapping blocks activation. Passwords/PINs are not reset.
7. Validate counts, FK closure, no duplicate names/keys, complete required
   assignment coverage, no old-generation links, correct active pointer,
   exact scoring snapshot version, permissions and absence of incomplete rows.
8. Atomically mark seed and mapping batches complete and transition
   `INITIALIZING -> ACTIVE`.
   The year is not writable before this commit.

Each phase reports `created`, `already_present`, `skipped`, `conflict`, and
`failed` counts plus stable row references. Retries use the same batch ID and
natural keys, preserve completed IDs and do not duplicate data. A different
manifest against a completed batch is a conflict requiring a new reviewed
batch or correction workflow.

## Schema/API Proposal

- Add `classes.school_year_id` and stable external/import key; replace global
  `UNIQUE(name)` with year-scoped unique `(school_year_id, normalized_name)`.
  Keep ID primary keys globally unique. Migrate name-based FK references to
  class IDs before allowing duplicate names across years.
- Add lifecycle state/version and monotonic generation at a durable lifecycle
  control boundary. Add lifecycle operation and seed batch tables with unique
  idempotency keys and phase records.
- Add explicit year IDs where ownership cannot safely be derived: duty session
  snapshot, class, year summaries/adjustments/scores, timetable version,
  settings/scoring snapshot, and support/audit records only where approved.
  Weeks already derive year via month/semester. Child violation/signature rows
  can infer through session if FK is retained.
- Preserve only a platform-level monotonic generation high-water mark and
  active-generation control across purge. Purge all old-year operation IDs,
  aliases, ledger rows, payload hashes and receipts. Backend rejects a closed
  generation before querying any operation identity, so deleted receipts are
  not needed to fence stale clients.
- Proposed additive APIs: lifecycle status/preflight, close/freeze, reset
  start/status/resume, bootstrap validate/start/status, and versioned active
  year bootstrap. Existing routes stay compatible during a versioned cohort
  rollout, but writes from nonparticipating legacy clients must be rejected
  before the old year is purged. Exact routes/statuses remain a design gate.

## Startup Behavior

`initDb()` must become schema/compatibility initialization only and must not
create a specific year or month. Initial school setup uses an explicit seed
batch. Startup reads durable lifecycle state: `ACTIVE` serves that year;
`CLOSING`, `RESETTING`, `READY_FOR_SEED`, or `INITIALIZING` starts only
readiness/status handling and keeps writers/scheduler/materializers gated.
It must never silently choose a year based on a fixed default or most recent
calendar. Scheduler resumes only after ACTIVE and with current generation.

## Compatibility And Rollout

Node clients that omit year/generation cannot safely write after activation
enforcement. Stage additive response/bootstrap fields, instrument client
cohorts, upgrade Node web, Rust API/sync/core/WASM/GPUI and future mobile
clients, then require generation on writes. Before old-year freeze, unknown or
unsupported clients must sync, export and explicitly dispose queues under
owner policy. No client may retag a queued operation to the new year. Database
compatibility views/dual reads may bridge the transition, but dual writes are
not authoritative. Rollback after generation-enforced writes must preserve the
platform generation high-water mark so old clients remain fenced. Old-year
operation ledgers and receipts are still purged; rollback must never restore
them as queryable active history or accept their generation again.
