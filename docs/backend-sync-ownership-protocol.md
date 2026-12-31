# Backend Sync Ownership Protocol

## Scope And Status

This is a design and compatibility audit for per-device Duty queues. It
proposes backend ownership, replay, ordering, and evidence recovery contracts.
It changes no API, database schema, frontend sync behavior, Rust coordinator,
or production adapter. Existing Node behavior remains authoritative until a
separate implementation milestone is approved.

The follow-up decision register and route/transaction specifications are now
in [`sync-protocol-decision-register.md`](sync-protocol-decision-register.md),
[`sync-route-contracts.md`](sync-route-contracts.md), and
[`sync-transaction-and-lock-order.md`](sync-transaction-and-lock-order.md).
Lease/revision/hash/failed-head values are now frozen technical defaults in
[`sync-protocol-decision-register.md`](sync-protocol-decision-register.md);
their source/deployment tests remain gates, not owner policy questions.

The owner has since closed the annual lifecycle policy: SY-03/SY-09 require
purging old-year rows and bytes, with no in-app archive. The lifecycle
implementation plan adds an outer generation fence before this per-session
lease protocol. Old operation ledgers/receipts are purged; the platform
generation high-water mark survives. See
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md).

Target invariants:

1. A device keeps its own durable queue and stable operation IDs.
2. One local worker claims a queue at a time; one backend lease owns a
   resolved Duty session at a time.
3. Every mutation first validates the lifecycle generation capability before
   identity lookup; lease-protected mutation then fences in the same database
   transaction as the domain mutation and generation-scoped ledger insert.
4. Operation ID replay is idempotency; it is not content-based semantic
   deduplication. Revision checking detects stale intent; it does not decide
   that two independently created intents are duplicates.
5. Authorization, validation, scoring and persistence remain Node/backend
   responsibilities.

## Lifecycle Fence Prefix

Before any alias, session, operation or lease lookup, backend verifies
`school_year_id` and server-issued `generation` against the lifecycle control
row under `FOR SHARE`. Non-ACTIVE lifecycle states reject normal mutations.
Old generation returns `GENERATION_CLOSED` before a deleted ledger/receipt can
make the request look new. The generation check is repeated inside the
mutation transaction. The lifecycle-control lock precedes week -> lease ->
session -> generation-scoped operation ID locks. Reset advances the monotonic
platform high-water mark before deleting old aliases/ledgers; no per-operation
old receipt is retained.

## Existing Contracts And Evidence

`duty_offline_operations.operation_id` is a global UUID primary key and stores
`session_client_id`, `operation_type`, `response_json`, and `created_at`. For
ledger-backed operations, the route checks the completed row, performs the
write, and inserts the response row in the same PostgreSQL transaction. A
same-ID replay with the same client alias/type returns the saved response.
The request is not hashed: same ID, alias and type with changed payload returns
the original response. A conflicting ID scope returns 409. The row cascades
when its client alias is removed; no TTL cleanup is present. `create_session`
uses the stable client alias and unique week/date/red-class session key.
`add_violation` also has `violation_client_id` uniqueness.

There is no expected revision or server sync lease. Sequence is local and is
not sent to Node. Two independent violation-add intents with different
operation and violation UUIDs can create two rows, even if their business
fields match. This can be legitimate and must not be suppressed by a generic
payload uniqueness constraint.

## Lease Protocol

### Scope And Identity

Key ownership by the resolved persisted `duty_sessions.id`, not by
`session_client_id`, week/date/red-class, device, or operation. Multiple
client aliases can resolve to one persisted session; locking an alias would
let two aliases write concurrently. Week/date/red-class identifies session
creation and is already unique, but it is not the write lease identity after
resolution. A separate lease for each session is the smallest scope that
matches the data being serialized. A coordinator may hold leases for multiple
sessions, but each lease is acquired and renewed independently.

The authenticated class and session ownership are resolved on every endpoint
from the server session and alias mapping. A stable random installation UUID
identifies a lease holder for diagnostics and same-device renewals; it is not
an authorization credential. Do not use a user-controlled class or device ID
as permission.

### Acquisition, Renewal, Expiration And Release

