# Offline Queue Consistency And Ownership Architecture

## Decision Summary

Recommend **independent per-device queues (model B)** because Web, Windows,
Android, and iOS may collect Duty work while disconnected and cannot share one
local database. Each installation owns its durable local queue and sequence.
The backend remains the authority for session ownership, schedule/week state,
accepted writes, and reconciliation.

Independent queues do not mean independent concurrent writers. For one server
Duty session, only one synchronizer may submit a batch at a time. The current
backend does not provide a cross-device sync lease or revision precondition, so
concurrent TypeScript/Rust or two-device synchronization remains blocked until
that ownership rule is implemented. Database transactions serialize individual
writes but do not serialize a multi-operation queue workflow.

This is an architecture audit. No API, database, TypeScript sync, or production
Rust adapter changes are included.

The lease protocol, stale-request fencing, integrity/revision distinctions,
evidence compensation, compatibility rollout and unresolved decisions are
specified in [`backend-sync-ownership-protocol.md`](backend-sync-ownership-protocol.md).
It is design-only; Node currently has no lease, revision precondition, or
stale-worker fencing.

## Ownership Models

| Model | Queue ownership | Benefits | Costs and EDP fit |
| --- | --- | --- | --- |
| A. Shared queue with one worker | All adapters address one shared queue and a lease selects one worker | One sequence per queue; less reconciliation between copies | Browser IndexedDB and native stores are not shared, and offline devices cannot write a central queue. A replicated shared queue needs conflict resolution anyway. Useful only within one local store, such as multiple browser tabs. |
| B. Independent device queues | Each install owns its own operation UUIDs and sequence; server reconciles applied work | Supports offline capture on every platform; one device can be absent without blocking another | Sequences are device-local. Same-operation retry is supported by existing backend records; equivalent intents from different devices are not generally deduplicated. Requires server-side conflict/ownership policy before concurrent sync. |

Use B for offline queue ownership, plus one worker per local queue and a future
server-issued lease per resolved persisted Duty session during sync. A lease
needs a monotonically increasing fencing generation checked in the same
transaction as each mutation; a boolean lock cannot stop a paused stale
worker. Use optimistic session revisions for stale intent after ownership
changes. The lease serializes writers, operation IDs handle retry identity,
and revisions detect stale intent. These solve different problems.

## Current Ownership And Identity

- The browser queue is IndexedDB database `edp-duty-offline` version 2, scoped
  to the browser origin/profile. It stores sessions, operations, attachments,
  and metadata. `ownerClass` partitions records in code; it is not an auth
  credential.
- A local session has a UUID `clientId`. Operations for that session reuse it.
  Each operation has another UUID `id`, generated when the user intent is
  queued and retained across retries and edits that replace a pending operation.
- `sequence` is assigned from the maximum sequence in that IndexedDB operation
  store and is preserved when replacing an existing operation. It is local to
  that store, not globally comparable across devices.
- Node maps one or more `duty_session_client_ids.client_id` aliases to one
  server `duty_sessions.id`. The authenticated class comes from
  `req.session.user`; request `ownerClass`/`owner_class` never grants authority.
- Rust `DutyOperation` carries the same session/client UUID, operation UUID,
  kind, sequence, payload, attachment references, queue status, and retry data.
  Its current store port loads/saves only operations; it has no atomic claim,
  session snapshot, or attachment API.

The Rust coordinator reloads after each operation. However, `edp-sync` filters
to `pending`/`syncing` **before** selecting the first operation per session.
The TypeScript worker marks a session as seen before checking status, so a
head-of-queue `failed` operation blocks its successors until `retryFailed()`.
Rust currently allows a later pending operation to pass that failed head. This
ordering difference must be resolved before using Rust on an existing queue.
Both implementations block successors behind a retryable delayed head.

## State Machine

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Syncing: selected and persisted before request
  Syncing --> Completed: server confirms and local result persists
  Syncing --> Pending: retryable failure / uncertain request
  Syncing --> Failed: permanent failure
  Failed --> Pending: explicit user retry
  Pending --> Cancelled: local coalescing before send
  Completed --> [*]
  Cancelled --> [*]
