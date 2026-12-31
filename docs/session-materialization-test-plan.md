# Session Materialization Test Plan

## Scope

Specification for W01-W05 plus school-year lifecycle/reset edges. No test code
is added or run in this design milestone. PostgreSQL integration tests are
required because unique-index
waiting, row locks, transaction visibility and SQLSTATE behavior cannot be
proven with mocked queries alone.
Gate mapping is in
[`session-materialization-implementation-gates.md`](session-materialization-implementation-gates.md).

## Harness

- Use isolated PostgreSQL initialized from `backend/sql/schema.postgresql.sql`
  or the project's supported schema setup.
- Use the actual `pg` pool and transaction helper with at least two checked-out
  connections for concurrency cases; where practical, construct independent
  pools so tests do not accidentally rely on one pool's local serialization.
- Inject/fix the application clock for unit tests. Integration tests use
  explicit business dates and assert conversion at the app boundary.
- Seed classes, school-year/semester/month/week rows, base assignments and
  effective-date assignment versions. Verify session identity and indirect
  period hierarchy.
- Use transaction barriers/latches to force interleavings, not sleeps alone.
- Assert PostgreSQL SQLSTATE and constraint name for real conflicts.
- Test service semantics separately from HTTP/CLI/scheduler adapters.

## Test Matrix