Acquire is an atomic insert-or-takeover under a row/advisory lock keyed by
`session_id`. It succeeds when no unexpired owner exists. A same-installation
request with the current token/fence is renewal; without the token, it cannot
recover a digest-only secret and must wait for expiry. After expiry or
conditional release, a new acquisition returns a fresh opaque random ownership
token and a monotonically increasing fencing number on every ownership epoch.
The number must never reset when a lease row expires or is deleted. The token
is a bearer secret for one epoch and should be stored hashed at rest if the
database proposal permits; it must not appear in logs.

Renew requires the current token and fencing number and extends expiry only
when both still identify the live owner. Renewal does not increment the fence.
Takeover after expiration increments it. A stale owner cannot revive an old
epoch.

Release is conditional on session, owner, token and fence. It marks the lease
available or deletes the active-owner fields while retaining the last fence
counter. Release is best effort; a crash or offline device is recovered by
expiration. Releasing is not proof that an in-flight request did not commit.

Frozen technical defaults are a 90-second TTL, 30-second renewal with +/-5s
jitter and a stop-dispatch deadline 10 seconds before expiry, all using DB
time. Deployment may change validated values after latency/load evidence;
unsafe values fail the rollout gate. No device clock controls expiry.

### Fencing And Requests Already Running

Boolean `is_locked` is insufficient: a paused worker can wake after takeover
and submit with stale state. Every new-client mutation carries token and fence.
The server locks/checks the session lease row within the same transaction as
the Duty write and ledger insert, requiring matching token/fence and
`expires_at > database_now()`. A request that has not passed this check when
the lease expires is rejected. A request that has locked and validated the
lease row before expiry holds that row lock until commit/rollback; takeover
waits, then receives a higher fence. This provides a precise order: the
earlier transaction commits or rolls back before the new owner can write.

No network timeout or client cancellation can undo a server commit. If a
request crossed the fence check and commits while its response is lost, the
next owner must reconcile/replay the same operation ID before sending later
work. A late response from an old worker may update its local receipt, but it
must not authorize another write; its next request fails the fence check.
Bound transaction duration and do not hold the lock across external network or
filesystem work. Multipart file work needs a staged-file protocol and is
covered under evidence lifecycle.

Lease expiry is not operation cancellation. A stale owner gets a retryable
ownership conflict (proposed HTTP 409 with stable code `LEASE_LOST`, current
fence optionally returned, no token disclosure). It must pause that session,
reconcile known operation IDs, reacquire, then resume. It must not allocate a
new operation ID for an uncertain request.

### Lease State

```mermaid
stateDiagram-v2
  [*] --> Available
  Available --> Held: acquire / fence increments
  Held --> Held: valid renew / expiry extended
  Held --> Available: conditional release
  Held --> Expired: database time reaches expiry
  Expired --> Held: takeover / new token / fence increments
  Expired --> Available: cleanup or release observation
```

Expired is logically derived from time; cleanup is optional and cannot reset
the fence counter.

### Lease Acquisition And Operation Submission

```mermaid
sequenceDiagram
  participant A as Device A worker
  participant API as Node API
  participant DB as PostgreSQL
  A->>API: POST lease acquire (session alias, installation_id)
  API->>DB: Authenticate; resolve alias; lock/create lease row by duty_sessions.id
  DB-->>API: Available/expired owner and last fence
  API->>DB: Store owner, token hash, expiry, fence + 1
  API-->>A: session_id, lease_token, fence, expires_at
  A->>A: Persist syncing for queue head
  A->>API: Existing operation request + lease token + fence
  API->>DB: Begin; resolve/auth session; lock lease; verify token/fence/expiry
  API->>DB: Check operation ledger and apply mutation + response atomically
  DB-->>API: Commit receipt
  API-->>A: Existing operation response
  A->>A: Persist receipt and synced state
```

For an ambiguous timeout, the next worker reconciles/replays the same
operation ID before progressing the session queue.

## Idempotency, Integrity And Revisions

