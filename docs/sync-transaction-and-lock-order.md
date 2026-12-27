# Sync Transaction And Lock Order

## Purpose And Current State

This is the proposed PostgreSQL contract for a later backend implementation.
It does not describe current behavior. Current offline mutation routes use
explicit transactions around DB writes and operation-ledger inserts. Several
online Duty routes use the `db` callback facade and perform the domain write,
signature reconciliation, revision log and response as separate operations.
Evidence/signature file writes/deletes are outside SQL transactions. Those
routes cannot be lease-enforced safely until moved to the common protocol.

The checked-in write-path trace is in
[`backend-write-path-inventory.md`](backend-write-path-inventory.md); the
writer-by-writer coverage is in
[`backend-protocol-coverage-matrix.md`](backend-protocol-coverage-matrix.md).
It shows why the transaction below is a target contract rather than a property
of current routes.

## Existing Bypass Paths

The protocol boundary must include these non-obvious callers, not only
`POST /api/duty/offline/...`:

| Path | Existing writes that bypass the future lease boundary |
| --- | --- |
| Six Duty GET handlers | `ensureDailySessionsForDate` inserts missing sessions inside a transaction but has no row lock/lease/revision. A GET therefore creates sessions. |
| `POST /api/duty/create` | Frontend uses it when offline mode is disabled. It checks for a session then inserts via separate callbacks, with only the unique schedule key as collision protection. |
| Server startup/midnight scheduler and backfill CLI | `dutyAutoCreate` runs a repair at startup, at local midnight, daily, and week-state sync each minute. `dutyBackfill` is a manually invoked duplicate implementation. Scheduler ownership is process-local; no cluster lock was found. |
| Support and absence-support routes | `POST /api/absence-evidences/admin/:id/support-message`, `POST /api/support/`, `POST /api/support/:id/messages`, and `DELETE /api/support/:id` write ticket/message/attachment rows that may reference Duty or absence evidence. Inspected handlers do not change Duty scoring/session rows, so they do not need a Duty lease; their file effects still need a separate durable cleanup contract. |
| Class lifecycle routes | `DELETE /api/classes/:id` locks/deletes a class after checking schedule-version JSON; schema FKs can cascade into Duty sessions, violations, aliases/ledger, evidence/signatures and score rows. It does not use the session lease order or clean Duty files. `PATCH /api/classes/:id/toggle` changes active class membership used in scoring/assignment validation without a policy revision. |
| Router middleware and week helpers | Duty and schedule routers invoke `syncAllWeekStatuses` before requests; `syncWeekStatus` can update a week from route helpers. This adds writes before the endpoint handler. |
| Signed-state and revision helpers | `ensureSignedSnapshot`, `syncSignedStatusAfterChange`, and `recordRevision` issue separate SQL statements after primary online mutations. They do not share one transaction today. |
| Score, bonus and absence helpers | `writeWeeklyScores`, `writePeriodScores`, `reconcileWeeklyBonus`, `clearGradebookData`, `recalculateWeekScores`, and `applyExemptionToClosedPeriodCaches` mutate caches through different caller transaction contexts. |
| Rules, schedule, settings and import utilities | Rules CRUD/import and `import_rules.js`, schedule assignment/period routes, timetable and gradebook imports, and `PUT /api/system-settings` change validation/scoring inputs without session lease headers. |
| Startup/maintenance/test SQL | `initDb()` repairs rule/audit data before listening; QA scripts write fixture rows directly. QA fixtures are not production paths, but production credentials and operator scripts remain DB-level bypasses. |

The transaction implementation must either migrate or explicitly gate each
writer in this list. A middleware-level session lease check cannot fence a
later helper statement that runs on another pooled connection after the route
has returned from its primary transaction.

## Global Lock Order

Every mutation transaction, not only Duty, first takes this lifecycle-control
prefix:

1. Authenticate and validate the required `school_year_id` and `generation`
   envelope plus server-signed generation capability without resolving a
   client alias, session ID or operation ID. Capability is not authentication;
   the existing server session remains required.
2. Lock the singleton lifecycle control row `FOR SHARE`, verify lifecycle is
   ACTIVE and request generation equals the high-water/active generation. A
   mismatch returns `GENERATION_CLOSED` before any identity/ledger lookup; a
   missing generation after enforcement returns `GENERATION_REQUIRED`.
   Maintain this shared lock through domain commit.

