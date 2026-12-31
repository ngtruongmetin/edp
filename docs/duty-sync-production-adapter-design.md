# Duty Sync Production Adapter Design

## Phase 1 Audit Result

This phase audits `edp-application` against the checked-in Rust, TypeScript,
and Node implementations. It adds deterministic fake-port coverage and records
the adapter design. It does not wire the coordinator into GPUI, replace the
browser sync engine, change Node routes, or change PostgreSQL.

The coordinator now processes one selected operation, persists its result, and
reloads the queue before selecting again. The prior batch loop used one
selection snapshot for multiple sessions. A gateway-side reconciliation or
other queue mutation could make a later snapshot entry stale. Per-operation
reload prevents that stale send and matches the TypeScript engine's select,
send, reload loop. It does not by itself provide cross-process exclusion; a
production store still needs an atomic claim/lease or an enforced single
coordinator owner.

## Consistency Audit Follow-up

The backend lease/fencing, idempotency integrity, queue policy, evidence
reconciliation, and backward-compatible rollout proposal is consolidated in
[`backend-sync-ownership-protocol.md`](backend-sync-ownership-protocol.md).
It is design-only: no endpoint, schema, worker, or adapter changed. Leases are
keyed by resolved `duty_sessions.id`; ownership must be checked atomically
with mutation and ledger commit to fence stale requests.

The deeper ownership audit in `docs/offline-queue-consistency-architecture.md`
refines the earlier queue/idempotency notes: Node has a global primary key for
operation IDs and transactionally stores completed responses for ledger-backed
routes, but it does not hash/compare request payloads or deduplicate equivalent
intents with different UUIDs. Session creation and violation entities have
separate uniqueness constraints. Neither provides a universal cross-device
dedupe guarantee.

The Rust selector and TypeScript worker also differ for a permanent failed
head: TypeScript marks the session seen before filtering statuses, so later
work remains blocked; Rust filters `failed` before per-session selection, so a
later pending operation can pass. This must be resolved and covered before
Rust can drain a queue migrated from the browser. TypeScript's `running` guard
is per engine instance, not cross-tab; local IndexedDB updates are not an
atomic worker claim. The Rust ports likewise have no compare-and-set claim.

The target shared state vocabulary is `pending -> syncing -> synced`, with
retryable failure returning to pending and permanent failure blocking the
session head until explicit resolution/retry. These names map to current
`completed`/`failed` serialized states; no rename or behavior change is part
of this audit. Sequence remains stable across retry. Independent device
sequences do not establish a global order.

One current cancellation race is confirmed in `OfflineDutyRepository`: removing
evidence only cancels an upload still marked pending. If upload is already
syncing, local attachment deletion can race the in-flight request; success may
recreate the local attachment without a queued server delete, while failure
can leave a retrying operation whose attachment bytes are gone. The new
consistency design records the recovery/compensation requirement. No source
fix is made in this audit.

Evidence proposal distinguishes local-only, uploading, uploaded, referenced,
deletion-pending, deleted and upload-failed. Current evidence rows have no
client attachment identity/tombstone, and operation status cannot discover
arbitrary orphan files. Durable delete intent and reconciliation are required
before local bytes can be discarded safely; see the protocol for details and
blocked choices.

## Test Coverage Matrix