| Case | Proposed behavior | Category |
| --- | --- | --- |
| Same operation ID and identical canonical request | Return the stored response; no second mutation. Hash mismatch must not be treated as identical. | Idempotency plus payload integrity |
| Same operation ID but changed payload, alias, or operation type | Return 409 `OPERATION_ID_REUSED`; do not return the old response as if it described this request. Preserve the current generic 409 compatibility where needed. | Integrity, not semantic dedupe |
| Different IDs, equivalent business payload | Execute as separate intents unless a domain-specific explicit entity/intent key already establishes identity. Do not infer equality from payload hash. | Semantic deduplication is intentionally absent |
| Server commit succeeds, response is lost | Status reconciliation or same-ID replay returns durable response. Client retains original ID and payload. | Idempotency |
| Retry after lease expiry/takeover | Reconcile first, reacquire a lease, then replay the unchanged ID/payload. If already applied, return receipt; if not, apply under the new valid fence. | Idempotency plus fencing |
| Update based on stale session state | Reject expected revision mismatch with 409 `REVISION_CONFLICT` and current revision/snapshot marker; do not silently overwrite. | Optimistic concurrency |

Hash the server-defined canonical request envelope after validation of shape:
route/operation type, resolved session ID (or authenticated alias), and
normalized semantic fields. Multipart requests include a cryptographic digest
of file bytes plus filename/MIME fields that affect the stored result. Define
canonicalization per operation; raw JSON byte hashing is unstable across key
order/format and may omit multipart content. Persist the hash only on the
first accepted ledger insert. Old rows with NULL hash retain legacy replay
behavior during migration, then can be expired/retained by policy; do not
pretend they are verified.

Revision checking is distinct from the lease. Add a monotonically increasing
session revision updated atomically on accepted domain writes; accept an
optional `expected_revision` and return current revision on mismatch. Lease
ownership prevents concurrent writers during an epoch; revision catches
stale intent after ownership changes or writes from legacy clients. Both are
needed during mixed-client rollout. Route participation is a source-traced
implementation task: session aggregate mutations increment once; policy/week
changes advance their own versions; no-op writes do not increment.

## Queue Ordering And Failed Head

The web worker sorts by sequence (defined values first), then creation time,
then `create_session` tie-break. It marks a session as seen before deciding
whether the head is due, so a delayed `pending` head blocks successors. It
also includes `syncing` to recover uncertain requests. A permanent `failed`
head remains the session head and blocks successors until `retryFailed()`
resets failed records to due `pending`. Pending coalescing can preserve the
operation ID and sequence; a sent/syncing or completed intent is not rewritten.

Rust `edp-sync::ready_operations` orders by sequence then creation time and
selects the first eligible (`pending`/`syncing`) operation per session. Since
failed rows are filtered before head selection, later pending work can pass a
failed head. It blocks a successor behind a delayed pending head. Rust has no
manual retry use case or queue coalescing workflow yet. For legacy records
without sequence and equal timestamps, TypeScript has a create-session
tie-break that Rust does not.

Do not alter either implementation in this audit. Target shared state model:

```mermaid
stateDiagram-v2
  [*] --> Pending
  Pending --> Syncing: atomically claimed and persisted before send
  Syncing --> Synced: confirmed receipt durably applied
  Syncing --> RetryableFailure: retryable or uncertain result
  RetryableFailure --> Pending: backoff elapsed
  Syncing --> PermanentFailure: terminal server rejection
  PermanentFailure --> Pending: explicit retry after user resolution
  Pending --> Cancelled: proven unsent and locally superseded
  Syncing --> RetryableFailure: uncertain cancel; reconcile before compensation
  Synced --> [*]
  Cancelled --> [*]
```

`Synced` is the cross-language name for current TypeScript `completed` and
Rust `Completed`; `RetryableFailure` maps to current `pending` plus retry
metadata/`nextAttemptAt`; `PermanentFailure` maps to current `failed`. This is
a conceptual state vocabulary, not a serialized rename. A permanent failure
blocks later work in that session. The user may explicitly retry after
correcting the cause, but must not silently skip. If the operation is no
longer valid, resolve it with an explicit cancellation/compensation decision
and audit trail, then allow the queue to advance. This is the frozen technical
policy; current Rust mismatch remains a pre-adapter blocker.

Supersede only an unclaimed pending operation, retaining its ID/sequence when
it still represents the same intent. Once syncing, do not mutate its payload
or ID. Reconcile its outcome, then enqueue a later compensating/new intent.
Session sequence order is stable across retries: retry count and lease epoch
never change queue position. Server lease serializes devices but does not
create a global order between independently queued sequences; after takeover,
the new owner must refresh/reconcile and then drain its own order. Ordering
between separate devices' distinct intents is therefore first accepted under
the lease, not a total order that can be inferred from their local sequence.

## Evidence Lifecycle