Only authorized lifecycle-control endpoints bypass the ACTIVE check to obtain
the singleton `FOR UPDATE` lock and advance/resume the lifecycle operation.
Maintenance/reset transition obtains the same row `FOR UPDATE`; PostgreSQL
waits for all admitted mutations to commit/roll back before the cutoff is
acknowledged, then new mutations observe maintenance and fail. All existing
numbered Duty steps below occur after this prefix. Non-Duty writers keep the
prefix and then use their domain-specific lock order.

For any transaction that changes a Duty session, after the lifecycle prefix
use this order:

1. **Identify resources after generation validation.** Validate UUID/type and
   canonicalize the request. Resolve alias/session/week/class with a
   non-locking read; do not disclose cross-class alias ownership.
2. **Lock schedule week rows in ascending ID.** Use `FOR SHARE` for an
   effective-assignment read or other read-only week gate; schedule/close
   mutation uses `FOR UPDATE`. `FOR SHARE` coordinates materialization with
   schedule save's week `FOR UPDATE` without serializing compatible readers.
3. **Resolve session create by the existing unique index.** For non-null
   `(week_id,date,red_class)`, use targeted `ON CONFLICT DO NOTHING` followed
   by SELECT of the winner. Do not take a schedule-key advisory lock. Validate
   date before SQL because NULL is permitted by current schema and is not
   deduplicated by the unique index. Resolve/verify alias only after canonical
   session identity is known.
4. **Lock active lease rows in ascending `session_id` (`FOR UPDATE`).** For a
   normal coordinated operation require current owner, token digest, exact
   fence and `expires_at > clock_timestamp()`. Read database time once after
   the lease row lock. For a privileged admin mutation, take the same lock to
   serialize with lease-protected requests, but do not require the client's
   token. For session deletion, lock and invalidate lease here.
5. **Lock persisted Duty session rows in ascending `session_id` (`FOR UPDATE`)
   and revalidate alias ownership/red class.** The first alias lookup only
   located locks; this locked read is the authoritative ownership check.
6. **Serialize same-generation operation requests.** Acquire a transaction
   advisory lock derived from `(generation, operation_id)`, then read
   `duty_offline_operations`. This prevents two simultaneous requests with
   one ID from both observing no row and applying a mutation. For
   multi-session operations acquire all session locks sorted first, then the
   operation lock. Never acquire another session lock after the operation
   lock.
7. **Compare same-generation operation identity and canonical hash.** Existing same scope and
   same non-null hash returns stored `response_json` after current lease and
   authorization validation; do not increment revision. For a replay, current
   lease and authorization are mandatory but old `expected_revision` is not
   compared because the original operation advanced it. Existing hash mismatch
   or scope/type mismatch returns 409 `OPERATION_ID_REUSED`. Legacy NULL-hash
   rows follow an explicitly approved compatibility rule and are not claimed
   to be payload-verified.
8. **Validate expected revision for a new operation.** A mismatch returns 409
   before domain writes. `expected_revision` is mandatory for an enforced
   queue client. A privileged online write reads the current revision and
   still increments it. A matching completed replay returned at step 7.
9. **Run business validation under the locks.** Recheck week state, rule
   active/category/limited-edit policy, target violation/evidence ownership,
   signature/PIN/admin policy, and any evidence limits. Lock rule rows
   `FOR SHARE` in ascending rule ID when a stable score snapshot is needed.
   Validation that reads mutable state must not happen only before step 2.
10. **Apply the domain mutation and related signature/status/edit-log work.**
    Keep all SQL writes for the route on the same transaction client. A
    mutation that changes a session aggregate, violation, evidence, signature
    or approved absence exemption increments each affected session revision
    exactly once. `daily_bonus` writes increment the corresponding session
    revision and a week scoring revision. Rule and assignment changes use
    separate `rules_revision`/`week_assignment_revision` because they can
    affect later validation/scoring without being stored on a session row.
11. **Insert generation-scoped response ledger and request hash, then commit.** Store the
    response that will be returned, including the resulting revision. Ledger
    insert and domain write must commit or roll back together. Enforce the
    `(generation, operation_id)` unique key; the operation advisory lock makes
    same-generation conflict behavior deterministic. Old-generation requests
    were already rejected before this ledger can be read.
12. **Perform external file finalization after commit through durable state.**
    Respond with committed receipt/lifecycle state. Do not hold DB locks while
    calling filesystem operations or other services.

For routes without an operation ID (admin/maintenance), skip steps 7-8 and the
ledger insertion but keep the same lifecycle control -> week -> lease row ->
session row -> mutable references order. For multi-session absence exemption or batch daily-bonus
changes, lock week rows ascending, lease rows ascending, then session rows
ascending. Never lock a week or another session after holding an operation-ID
advisory lock.