| Acceptance case | Status | Evidence / remaining boundary |
| --- | --- | --- |
| Empty queue | PASS | Returns a zero summary after one load and makes no gateway call. |
| Due and not-yet-due operations | PASS | Due item is processed; a future-due first item blocks a later item in that session. |
| Invalid operation input | BLOCKED | Malformed UUID/kind fails Rust deserialization and terminal `failed`/`cancelled` states are not selected. Business payload validity is intentionally backend-owned; there is no use-case input validator to test. |
| Domain transition errors | BLOCKED | `edp-sync` yields only `pending`/`syncing`, both accepted by `mark_syncing`; a coordinator domain-transition error is unreachable under this selector contract. Core owns direct transition errors. |
| Queue load and persistence failures | PASS | Load and pre-send persistence errors stop before gateway side effects. A post-send completion-save error leaves `syncing`, then a later call retries the same operation ID. |
| Clock failures | PASS | `now_ms` failure prevents status/send; completion timestamp failure leaves the remote-confirmed operation `syncing` for idempotent replay. |
| Gateway success | PASS | Backend confirmation is followed by persisted `completed` state. |
| Retryable gateway failure | PASS | Core retry metadata is persisted and reported per operation. |
| Permanent gateway failure | PASS | Operation transitions to terminal `failed` and the outcome carries the failure. |
| Persist `syncing` before gateway call | PASS | Fake gateway observes the stored `syncing` state at submission. |
| Per-session ordering, including delayed first operation | PASS | Delayed first operation blocks its successors while other sessions continue. |
| Independent-session progress after gateway failure | PASS | A retryable failure does not stop a due operation in another session. |
| No success state before backend confirmation | PASS | Failed gateway response never produces `completed`; the result remains retryable/permanent. |
| Accurate summary and per-operation outcomes | PASS | Counts and operation IDs/results are asserted for success, retry, and terminal failure. |
| Reload after each processed operation | PASS | A queue mutation during one gateway call is observed before selecting the next operation; same-session operations are sent once and in order. |

The domain-error case is deliberately blocked at the application boundary,
rather than adding an injection seam solely to force an impossible transition.
If the selector contract changes, add a selector/transition boundary test with
that change.

## Existing Queue Contract

### Operation Model

The browser contract is `DutyOfflineOperation` in
`frontend/src/offline/duty/types.ts`:

| TypeScript field | Rust `DutyOperation` field | Notes |
| --- | --- | --- |
| `id: string` | `id: Uuid` | Stable operation id and backend idempotency key. |
| `clientId: string` | `client_id: Uuid` | Local/server alias for a duty session. |
| `ownerClass: string` | `owner_class: String` | Local partition key only; backend authorizes from the session cookie. |
| `kind` | `kind` | Seven snake-case variants: create session, add/update/delete violation, upload/delete evidence, sign. |
| `sequence?: number` | `sequence: Option<u64>` | Browser assigns a monotonically increasing queue sequence and preserves it when replacing an existing operation. |
| `createdAt: string` | `created_at: String` | ISO timestamp used as a sort fallback. |
| `payload: Record<string, unknown>` | `payload: serde_json::Value` | Per-kind API data, not a stable single wire DTO. |
| `attachmentIds: string[]` | `attachment_ids: Vec<Uuid>` | References separate local attachment records. |
| `status` | `status` | `pending`, `syncing`, `completed`, `failed`, `cancelled`. |
| `retryCount` | `retry_count: u32` | Saturating retry count. |
| `nextAttemptAt: number` | `next_attempt_at_ms: u64` | Unix epoch milliseconds. Due when `nextAttemptAt <= now`. |
| `lastError?` | `last_error: Option<String>` | Human-readable last failure. |
| `completedAt?` | `completed_at: Option<String>` | Completion timestamp. |

Identifiers in IndexedDB are UUID strings; server session, violation, evidence,
and signature identifiers are numeric IDs stored separately on the local session,
violation, or attachment snapshots. Payload is structured-clone JSON data. File
bytes are not serialized into the operation record; they live in the separate
attachment store.

Serde already uses snake-case enum names. A production adapter still needs an
explicit DTO mapping for camelCase IndexedDB records, optional/omitted values,
and JSON `null`; it must reject invalid UUIDs, enum values, numeric overflow,
and malformed records as store-load errors. Rust accepts arbitrary JSON in
`payload`; it does not validate the backend business payload.

### Queue, Ordering, And Retry