```mermaid
stateDiagram-v2
  [*] --> LocalOnly
  LocalOnly --> Uploading: upload claimed
  Uploading --> Uploaded: remote upload receipt persisted
  Uploading --> UploadFailed: retryable/permanent failure recorded
  UploadFailed --> Uploading: retry with same operation ID and bytes
  Uploaded --> Referenced: Duty write references remote attachment
  LocalOnly --> Deleted: cancel unsent upload and remove local bytes
  Uploading --> DeletionPending: user removes while request is in flight
  Uploaded --> DeletionPending: user removes before Duty reference
  Referenced --> DeletionPending: user removes evidence from Duty
  DeletionPending --> Deleted: remote delete confirmed and local cleanup persisted
  DeletionPending --> DeletionPending: retry/reconcile delete
```

`Uploaded` means a remote evidence object/row exists, not that the Duty
session references it. Current offline flow can upload evidence into the Duty
session before a later operation, so the persisted row can already be visible;
the states above describe desired ownership and the distinction needs a
product decision. Current `duty_evidence_images` rows lack a stable client
attachment UUID or explicit referenced state; upload ledger response contains
the remote ID, while files live outside PostgreSQL transactions.

| Race/failure | Required handling |
| --- | --- |
| User removes evidence during upload | Mark a durable delete intent; do not erase bytes or upload operation while request is ambiguous. On response loss reconcile the upload ID. If upload committed, queue delete with returned remote ID; if not, cancel only after proving no commit. |
| Upload succeeds, later Duty operation fails | Keep remote object and local receipt so retry can use it. If user abandons the owning intent, enqueue compensation. A failed Duty head remains blocked until explicit resolution. |
| Local file disappears before retry | Do not retry upload blindly. If server status has a receipt, reconcile it; otherwise mark permanent data-loss failure and require user reattach/recreate with a new intent, retaining audit linkage. |
| Remote attachment exists, local queue has no delete operation | Reconciliation must enumerate server attachment identities/ownership and compare to locally retained desired state, or server must retain a tombstone/outbox. Current operation-status endpoint cannot discover arbitrary orphan evidence. |

Minimum design: give each attachment a stable client UUID; add a server mapping
to session, remote file/evidence row, upload operation, payload digest and
lifecycle; make deletion a durable tombstone/outbox operation; reconcile
remote lifecycle before local garbage collection. Use a staged file write:
write to a temporary path, validate/digest, commit DB mapping and ledger, then
promote; a janitor removes unreferenced temp/final files. For remote file
deletion, commit tombstone first and delete bytes asynchronously/retryably.
Avoid deleting local bytes until upload outcome is known and any required
compensation is durable. Current upload is immediately referenced at commit;
stable attachment identity/outbox is an engineering task. Explicit in-year
delete commits intent and deletes after the last live reference. At year end,
SY-09 requires all old-year metadata/bytes purged and verified.

## Failure Matrix

| Event | Server effect | Queue/lease response | Recovery |
| --- | --- | --- | --- |
| Two local workers see the same queue head | Same operation ID is protected remotely, but local receipt/status writes can race | Atomic local claim is required; current TypeScript guard is per engine and Rust store has no CAS | Use one process owner plus durable compare-and-set claim; reconcile before clearing a claim after crash |
| Crash before request | None | Durable pending/syncing remains; lease expires | Reconcile, acquire, send same operation ID |
| Network loss before server receives | None | Client sees uncertain transport result | Retry same ID under valid lease |
| Commit then response loss | Mutation and ledger committed | Client remains syncing/retryable | Status endpoint or same-ID replay; persist receipt |
| Lease expires while request waits before lease check | None | Request is rejected as lease lost | Reacquire and replay unchanged operation |
| Lease expires after transaction checked/locked lease | Transaction owns serialization until end | Takeover waits; old request commits or rolls back | New owner acquires higher fence, reconciles before next operation |
| Stale worker resumes after takeover | No write if fence check is atomic with mutation | 409 `LEASE_LOST`; pause this session | Reconcile and acquire current epoch |
| Device offline longer than lease | No server write | Lease expires normally; queued data remains local | On reconnect reacquire; never assume old token remains valid |
| Permanent operation failure | No accepted mutation (transaction rollback) | Failed head blocks this session | User resolves/retries explicitly; no automatic skip |
| Payload changed under same operation ID | No mutation | 409 `OPERATION_ID_REUSED` | Restore original payload or create a new intent after resolving old one |
| Evidence upload stored, response lost/local bytes removed | Remote evidence may exist | Upload status uncertain; delete may be absent | Reconcile by attachment UUID/digest; write durable delete compensation |
| Old client writes without lease during mixed rollout | Existing behavior unless enforcement cohort switched | May race lease-aware clients | Keep coordinated sessions in legacy mode until all writers support lease; then enforce atomically |
| Release response lost | Lease may be released or remain held until expiry | Client must not infer outcome | Reacquire idempotently; fencing determines current owner |