```

Browser code can replace/coalesce a pending add/update operation while keeping
its operation ID and sequence. It cancels a pending add when the user removes
an unsent violation, and similarly cancels an unsent evidence upload. A
completed operation is never locally undone; later intent is a new
compensating operation. Rust core has transitions for syncing/completed/failed,
but no application-level cancellation/coalescing or manual retry use case yet.

Queue due time is Unix epoch milliseconds; work is due when `nextAttemptAt <=
Date.now()`. Both retry implementations use `min(60s, 1s * 2^(retryCount-1))`
with exponent capped at 8. Browser retry timers live in memory; app restart
loses the timer, but an online engine start/reconnect triggers a new queue scan.

## Current Backend Idempotency Evidence

The relevant PostgreSQL constraints are defined in
`backend/sql/schema.postgresql.sql`:

| Constraint | Guarantee |
| --- | --- |
| `duty_offline_operations.operation_id UUID PRIMARY KEY` | One stored result per operation UUID. The row also stores session client ID, operation type, response JSON, and creation time. |
| `duty_session_client_ids.client_id UUID PRIMARY KEY` | One alias maps to one server session and red-class. Multiple aliases may refer to one session. |
| `uq_duty_sessions_week_date_red` | One server Duty session for a week/date/red-class tuple. |
| `uq_duty_sessions_client_id` | One primary client ID on the session row. |
| `uq_duty_violations_client_id` | One violation row per violation client UUID. |

For violation update/delete, evidence delete, and sign, the Node route checks a
completed operation by `(operation_id, session_client_id, operation_type)` and
the authenticated class, performs the domain write, then inserts the response
ledger row in the same PostgreSQL transaction. A conflicting insert becomes
HTTP 409 and rolls back that transaction. A later retry with the same
operation/session/type returns the stored response. The operation ledger has no
TTL job found in the repository; it remains until the client alias is deleted,
when its foreign key cascades.

`create_session` does not use the operation ledger. It reuses the stable
session `client_id`, checks the client alias, and relies on the unique
week/date/red-class key when two aliases create the same scheduled session.
`add_violation` also has a second entity-level idempotency key:
`violation_client_id`, backed by the unique violation client ID index. Replaying
that UUID returns the existing violation ID.

These are useful **same-operation replay** guarantees, not general
cross-device deduplication:

- Replaying the same operation ID, same client session, same type returns the
  recorded response for ledger-backed routes.
- Reusing one operation ID for another client/type eventually conflicts on the
  global primary key. The request payload is not hashed: reusing the same ID,
  client, and type with different payload returns the original response.
- Two devices generating different operation IDs represent two commands to the
  server. Unique session and violation client IDs prevent duplicates only when
  both devices share those same entity IDs. Independent devices normally create
  different violation client IDs, so identical-looking add-violation payloads
  can create two rows.
- Updates have no expected revision/version. Concurrent changes to one
  violation are last-commit-wins. Repeated sign operations with distinct IDs
  can create multiple `duty_signatures`; that table has no per-session unique
  constraint. Evidence rows also have no client attachment identity constraint.
- `sequence` is never sent to Node or stored in PostgreSQL. The server does not
  enforce client queue ordering.

The status route accepts up to 100 operation IDs and 100 known session aliases
per request. It returns completed response JSON visible to the authenticated
class plus aliases that no longer exist. The TypeScript engine runs this
reconciliation before dispatch, excludes create-session operation IDs, applies
returned IDs/responses to local entities, and removes local session/attachment
records for deleted aliases.

## Retry, Crash, And Conflict Scenarios

| Scenario | Expected local state | Expected server state | Recovery and duplicate prevention |
| --- | --- | --- | --- |
| 1. App exits before sending | Operation remains `pending`; no server ID needed yet | No mutation | Next online engine start scans the durable queue and sends the same operation ID. |
| 2. Exit after saving `syncing`, before HTTP | Operation remains `syncing` | No mutation/ledger row | On browser startup/reconnect, status reconciliation finds no completion and resends the same ID. Rust must implement the same startup reconciliation before replay. |
| 3. Server commits, response is lost | Local operation remains `syncing` or is moved back to `pending` after transport error | Mutation and operation response ledger committed atomically for ledger-backed routes | Status reconciliation applies stored response; a same-ID replay returns stored response. Create-session replay resolves through client alias/unique scheduled session. |
| 4. Server returns success, local completion persistence fails | Operation remains `syncing` or retryable `pending`; local entity may already have receipt data | Mutation and ledger committed | Reconcile first, then persist receipt and `completed`; otherwise same-ID replay. Backend ledger prevents a second DB mutation for the same ledger-backed operation. |
| 5. Two workers on one device process one queue | Both can observe same pending item; writes race because current `running` guard is per `DutySyncEngine` object and `putOperation` is not a claim/CAS | Same operation UUID is protected by ledger, but concurrent loser can receive 409; first worker may have committed | Current backend can prevent duplicate DB effect, but local status can race and 409 is classified permanent until next reconciliation/manual retry. Add local atomic claim/lease and one worker per queue. |
| 6. Two devices submit equivalent intents | Each queue has independent sequence and usually distinct operation/entity UUIDs | Session create is constrained by week/date/red-class; violation add may duplicate if client violation UUIDs differ; update is last-write-wins; sign/evidence may duplicate | Existing operation-ID ledger only protects retries of one ID. A server session lease plus expected revision/conflict response is needed before allowing concurrent sync. Do not content-hash arbitrary payloads as a universal dedupe key; users may intentionally add identical violations. |
| 7. Session expires during retry | Current browser classifies 401 as permanent `failed`; 403 is also permanent. Queue data remains, but automatic retry stops | Authentication middleware rejects before mutation | Reauthenticate and explicitly retry. Prefer an engine-level auth-paused state in a future client so 401 does not require editing queue status; 403 remains an authorization failure. Node remains authority. |
| 8. Attachment upload succeeds but Duty creation fails | In normal single-device sequence, create-session is earlier and a failed head blocks successors in TypeScript. In Rust, current `failed` head can be bypassed. If a session exists but a later operation fails, attachment may already be persisted remotely | Upload endpoint stores file/row and operation response; it is a separate transaction from other operations | Do not assume a queue batch is atomic. Keep upload as its own idempotent operation and use a compensating delete if user removes the evidence. Fix Rust failed-head ordering before migration. |
| 9. Operation is cancelled/superseded during sync | Violation remove/update queues a later operation when add is already `syncing`. Evidence removal only cancels an upload when it is still `pending`; if `upload_evidence` is already `syncing`, it can delete the local attachment without queuing a delete | In-flight upload may still commit an evidence row | Evidence race can leave server evidence and can cause local attachment resurrection after the response; if upload fails, retry loops on a now-missing attachment. Production adapter must atomically claim and represent cancellation-after-send as a compensating delete after receipt reconciliation. No safe cancellation of an in-flight HTTP write exists. |
| 10. Retry-delayed operation blocks later work in same session | Head is `pending` with future due time; successors remain queued | No new mutation for that session until retry becomes due | Both TS and Rust block successors behind a retryable pending head. Rust currently differs for a permanent `failed` head; resolve before adapter migration. |

### Same-Operation Replay

```mermaid
sequenceDiagram
  participant Q as Device queue
  participant N as Node offline route
  participant DB as PostgreSQL
  Q->>Q: Persist operation as syncing
  Q->>N: POST with operation_id
  N->>DB: Begin transaction; check ledger
  N->>DB: Apply mutation and insert response ledger
  DB-->>N: Commit
  N--xQ: Response lost
  Q->>N: Reconcile status or retry same operation_id
  N->>DB: Find completed ledger scoped to session/type/class
  DB-->>N: Stored response_json
  N-->>Q: Original successful response
  Q->>Q: Apply receipt; persist completed