IndexedDB `edp-duty-offline` version 2 has `sessions`, `operations`,
`attachments`, and `metadata` stores. Operations are keyed by `id`, indexed by
owner class, client id, and status. Sequence assignment currently scans stored
operations, uses `max(sequence) + 1`, and preserves an existing operation's
sequence when its record is replaced.

The browser lists by owner class, sorts defined sequence values before missing
sequences, then uses creation time and a `create_session` tie-break. Sync picks
the first pending/syncing operation per `clientId` before checking due time.
Therefore an earlier delayed operation blocks a later due operation in that
session. Rust `edp-sync` uses sequence then creation timestamp and blocks a
successor behind a retryable delayed head, but it filters `failed` operations
before selecting the session head. TypeScript keeps a failed head in the
per-session seen set, so Rust can pass it. Legacy records without sequence and
identical timestamps may also order differently because the browser has an
extra `create_session` tie-break. Both differences must be resolved or
normalized before enabling Rust sync on an existing queue.

Both engines use exponential delay `min(60s, 1s * 2^(retryCount - 1))`,
saturating the exponent at 8. Retryable failures return to `pending` with a
future due time; permanent failures become `failed`. TypeScript treats HTTP
4xx as permanent except 408 and 429; network errors, 408/429, and 5xx are
retryable. Manual `retryFailed()` resets failed rows to pending with due time
zero. Rust's `GatewayError.retryable` must receive the same classification, and
a later use case or explicit adapter action must implement manual retry.

The expected transitions are `pending -> syncing -> completed`,
`pending -> syncing -> pending` on a retryable failure,
`pending -> syncing -> failed` on a permanent failure, and `failed -> pending`
on explicit manual retry. Local coalescing may cancel an unsubmitted operation;
completed and cancelled rows are terminal. The Rust model has the same five
status names and core transitions, while storage adapters must also support
cancellation and manual-retry workflow semantics.

TypeScript sync admits an operation already marked `syncing` so interrupted
requests can replay. Rust does the same. The backend's idempotency contract is
required whenever a request may have committed but the local completion save
did not.

### Payloads, Attachments, And Server Responses

The engine hydrates an `OfflineDutySession` for every operation. `create_session`
needs the session's `dutyClass`; update/delete operations may need current
server IDs; evidence and signing need attachment blobs and metadata. The
operation record alone is insufficient for dispatch.

| Kind | Existing Node endpoint | Payload/attachment and returned reconciliation data |
| --- | --- | --- |
| `create_session` | `POST /api/duty/offline/sessions` | Merges operation payload with `client_id`, session `duty_class`; response includes `session_id`, written to the local session. Server deduplicates through the session client ID and week/date/red-class uniqueness, not `operation_id`. |
| `add_violation` | `POST /api/duty/offline/sessions/:clientId/violations` | Sends `operation_id` plus payload; response includes server violation `id`, `violation_client_id`, and resolved `score_delta`, which update the local session. |
| `update_violation` | `POST /api/duty/offline/sessions/:clientId/violations/update` | Sends `operation_id` plus violation identifiers/rule/quantity/note; response includes server `id` and `score_delta`. |
| `delete_violation` | `POST /api/duty/offline/sessions/:clientId/violations/delete` | Sends `operation_id` plus server/client violation identity; response includes deleted `id`. |
| `upload_evidence` | `POST /api/duty/offline/sessions/:clientId/evidences` | Multipart `operation_id` and file loaded by attachment ID; response `id`/`url` update the local attachment. |
| `delete_evidence` | `POST /api/duty/offline/sessions/:clientId/evidences/delete` | Sends `operation_id` and server `image_id`; backend deletes its stored file after the transaction. |
| `sign` | `POST /api/duty/offline/sessions/:clientId/sign` | Multipart `operation_id`, optional photo and signature fields; response has signature ID, paths/SVG/dimensions, confirmation method, and signed timestamp. |