## API Proposal (No Current API Change)

Preserve all existing paths and response fields. Candidate endpoints, under
the current authenticated `co_do` and offline-duty setting middleware:

| Endpoint | Request | Response / behavior |
| --- | --- | --- |
| `POST /api/duty/offline/sessions/:clientId/sync-lease` | `{ installation_id, action: "acquire" | "renew" | "release", lease_token?, fence? }` | Acquire/renew: `{ session_id, lease_token, fence, expires_at, revision }`; release: `{ released: true }`. Conflicts return 409 `{ error, code, current_fence? }`. |
| Existing Duty offline mutation routes | Existing body/multipart plus `X-Duty-Lease-Token`, `X-Duty-Lease-Fence`; optionally `expected_revision` in JSON/form fields | Existing successful JSON fields remain. Coordinated sessions reject absent/stale lease with 409 `LEASE_REQUIRED`/`LEASE_LOST`; revision mismatch is 409 `REVISION_CONFLICT` with current revision. |
| Existing `POST /api/duty/offline/operations/status` | Existing IDs plus optional `session_revision`/attachment IDs | Keep existing response fields; add optional per-session revision and attachment lifecycle receipts additively. |

Use separate acquire/renew/release routes; these are the frozen technical
contract. Use idempotent acquire/renew semantics for the same active installation and
epoch, but return a new fence for reacquisition after expiry. Renew/release
with stale token must not mutate current ownership. Each operation request
must keep current response shape for old consumers; new error codes are
additive to `{ error }`.

Lease check covers `create_session` atomically with canonical materialization
and alias resolution. The lifecycle row is locked first, then week assignment
is read under `FOR SHARE`; the unique index arbitrates duplicate creation
without a schedule-key advisory lock. The lease is created for resolved
`duty_sessions.id` before commit. A stale capability fails before alias/session
lookup.

## Database Proposal (No Current Schema Change)

Minimum conceptual additions:

| Table/column/index | Purpose |
| --- | --- |
| `duty_session_sync_leases(session_id PK/FK, owner_installation_id, token_hash, fence BIGINT, expires_at, updated_at)` | One current owner per persisted session and retained monotonic fence. Foreign key cascade is safe only if session deletion is intended to discard leases. |
| Index on `(expires_at)` | Optional expired lease cleanup/monitoring; correctness must not depend on cleanup. |
| `duty_offline_operations.request_hash NULL` | Bind an operation UUID to canonical request content. Existing rows remain NULL and use legacy handling until aged out or explicitly reconciled. |
| `duty_sessions.revision BIGINT NOT NULL DEFAULT 0` | Optimistic revision exposed on bootstrap/status and incremented with each participating mutation. |
| `duty_evidence_images.client_attachment_id UUID NULL UNIQUE` (or mapping table) | Stable client identity for upload retry, orphan discovery, and compensation. Nullable allows old rows. |
| `duty_evidence_images.lifecycle_status` / evidence outbox table | Durable delete/tombstone and asynchronous filesystem reconciliation; exact representation needs file-store review. |

Store one live lease row per session and never delete its fence counter. If
lease rows must be pruned, move the fence to a persistent per-session counter
or use a PostgreSQL sequence keyed through a separate generation table. Use
`BIGINT`, not timestamps, as fencing order. Hash secret tokens with a
server-side keyed hash; compare in constant time where feasible. Do not add
uniqueness over violation content or arbitrary evidence metadata.

DB transactions must lock the lease row and session row in a fixed order to
avoid deadlocks. Acquire, write, revision increment, and ledger insertion need
documented lock order. Upload filesystem operations cannot be made atomic with
PostgreSQL; the evidence outbox/staging protocol handles that boundary.