| Case | Setup / execution | Required result |
| --- | --- | --- |
| Semantic parity | Same date/week/red class through GET, startup, scheduler, backfill, online create and offline create. | One canonical session with same key, duty class and draft initial status. Only documented alias, timestamp and response metadata vary. |
| Period identity | Create under a week linked to month/semester/year through each path. | Same week link and same derived period at creation snapshot. Do not assert period immutability after a week `month_id` update; current route permits reparenting without changing week dates even when sessions exist. |
| Week reparenting | Seed a session, then update its week `month_id` to a month in another semester/year without changing week dates. | Capture current behavior (session remains and joins to the new hierarchy); implementation must not claim historical period snapshot parity. Owner decides whether to block or version/snapshot this operation. |
| Effective assignment | Base assignment plus versions before/after target date. | Uses latest effective version for that date or base when no version applies. |
| Ambiguous assignment | Two base rows for a red class map to different duty classes. | Classified integrity error, no session; no unordered `LIMIT 1` winner. |
| Inactive class behavior | Assignment references `is_active=0`. | Captures current SQL function behavior; no new filter is introduced without policy approval. |
| Defaults | No session exists. | New row is draft, uses adapter-compatible creation timestamp, and creates no evidence/signature placeholders or server-side alias. |
| Existing session preservation | Seed signed session and children, then alter assignment and materialize key. | Same ID and all fields/children preserved; no assignment rewrite or child deletion. |
| Two concurrent GETs | Two connections materialize same key. | One row; one created and one existing result; no 500 or mutation of winner. |
| Two scheduler replicas | Invoke scheduler adapter concurrently. | One row per assignment; both runs safely complete without singleton ownership. |
| GET vs scheduler | Barrier both transactions before insert. | Unique index arbitrates one row; both resolve canonical row. |
| CLI vs GET | Backfill same date while GET materializes it. | One row; CLI count reflects inserted rows; GET response envelope remains unchanged. |
| Unique conflict fallback | Hold winner insert uncommitted while loser inserts; commit winner. | Loser waits, returns no row from targeted conflict clause, then subsequent SELECT finds winner under READ COMMITTED. |
| Assignment save, service first | Hold `FOR SHARE` in service; start save using `FOR UPDATE`. | Save waits; after service inserts session, existing schedule save sees future session and returns its current 409. |
| Assignment save, save first | Hold schedule `FOR UPDATE`; start service. | Service waits and then inserts using committed effective assignment. |
| Existing row edit race | Hold violation/sign transaction on existing session while ensure runs. | Ensure does not update existing row; no committed edit or child state is lost. |
| Delete race | Delete/archive while materializing same key. | In-year approved rule: archived/tombstoned generation is not recreated. At year end, all old-year session rows and files are purged after fencing and verified cleanup. |
| Session deletion in flight | Pause admin session delete between week precheck and DELETE; concurrently resolve/create the same key using independent pools. | In-year delete must serialize with tombstone and materializer. Reset purge must reject old-generation requests. Assert alias/ledger/evidence rows and bytes are reconciled; current source cannot satisfy this yet. |
| Class deletion in flight | Hold class DELETE's `FOR UPDATE`; concurrently materialize an assignment referencing class. | In-year action is deactivate/archive, not physical delete. Annual purge can proceed only after the reset barrier; test FK and filesystem behavior under that workflow. |
| Class deactivation in flight | Race `PATCH /classes/:id/toggle` with assignment materialization. | New/changed assignments to inactive classes are rejected; already-published effective assignment remains eligible. Existing sessions and scoring history remain. |
| Alias same mapping | Create and retry same client UUID/key. | Same session and one alias mapping; idempotent resolve. |
| Alias different mapping | Pre-map UUID to session A, then create/claim B. | Return explicit conflict and no reassignment; owner approved a second UUID alias on the same session, not transfer of an existing UUID. |
| Alias already points to requested session | Pre-map UUID to session A, then repeat create/claim for A with matching authenticated red class. | Return the same mapping idempotently; do not create another session or remap alias metadata. |
| Alias mapping unverifiable | Force lookup failure, missing target session, or authenticated red-class mismatch. | Fail closed and rollback; do not continue as a new mapping or silently repair. Public error follows approved adapter contract. |
| Competing alias claims | Two connections claim one UUID for different sessions. | One mapping wins; loser rereads and reports owner conflict, not false success. |
| Legacy primary pointer collision | One UUID races across keys against unique `duty_sessions.client_id`. | Classified result; no generic 500 or false alias mapping. Verify whether service still writes this pointer. |
| Offline create vs materializer | Concurrent insert plus offline alias attachment for same schedule key. | One row, valid alias, requested duty class checked against canonical stored assignment; status preserved. |
| Backfill idempotency | Repeat historical/future/Sunday/closed-week input set. | No duplicates. Future/Sunday behavior and currently allowed closed-week behavior are adapter assertions. |
| Backfill closed week | Close a week and invoke the CLI; then admin reopens, invokes scoped repair and recloses. | CLI refuses a still-closed week. After explicit reopen it repairs only the specified dates; normal close recomputes scores and closes again. Failure at any stage leaves a detectable recovery state. |
| Reopened week adapter parity | Set `week_closings.closed_at=NULL` through admin reopen; run GET, scheduler and explicitly scoped backfill. | GET and approved repair observe the reopened state. Current scheduler helper treats any closing row as closed even with NULL; target service must correct this without scanning historical dates. |
| Offline old client intent time | Send an allowed session date with an intent timestamp far in the past. | Client intent is stored separately; server receipt/materialization timestamps remain server-derived and are not backdated. Key/eligibility depend only on date/week/red class. |
| Offline future client intent time | Send allowed session date with future intent timestamp, then separately send a future session date. | Future intent time does not become a server timestamp or change eligibility; future session date is still rejected. Exact metadata validation/retention is a later API/schema detail. |
| Timestamp separation | Submit offline create and capture client intent, server receipt and materialization events; retry after lost response. | Three meanings remain distinct; replay does not overwrite original materialization time. Receipt-per-attempt versus first-accepted-receipt semantics must be specified before implementation. |
| Null/malformed schedule date | Call service adapter with null, empty, malformed and impossible calendar dates. | Reject before insert. This is required because schema date is nullable and unique indexes permit multiple NULL values. |
| Partial failure | Batch has valid, no-week and forced DB failure dates. | Earlier per-key commits remain; errors/counts are reported; rerun converges; later-date continue/stop policy is explicit. |
| Crash before commit | Abort after insert before commit. | No row/alias remains; retry creates once. |
| Rollback then retry | Force DB error after session and (for W05) alias inserts but before commit; retry same request. | Failed transaction leaves neither row nor alias visible; retry converges to one canonical row and mapping. |
| Crash after commit before response | Commit then drop response and retry same key/alias. | Retry resolves persisted row and does not duplicate or change state. |
| Process crash | Terminate process after insert but before commit, restart and retry; separately crash after commit before response. | Open transaction rolls back; retry creates once. Post-commit retry resolves existing row. |
| Timezone boundary | UTC/VN midnight and week start/end instants; host timezone differs from +07. | Business today remains fixed +07:00; scheduler date and timer boundary handling are explicit; week end-of-day rules are pinned. |
| Response compatibility | Created/existing/no week/no assignment/closed/conflict for every adapter. | Exact response envelope/status/error family remains separately asserted per entry point. |
| GET materializer failure | Force transaction/assignment DB failure during GET. | GET waits and returns an error, not a successful partial view. Successful JSON response shapes remain unchanged. Assert proposed 503 mapping separately from owner-approved “must error” policy. |
| GET after reset/purge | Purge old-year session data, then call every current-date GET materializer route and scheduler. | No old-generation key or assignment can be recreated; current source lacks the reset fence and this remains an implementation test. |
| Old offline client after reset | Keep an old alias/queued operation, perform annual reset, then submit create/claim and operation replay after new-year seed. | Backend returns `GENERATION_CLOSED` before alias/session/operation lookup; no old operation is applied to new-year data. Current schema/API cannot enforce this yet. |
| Alias UUID and operation ID after purge | Purge old session, alias and operation rows, then submit old UUIDs with the old generation against a new session using the same class display name. | Generation high-water fence rejects before lookup; old ledger/receipt rows are absent and no mapping or replay reaches the new session. |
| In-year session archive | Archive/tombstone a session with alias, operation receipts and evidence/signature references; run GET, scheduler, backfill and offline retries. | No writer recreates or mutates the archived generation. Alias/ledger remain tied to that generation or return a retired result; bytes are not deleted until committed cleanup intent is reconciled. |
| In-year class deactivation | Deactivate class, attempt a new/changed assignment, then materialize from an already-published effective-date assignment. | New assignment is rejected; published assignment remains effective and materializes. Existing sessions/scores remain unchanged. Reactivation behavior is separately recorded. |
| In-year class archive/purge boundary | Deactivate/archive a class with sessions, aliases, ledger, evidence and score rows. | Ordinary in-year action does not physically delete rows/files. At reset, all old-year records and bytes are purged; no old-year archive remains. |
| Same class name across years | Purge old class and dependents, then seed a class with the same name for a new year. | New class has a different identity; old class/FK/session/score data are absent and cannot join new-year rows. |
| Seed idempotency | Run the approved new-year seed twice and concurrently in isolated DB. | One class/period set per intended identity; no duplicate or mixed old/new rows. Seed is blocked unless reset phase is complete. |
| Reset interrupted | Inject termination after each approved reset phase: quiesce, inventory, DB purge, file reconciliation, year seed, reopen service. | State is detectable and restart/resume is safe; service and seed remain blocked until zero old-year DB rows and file bytes are verified. Execution tests await implementation. |
| Startup default after reset | In an isolated DB, remove the default year hierarchy as the reset would, then run startup initialization. | Must not recreate retired hard-coded `2026-2027` or mix it with new-year setting. Current `initDb()` source is expected to fail this requirement until changed in a later implementation milestone. |
| Concurrent reset and seed | Run reset and seed workers concurrently in isolated DB. | One reset generation wins; seed cannot run until reset completion, and no partial year becomes active. Requires a lifecycle barrier not present today. |
| Evidence DB row vs filesystem | Purge class/session evidence metadata while test bytes remain under duty evidence/signature roots. | Committed outbox removes every old-year byte idempotently; reset stays incomplete until managed storage scan proves zero old-year files. Current delete routes lack this reset cleanup. |
| File initialization | Create and alias session. | Evidence/signature tables and storage are unchanged. |
| Multiple assignment keys | Several assignments, one key conflicts. | Other eligible keys can commit; created count is actual inserted row count; ambiguous duplicate data is reported. |

## Crash Checkpoints

Exercise failure before insert, after insert/before commit, after commit/before
response, and after primary alias pointer update/before alias row insert.
Database atomicity must leave the whole transaction outcome or none. W01-W05
have no filesystem side effect, so file crash checkpoints are out of scope.

## Exit Criteria

- All adapters call the same service while preserving adapter-specific gates
  and response shapes.
- PostgreSQL tests prove one session under every documented duplicate race.
- Resolve-existing does not mutate session or child state.
- Assignment save and materializer observe a serialized effective assignment.
- Alias collision never reports a false successful mapping.
- Timezone, closed-week and historical behavior are explicitly tested.
- No test relies on advisory locks for same-key duplicate insertion.
- Owner-confirmed year-reset/seed tests pass with independent PostgreSQL pools
  and a filesystem fixture before G1/G2 can include lifecycle-safe writes.