`POST /api/duty/offline/operations/status` reconciles operation IDs and known
session client IDs. It returns stored completed operation responses plus
deleted session aliases. The current web engine calls it before dispatch,
applies returned IDs/responses to local sessions/attachments, and removes local
session data when the server alias is gone. It excludes create-session IDs
from operation reconciliation. Each supplied UUID list is deduplicated and
capped at 100 IDs. Non-create writes check `duty_offline_operations` using
operation ID, session client ID, operation type, and the authenticated class;
replay returns the stored response. Reusing an operation ID for another kind
conflicts. Create-session retries instead resolve through the session client ID
alias and the unique week/date/red-class session. Rust
`DutyOperationGateway::submit` currently returns only
`Result<(), GatewayError>`, and `DutyOperationStore` only loads and saves
operations; these ports cannot implement the existing response reconciliation
or session/attachment hydration.

### Authentication And Authorization

All offline routes require an authenticated `co_do` session and the
`offline_duty_enabled` setting. The Node router derives the acting red-class
from `req.session.user`, and each write verifies ownership, assignment, week
state, active rules, and operation ownership/idempotency. `ownerClass` from
local storage is not authority.

The frontend API uses Axios `withCredentials: true`. Rust `edp-api` uses the
existing session cookie through `SessionStore`; desktop Windows stores it in
Credential Manager, while non-Windows currently uses process-only memory. The
HTTP adapter should reuse the same authenticated `ApiClient`/store. It must not
add a second login mechanism or trust `owner_class` to select authorization.
On 401/403, `ApiClient` clears the stored cookie; the current TypeScript policy
then marks that operation permanent until a user explicitly retries it.

## Port Compatibility And Blockers

| Concern | Current Rust port/model | Production requirement | Status |
| --- | --- | --- | --- |
| Operation persistence | Load/save `Vec<DutyOperation>` | Durable local store for operations, sessions, attachments, and metadata; atomic claim/transition and owner partitioning | BLOCKED: no Rust local queue exists; save is not compare-and-set. |
| Operation ordering | `edp-sync` selects one due first operation per session | Preserve sequence across writes and match legacy missing-sequence tie behavior | BLOCKED: legacy tie normalization is undefined. |
| Gateway success | `submit(&DutyOperation) -> Result<(), GatewayError>` | Return typed per-kind receipt and preserve server response for local reconciliation | BLOCKED: no receipt type in port. |
| Session hydration | No session lookup port | Load session data and update `serverId`, violation IDs, signed state, and timestamp after response | BLOCKED: current store interface cannot do this. |
| Attachments | Only `attachment_ids` on operation | Load binary, filename, MIME type, byte size; preserve upload and deletion cleanup semantics | BLOCKED: no attachment port or Rust binary store. |
| Restart reconciliation | No reconciliation port/use case | Call existing operation-status endpoint before replay; apply receipts and deleted-session results | BLOCKED: required for behavior parity after uncertain writes. |
| Authentication | Outside application port | Reuse `ApiClient` session-cookie storage and Node's current role/owner checks | Feasible with existing `edp-api`; non-Windows session persistence is process-only. |
| Retry classification | Gateway returns message + boolean | Map Axios-equivalent policy: 4xx permanent except 408/429; transport/5xx retryable | Designable; live contract tests still required. |
| Concurrent sync owner | No lock/claim in application port | Ensure only one engine mutates a given queue/workflow at a time | BLOCKED: browser tabs and separate clients are not coordinated by Rust or the Node API. |
| Clock | Now returns fallible milliseconds/timestamp | Supply Unix epoch milliseconds and ISO timestamp; surface clock errors | Covered by fake tests; platform implementation remains future adapter work. |

The Node server is still authoritative for persistence and authorization. Its
current per-operation idempotency records protect replay of supported
operation IDs, but they do not serialize independent browser and desktop
queues for the same duty session. Local sequence numbers are not global across
devices. Do not enable a second sync engine for the same workflow until queue
ownership and cross-client ordering are explicitly solved.