## Backward-Compatible Migration, Rollout And Rollback

1. **Inventory and expand:** add nullable hash, defaulted revision, lease
   storage and nullable attachment identity/outbox structures. Deploy additive
   code that continues accepting all old requests. No old request field or
   response field changes.
2. **Shadow observe:** issue no enforcement yet. Log lease/revision eligibility
   and legacy writes without secrets; measure active clients and route
   coverage. Build reconciliation and file janitor before relying on it.
3. **Dual capable clients:** ship lease-aware client behind a server cohort
   flag. New clients acquire before draining and include lease/fence; server
   accepts old writes for sessions outside enforcement cohort. Keep TypeScript
   as sole frontend worker until a separate client migration explicitly
   transfers ownership.
4. **Enforce by session cohort:** only enable enforcement after every writer
   for the cohort supports the lease. Check old writes fail closed after
   enforcement; gate rollback on no active old writer. Keep revisions optional
   first, then require them only after all cohort clients read/send revisions.
5. **Integrity and evidence:** begin writing hashes for new ledger rows;
   compare on replay. Reconcile old NULL-hash rows via legacy behavior. Enable
   attachment UUID mapping/outbox and janitor, then verify no orphan trend
   before removing legacy cleanup paths.
6. **Rollback:** stop new client dispatch and wait/expire leases; reconcile
   uncertain operation IDs; disable enforcement only after confirming a single
   old worker owns each queue. Keep additive tables/columns and monotonic
   fences in place. Do not replay under new operation IDs. Schema removal is a
   later migration after all clients and data are retired, never part of
   application rollback.

Roll back the client by stopping the Rust worker before TypeScript starts and
transferring queue payloads, operation UUIDs, sequences, retries, receipts and
attachments. Never run both for the same local queue/session. A lease timeout
alone is not sufficient proof that an uncertain operation did not commit;
status reconciliation is required first.

## Decisions Before Implementation

| Decision | Status |
| --- | --- |
| Lease timing | `TECHNICAL_DECISION`: 90s TTL/30s renew/+/-5s jitter/10s stop-dispatch margin with DB time; validated deployment overrides and latency tests are required. |
| Stable installation identity and storage | `TECHNICAL_DECISION`: random installation UUID is binding/diagnostic only, never authorization; client storage adapters preserve it across app restart and define reset/restore behavior. |
| Lease API/token/fence | `TECHNICAL_DECISION`: atomic create+lease, acquire/renew/release, opaque CSPRNG token digest, monotonic BIGINT fence and stable error codes; lifecycle generation capability is validated first. |
| Session revision scope | `TECHNICAL_DECISION`: all accepted session aggregate writes increment once; no-op writes do not; policy/assignment/scoring changes advance scoped versions. W01-W29 source mapping is a gate. |
| Canonical payload hash | `TECHNICAL_DECISION`: versioned JCS of post-validation semantic DTO plus attachment digest. Handler-specific normalization and contract tests are a source task; do not hash raw bytes or deduplicate different IDs by content. |
| Enforcement cohort | `TECHNICAL_DECISION`: every writer requires generation capability at lifecycle cutover; lease is additionally required only for coordinated session writes. Server inventory/telemetry must show no bypass before cutover. |
| Failed-head resolution | `TECHNICAL_DECISION`: no silent skip; retry unchanged ID/payload, cancel only proven-unsent, otherwise reconcile then compensate or admin-resolve with server-side audit. |
| Evidence reference state | `TECHNICAL_DECISION`: current upload is referenced on commit; use staged bytes + stable identity/outbox for convergence. |
| Attachment identity and cleanup | `TECHNICAL_DECISION`: stable UUID, digest, SQL outbox, bounded retry and dead-letter that blocks reset; SY-09 mandates zero old-year bytes before completion. |
| Ledger retention | Purge all old-year ledgers/receipts at reset; generation high-water survives. In-year cleanup window is configurable and cannot erase active-generation retry guarantees. |
| Cross-device order | `TECHNICAL_DECISION`: local sequence orders one device queue only; independent IDs are independent intents. Lease serializes acceptance; no content-based collapse. |

The technical contract is frozen for implementation planning. Route-by-route
normalization, deployed writer/storage inventory, client storage adapters and
PostgreSQL concurrency/recovery tests are explicit implementation gates in
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md).