## Why This Order Is Required

After lifecycle admission, the week row is the first domain lock because
session creation and week close/schedule changes
must not race a write's week-state decision. In particular, current
`ensureWeekOpen` can change status to `limited_edit`; taking it after the
session/lease locks would allow a create transaction holding week state to
wait on the lease while an operation holding that lease waits on the week.
Taking the week first removes that cycle. The tradeoff is that operations on
different sessions in one week serialize. A future narrower design can use a
separate week-state guard row/advisory lock only after every writer follows
the same ordering.

Lease before session makes ownership transfer and protected mutation one
serialized critical section. A takeover, renew/release, admin mutation, and
operation submission cannot disagree about current fence. Session row lock
then makes revision compare/increment and aggregate writes atomic. Revalidate
the alias after locks so a lookup that raced deletion/alias changes cannot
authorize a different persisted session.

Operation-ID serialization occurs after session locks because every operation
is bound to a session. The same ID sent concurrently to one session waits and
then sees the committed response/hash. If a malicious client reuses one ID
for two sessions, the first transaction commits and the second sees a scope
mismatch; neither transaction needs to wait on the other's session, so there
is no cross-session lock cycle. Sorting session IDs before locking is required
for multi-session operations.

Ledger lookup follows lease and authorization checks, but precedes revision
comparison for a new write. A stale worker must not use an old lease to replay
a response; it first proves current lease ownership. A new owner can reconcile
by resubmitting the same ID with its lease, and the old expected revision is
ignored only for a same-scope/same-hash completed row. For a new ID, revision
comparison follows the session lock so only one accepted mutation can observe
a revision and commit the next one. Same-ID replay does not increment revision
because no new domain effect occurs.

## Concurrent Request Outcomes

| Concurrent work | Serialization and outcome |
| --- | --- |
| Same lease acquire for one session | Week/session-key lock for first creation or lease row `FOR UPDATE` for existing session. One owner epoch wins. Same installation may receive the current epoch idempotently; different active installation receives `LEASE_HELD`. |
| Renew versus operation | Both lock lease row. If renew locks first while live, it extends expiry and operation validates afterward. If operation locks first while valid, it owns its transaction through commit; renew then observes current epoch. A late renew cannot revive an expired/taken-over epoch. |
| Two operations with same ID | Both serialize by week/session, then operation-ID advisory lock. Second compares type/scope/hash and returns the committed response or 409; it does not rerun mutation. |
| Different IDs, same business content | Separate operation locks and separate commands. Revision/lease serializes writes but does not collapse intent. Entity-specific UUID constraints remain the only entity dedupe. |
| Two different updates at same revision | First obtains session lock, validates and increments revision. Second then sees mismatch and returns 409 `REVISION_CONFLICT`; no last-write-wins under enforced protocol. |
| Session delete versus active operation | Both lock week, lease row, then session. Delete marks lease invalid/tombstoned and deletes session in one transaction; later write cannot resolve/revalidate the session. Fence history must survive row deletion or be stored in a separate durable generation table. |
| Absence approval versus duty update | Both lock relevant week(s), then all affected lease/session rows sorted. One commits first; the other revalidates quantity/exemption/revision and either applies against current state or returns revision conflict. |
| Schedule save versus create | Both lock week first. Schedule save updates assignment version; create sees the committed version and validates assignment before inserting/resolving session. Existing-session create race also serializes by schedule key and unique session constraint. |
| Daily bonus update versus sign | Both lock week then session. Bonus update increments session revision; sign validates expected revision and sees either the old or new bonus consistently, never an unversioned mixture. |

## Deadlock And Contention Risks

- A route that locks a session/lease before week violates the global order and
  can deadlock with create or week-state mutation. Current helpers must be
  refactored so they do not silently acquire a week lock after session lock.
- A multi-session operation that locks IDs in input/query order can deadlock
  with another operation taking the reverse order. Sort numeric IDs before all
  `FOR UPDATE` queries.
- Current absence review locks the evidence row before discovering/locking
  affected Duty sessions. The target must first discover candidate IDs without
  lock, lock sessions sorted, then lock/re-read evidence and candidates. If
  re-read changes the set, roll back and retry from discovery.
- Locking the entire week row `FOR UPDATE` serializes otherwise independent
  session writes. This is the conservative correctness proposal, not a proven
  production throughput choice. Benchmark concurrent classes/sessions before
  approval; a dedicated week gate can replace it only with a reviewed lock
  graph.