```

This diagram applies to routes that use `duty_offline_operations`. Session
creation uses its client alias and schedule uniqueness instead. Attachments
also have filesystem effects outside their database transaction, so ledger
replay does not guarantee cleanup of every orphaned disk file.

### Independent Devices And Server Conflict

```mermaid
sequenceDiagram
  participant A as Device A queue
  participant B as Device B queue
  participant N as Node API
  participant DB as PostgreSQL
  A->>A: Queue op A, local seq 10, UUID A
  B->>B: Queue op B, local seq 2, UUID B
  A->>N: Submit operation A
  B->>N: Submit operation B concurrently
  N->>DB: Serialize individual transaction writes only
  Note over A,B: Local sequence 10 and 2 have no shared ordering
  Note over DB: Current updates have no expected revision; conflicting updates can last-write-win
```

## Required Invariants

1. Every retry of one user intent keeps the same operation UUID, client session
   alias, operation type, and immutable request payload.
2. A changed pending intent may replace its operation only before it is claimed
   for sending. Once `syncing`, superseding intent becomes a later operation.
3. A completed local state requires a decoded successful backend response or a
   matching server reconciliation receipt, followed by durable local receipt
   application.
4. One queue has one active worker/claim owner. Across devices, one server
   session has one sync lease owner before its sequence is drained.
5. Sequence is ordered within one device/session only. Never compare device
   sequence numbers as a global order.
6. An earlier retryable operation blocks its later operations. A permanent
   conflict blocks the session until explicit resolution/retry; later writes
   must not silently pass it.
7. Session/role/class authority comes only from the server-side session. Local
   owner keys and device IDs partition data; they never authorize a write.
8. Attachments remain available until the server receipt is durable locally or
   a compensating delete is durably queued. Upload is a separate server effect,
   not part of a transaction spanning the full queue.
9. Reconciliation validates operation ID, operation type, session alias, and
   response shape before applying a receipt. An ID match alone is insufficient.
10. Node and Rust do not drain the same queue/session concurrently. Rollback
    transfers worker ownership and pending operations before re-enabling the
    previous engine.

## Backend Gaps And Smallest Future-Compatible Changes

The detailed proposal in
[`backend-sync-ownership-protocol.md`](backend-sync-ownership-protocol.md)
supersedes lease and endpoint details below where they differ. In particular,
lease ownership is keyed by resolved server `duty_sessions.id`, includes a
persistent fence, and is checked inside mutation transactions. The suggestions
here remain unimplemented and are not an API/schema decision.

No backend change is made in this milestone. For a separately approved backend
phase, preserve existing routes and responses while adding the following
capabilities:

1. **Payload-bound idempotency:** add a nullable request hash to
   `duty_offline_operations`; compare it on same-ID replay and return the
   existing 409 contract when one operation ID is reused with different
   content. Old rows without a hash continue their current replay behavior.
2. **Cross-device serialization:** add an expiring lease keyed by resolved
   server `duty_sessions.id`, a stable installation ID, opaque epoch token and
   persistent monotonic fencing number. Validate token/fence/expiry inside
   each write transaction. The alias UUID itself is not a lease key because
   multiple aliases can map to one session.
3. **Stale-write detection:** add a session revision integer with default zero;
   expose it in bootstrap/reconciliation responses and accept optional
   `expected_revision` on mutations. Under row lock, compare and increment it
   in the same transaction. Legacy clients that omit the field keep existing
   behavior until their rollout group is switched to required revision checks.
4. **External file cleanup:** use stable client attachment identity, staged
   writes, durable deletion intent and reconciliation/janitor coverage for
   files left after database/process failure. Keep existing response fields
   unchanged and add lifecycle fields only additively.

Session create already has database uniqueness for week/date/red-class and
client ID; violation add already has a unique violation client ID. Do not add a
content-based uniqueness rule for violations, because two identical entries
may be intentional. Concurrent independent adds should be distinct unless
they share an explicit intent/entity ID.

## Migration And Rollback

1. Fix the Rust failed-head ordering mismatch and add tests for failed head,
   cancellation while `syncing`, receipt replay, and two workers racing a claim.
2. Agree operation immutability rules, server conflict behavior, lease lifetime,
   device identity storage, and attachment cleanup before coding adapters.
3. Add the backward-compatible Node lease/revision/hash contracts in a separate
   approved backend milestone; test old and new clients during transition.
4. Implement durable device-local stores and Rust gateway receipts against the
   existing endpoints first. Test crash points with a disposable PostgreSQL
   instance and filesystem-backed evidence fixtures.
5. Roll out one owner cohort at a time. An installation running Rust must not
   also run the TypeScript worker for the same queue; two devices must acquire
   the server lease before draining one session.
6. Roll back by stopping the Rust worker, exporting/importing pending operation
   IDs, payloads, attachments, sequence, and retry state, then transferring the
   lease. Never replay an operation under a new UUID during rollback.

Current status: backend same-operation ledger and session/violation uniqueness
are real and verified from source/schema. Cross-device intent deduplication,
session revision conflicts, server sync leases, and complete file-effect
recovery are not implemented. Production adapters remain out of scope until
those ownership and compatibility contracts are resolved. Lease lifetime/API
shape, create-session acquisition, revision participation, canonical hashing,
failed-head resolution, evidence reference lifecycle, and rollout cohort
remain BLOCKED decisions. No behavior changed.