## Proposed Adapter Shape

The next implementation should extend ports before adding production adapters:

- `DutyOperationStore`: atomic claim of the next operation, load operations by
  local owner partition, load/update session snapshots, load attachments, and
  apply gateway receipts plus status transitions in durable transactions.
- `DutyOperationGateway`: return a typed receipt for each operation kind;
  expose status reconciliation for pending/in-flight IDs and known session
  aliases. Keep HTTP status/error classification in this adapter.
- `DutySyncClock`: use a fallible platform clock and return milliseconds plus
  an ISO timestamp without introducing an application runtime.
- Application result: retain aggregate counts and per-operation outcome/receipt
  information. Never set completed before a decoded successful server response
  and durable receipt/state application.

### Local Queue Adapter

The local adapter owns serialization, durable ordering, atomic status claims,
session state, attachments, and migrations from any imported queue snapshot.
It must preserve stable operation/client UUIDs and operation sequence values.
SQLite is the recommended candidate for transactional claim and related
session/operation updates, but it adds a native storage dependency and has not
been selected or integrated. Before implementation, choose the app-data path,
file protection/backup policy, schema/versioning strategy, and whether evidence
blobs live in SQLite or adjacent files. Do not place session cookies in this
queue store; use the OS session store already owned by `edp-api`.

### HTTP Duty Gateway

The gateway belongs beside `edp-api` and reuses its base URL, `reqwest::Client`,
cookie `SessionStore`, and response decoding. `edp-api` currently has no Duty
endpoints; it only covers authentication/account/schedule reads and updates.
The existing workspace reqwest features include JSON and rustls but not
multipart; evidence/signature upload will need the multipart feature or a
separately justified streaming adapter. Map Rust DTO fields to existing request
fields, send multipart blobs from the attachment port, parse each existing JSON
response into a typed receipt, and call `/operations/status` before replay. Do
not modify endpoint paths, response contracts, server authorization, or database
schema.

### GPUI Composition Root

GPUI should construct one authenticated `ApiClient`, one local queue adapter,
one gateway, and one fallible clock, then inject them into
`DutySyncCoordinator`. UI actions observe coordinator outcomes; UI code does
not issue duplicate offline writes itself. Add a single application-level
sync owner with explicit start/stop and retry scheduling. Do not start it while
the existing TypeScript engine owns the same queue/workflow.

## Migration, Rollback, And Phase 2 Sequence

1. Resolve the blockers above: typed receipts, session/attachment ports,
   reconciliation, sequence compatibility, durable storage, and single-writer
   ownership. Confirm whether GPUI owns a separate workflow or imports/migrates
   a browser queue; do not assume per-device sequences are comparable.
2. Implement a local adapter with deterministic serialization and atomic claim
   tests, including interrupted writes and legacy sequence fixtures.
3. Implement the HTTP adapter against the unchanged Node contract. Use a
   disposable backend fixture to test all seven kinds, multipart bodies,
   auth expiry, error classification, response hydration, reconciliation, and
   duplicate replay.
4. Wire GPUI behind an explicit opt-in feature. Keep Node authoritative and
   ensure exactly one client engine owns each queue. Do not run browser and
   desktop sync concurrently for the same local queue.
5. Roll out to a bounded owner group only after queue ownership is enforceable.
   Keep the TypeScript engine available as rollback, but disable it for any
   queue currently owned by Rust. Rollback must preserve/export pending Rust
   operations before re-enabling TypeScript; never let both engines drain them.
6. Remove the opt-in only after observing stable completion/retry/reconciliation
   behavior and confirming no duplicate writer path. No Node-to-Rust backend
   cutover is part of this client adapter phase.

Production adapter implementation is intentionally blocked pending decisions
on local persistence, response/session reconciliation, multipart attachment
storage, and cross-client single-writer ownership. This phase does not claim
production sync integration is complete.