- Global operation-ID locks must use a deterministic 64-bit hash of UUID and
  tolerate collisions by unnecessary serialization. PostgreSQL advisory locks
  are transaction-scoped; do not use session-scoped locks with pooled clients.
- A transaction waiting for a lease row can pass its expiry before acquiring
  the row. Check `clock_timestamp()` after acquiring it; reject if expired.
  DB lock timeout/deadlock errors must roll back and be classified retryable.
- File I/O inside a transaction extends row-lock duration and cannot roll back
  on SQL failure. Upload bytes must be staged before DB work, then attached to
  an outbox/finalization row in the transaction. Physical deletion follows a
  committed tombstone/outbox and is idempotent.
- `duty_sessions` deletion cascades aliases, ledger rows and signatures in
  current schema. A lease counter stored only on a session row would disappear
  and permit fence reuse. Store lease generation separately or retain a
  tombstone until no stale client can submit.
- Existing primary/foreign-key constraints remain the final integrity guard,
  but do not replace revision or fencing checks.

## Evidence And File Transaction Boundary

Upload protocol:

1. Authenticate and validate file type/size; stream bytes to a unique staging
   path while computing digest. Do not publish the final evidence path.
2. Begin SQL transaction; follow lifecycle control -> week -> lease -> session
   -> operation lock;
   check revision/hash/limits; insert evidence row with stable client
   attachment UUID and `finalization_pending`; insert operation receipt and
   outbox event; increment revision; commit.
3. Promote staged file to final path using atomic rename on the same filesystem.
   Mark outbox complete in a second short transaction. A janitor can retry
   promotion after process crash.
4. Response includes remote ID, current revision and `lifecycle` state. If
   finalization has not completed, client retains local bytes and polls status;
   it does not create a new operation ID.

Deletion protocol:

1. In the normal ordered transaction, write a deletion tombstone/outbox event,
   hide/remove the evidence from the Duty set, store operation receipt and
   increment revision; commit.
2. Worker removes disk bytes idempotently, marks cleanup complete. Retry of
   delete returns the same ledger response; it does not recreate the file.

This requires an additive attachment identity/lifecycle table or columns and
durable outbox. Current schema does not have them. Do not claim file/DB
atomicity based on an HTTP transaction.

## Required Backend Preconditions

Before enforcing this order, implementation must:

- Route all online co_do, offline, admin and scoring-affecting mutations
  through one PostgreSQL transaction boundary with the lock order above.
- Make session, lease generation, revision, ledger hash/response and attachment
  identity durable in additive migrations.
- Define session creation/schedule lock key and every route's affected session
  set, including absence exemption writes, daily bonus batch writes and
  rule/schedule version changes.
- Remove or adapt callback helpers that issue independent DB writes after the
  primary mutation; include signed status and revision logs atomically.
- Establish DB transaction/statement/lock timeout values below lease TTL and
  test expiry while waiting and while a transaction is already in progress.
- Prove old unleased writers are excluded from any enforced cohort.
- Define class deletion behavior before rollout: block deletion while any Duty
  session/evidence/file or protocol ledger exists, or explicitly lock and
  reconcile all affected sessions before FK cascade. Class active-state changes
  must advance the relevant assignment/scoring policy version.
- Preserve the GET-triggered daily materializer and startup/manual backfill
  semantics while making them serialize on the schedule key; establish one
  scheduler owner across backend replicas.
- Include scoring/policy input versions (`rules`, assignment, daily/weekly
  bonus, timetable, base-score settings) and period-cache close/reopen routes;
  a session revision cannot represent every mutable global input.
- Disable or protocol-wrap `import_rules.js`, direct fixture SQL and other
  maintenance writes during an enforced cohort.

Until then, the proposal is not safe to implement piecemeal on only
`offlineRoutes.js`: direct `/api/duty` and administrative routes can otherwise
bypass it.

## Verification Matrix

These are acceptance tests for a future backend implementation. No test code
was added or run in this specification milestone.

| Case | Setup and concurrent action | Required assertion |
| --- | --- | --- |
| Same operation ID, same payload | Submit a mutation; submit the exact canonical payload again under a valid lease and current revision. | One domain effect, same stored response/receipt, no second revision increment. |
| Same-generation operation ID, different payload | Reuse committed operation ID in the same generation but change a normalized field, entity UUID, route type or file digest. | 409 `OPERATION_ID_REUSED`; no domain mutation/revision increment; original same-generation ledger response unchanged. |
| Old-generation operation, previously committed or not | Advance platform high-water mark, purge old operation ledger, then submit old request with old generation. | 409 `GENERATION_CLOSED` before alias/session/operation lookup; no new-year mutation and no old receipt is retained. |
| Maintenance cutoff versus active writer | Hold a mutation's lifecycle row `FOR SHARE`; transition lifecycle row `FOR UPDATE`. | Cutoff waits for admitted transaction commit/rollback; subsequent mutation sees maintenance and is rejected. |
| Different IDs, same business intent | Submit identical violation values with different operation/entity UUIDs. | Both are accepted as separate intents unless an explicit existing entity UUID is shared; no content uniqueness conflict. |
| Stale fencing number | Acquire fence N, expire/take over to N+1, submit with N. | 409 `LEASE_LOST`; no ledger insert or mutation. Current fence/token is not leaked. |
| Expired lease | Pause a request before lease row check until DB time is after expiry. | Request rejected. If request held validated lease row before expiry, takeover waits until its transaction commits/rolls back, then gets a higher fence. |
| Concurrent lease acquisition | Two installations concurrently acquire same resolved session. | Exactly one active owner/fence; the other gets 409 `LEASE_HELD`; no duplicate active row. Repeat with aliases that resolve to same session. |
| Concurrent revision update | Two different IDs use the same expected revision against one session. | One commits and increments revision once; the other receives `REVISION_CONFLICT` with current revision; no last-write-wins. |
| Commit succeeds, response lost | Drop response after DB commit, restart client, reconcile/replay same ID. | Stored response returned exactly once; receipt applied locally; next queue operation is not sent before reconcile. |
| Create-session race | Different client IDs concurrently create same week/date/red-class while schedule save races. | One persisted session due existing unique constraint; aliases resolve consistently; only one lease owner; returned assignment is server-validated. |
| Permanent failed head | Head returns terminal 4xx; successor is due. Exercise retry, explicit cancel/resolution, and supersede paths. | Successor stays blocked by default. Retry keeps ID/payload/sequence. No cancel/skip until proof/no-effect or explicit audited compensation. |
| Evidence upload/delete race | Delete while upload is in flight; crash after file staging, DB commit, rename, tombstone commit and physical delete. | One stable attachment identity; retries return receipt; no dangling visible row or lost delete; janitor converges staged/final files to DB lifecycle. |
| Old client submits without lease | Legacy request in legacy cohort; same request after session cohort is lease-required. | Legacy route behavior remains in legacy cohort. Enforced request gets `LEASE_REQUIRED` before mutation; no bypass through online/admin alias routes. |
| Hidden creation through GET | Concurrent current/week GET routes invoke daily session materializer while new client creates/claims the same schedule key. | Unique session remains; GET does not create duplicates; create/claim resolves same persisted session and acquires lease; response read remains compatible. |
| Admin or scoring write during lease | Admin violation edit or daily-bonus/absence approval races a queue mutation. | Both serialize by lock order; privileged write increments affected revision; stale queue operation gets conflict and no unversioned scoring change occurs. |
| Class deletion while Duty session/evidence exists | Delete class referenced as red/duty class while a session lease and evidence files exist. | Deletion is rejected or follows explicit cross-session invalidation; no unseen FK cascade erases ledger/evidence rows while disk files remain. |
| Week-state middleware versus request | Send unauthenticated and authenticated Duty/schedule requests while a week crosses end/close state; run scheduler concurrently. | Derived status writes are serialized and idempotent; authorization still occurs at route boundary; no handler validates against a stale week state. |
| Multi-replica scheduler | Run two backend processes' startup/midnight materializers against one schedule key. | Unique session remains; scheduler leader/lock prevents duplicate work or DB uniqueness makes replay harmless without double side effects. |
| Policy/version change | Change base score, weekly bonus config, rules, timetable binding and assignment while queued operation is pending. | Each relevant policy version advances; stale operation gets a defined conflict/revalidation; settings caches across replicas converge. |
| Deadlock order | Run reverse-order multi-session operations and concurrent create/update/delete. | No cycle under sorted lock order; deadlock victim is rolled back and safely retryable; transaction/lock timeout metrics are emitted. |

The test harness must use PostgreSQL and a controllable clock or database time
fixtures; mocks alone cannot prove row-lock, unique-key or transaction
behavior. File tests need a temporary filesystem path and crash-point hooks.
