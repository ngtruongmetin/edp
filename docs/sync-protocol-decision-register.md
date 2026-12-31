# Sync Protocol Decision Register

## Authority And Status

This register freezes engineering contracts for future backend work. Owner
business policy stays in the lifecycle/session registers. The values below
are technical defaults or deployment configuration; they do not change
current Node, TypeScript or Rust behavior.

### Lease Timing

| Field | Proposal |
| --- | --- |
| Selected proposal | Lease TTL 90 seconds; renew every 30 seconds with +/- 5 seconds jitter; renewal deadline at `expires_at - 10 seconds`; stop issuing new operations immediately if renewal is not confirmed by that deadline. Compare and set all expiry using PostgreSQL `clock_timestamp()`/`statement_timestamp()` in one transaction. Device clocks are informational only. |
| Alternatives | Short TTL (10-30 seconds) with frequent renewals; long TTL (5-15 minutes); client-clock expiry; server heartbeat independent of request flow. |
| Reasoning | 90 seconds allows normal mobile/network pauses while bounding a crashed owner's block. 30-second renew leaves two attempts before expiry. DB time prevents skewed devices from extending/shortening ownership. Deployment may lower/raise within validated bounds after load evidence; transaction/idle timeout must stay shorter than TTL. |
| Compatibility impact | Additive lease endpoint/header contract. Existing clients remain accepted only outside enforcement cohorts. Clients must pause per session on uncertain renewal and preserve queue order. |
| Failure modes | Backend/network pause can stop a healthy worker early; DB failover can delay expiry observation; a transaction that validated before expiry holds its DB locks until commit/rollback. Transaction statement/idle timeouts must be shorter than TTL and be agreed with the DB owner. |
| Decision status | `TECHNICAL_DECISION`: 90s TTL, 30s renewal +/-5s jitter, stop dispatch 10s before expiry; durations configurable with validation. |
| Source/config task | `SOURCE_GAP`: inventory deployed DB/HTTP/idle timeouts and load-test before enabling enforcement. Unsafe config fails startup/rollout gate. |

### Session Creation And Lease Acquisition

| Field | Proposal |
| --- | --- |
| Selected proposal | `POST /api/duty/offline/sessions` atomically creates/resolves the persisted session and acquires its lease in the same transaction. It accepts `installation_id`; the response adds lease token, fence and expiry to the existing response. The lifecycle control lock is outermost; lock week for assignment read, resolve/insert using targeted `ON CONFLICT DO NOTHING` plus reread (no schedule-key advisory lock), then establish lease for resulting `session_id`. Return 409 `LEASE_HELD` if another installation owns a live lease. |
| Alternatives | Create/claim alias first, then call lease acquire; lease a schedule tuple then transfer to session ID; permit unleased create and acquire only for later writes. |
| Reasoning | Existing `/sessions` already maps aliases and resolves the unique week/date/red-class row transactionally. Atomic response avoids a window where a new session is created but the creator has no ownership. The existing uniqueness constraint remains the final session-creation arbiter. |
| Compatibility impact | Old request without installation ID keeps current response and create behavior only while its cohort is unenforced. The new client opts in by providing installation ID. Do not silently return a lease to old clients. |
| Failure modes | Concurrent creation serializes at the schedule key and uniqueness key; transaction rollback leaves neither session alias nor lease. A retry after lost response uses the same client ID and returns the resolved session/lease result. An existing session held by another device returns conflict without changing alias ownership. |
| Decision status | `TECHNICAL_DECISION`: create/resolve and lease are atomic; second authenticated device may add its own alias to the same session; never transfer an established alias. |
| Source/test task | `SOURCE_GAP`: all supported producers must be proven to use server-resolved schedule/year/generation and existing alias conflicts must fail closed. |

### Lease API, Token And Fencing

| Field | Proposal |
| --- | --- |
| Selected proposal | Separate `POST .../:clientId/sync-lease/acquire`, `/renew`, and `/release` contracts for an already-resolved session; create uses the atomic path above. Token is 256-bit CSPRNG opaque base64url, returned once per epoch, held only in secure client storage/memory, stored as keyed SHA-256/HMAC digest, never logged. `fence BIGINT` increments exactly once when ownership changes (new owner after expiry/release), not on renew. Every coordinated operation sends `X-Duty-Lease-Token` and `X-Duty-Lease-Fence`. Acquire without credentials succeeds only if no live owner exists; if the same installation already holds a live epoch but lost its token, return `LEASE_ALREADY_HELD` and wait for expiry rather than reconstructing the secret from its hash. |
| Alternatives | One action endpoint; JWT/self-contained token; raw token at rest; token-only without fence; fence per device; increment fence on every renew. |
| Reasoning | Separate methods simplify authorization and stale-action semantics. Opaque tokens avoid embedding session/user claims that could outlive server authorization. Fence protects against stale workers even if an old token leaks or a request is delayed. |
| Compatibility impact | New headers are ignored for legacy routes only outside enforcement cohort. Existing success JSON is preserved; new error code is additive in `{ error, code }`. A token is valid only for one persisted session and one fence epoch. |
| Failure modes | Token loss requires waiting for expiry/release before reacquisition; client must reconcile uncertain writes first. Fence overflow is practically unreachable but must fail closed. Database restore from backup can roll back a counter; therefore lease table/counter backup/restore must be coordinated with disabling all old leases and draining clients. |
| Decision status | `TECHNICAL_DECISION`: use opaque 256-bit CSPRNG token, server-side keyed digest, monotonic fence; lease token is supplemental to authenticated session and generation capability. Store client token with the operation queue; only an authenticated owner can use it. Token loss waits for expiry/release and then reacquires. |
| Source/config task | `SOURCE_GAP`: add secure/platform storage adapters and token rotation/restore tests for enrolled clients; old-generation requests remain fenced independently of lease tokens. |

### Revisions And Mutation Scope

| Field | Proposal |
| --- | --- |
| Selected proposal | Add `duty_sessions.revision BIGINT DEFAULT 0`; every accepted mutation to session state, violations, evidence rows, signatures and approved absence exemptions increments it once in the same transaction. `daily_bonus` writes increment the corresponding session revision. All new offline session operations require `expected_revision`; request result returns the new revision. A batch is still one operation/transaction per route. Admin/online direct Duty writes lock the session and increment revision even without a client lease; this makes queued requests based on older snapshots fail with 409. Multi-session operations lock session IDs in ascending order and increment each affected session once. |
| Alternatives | Revision only for violation routes; revision only when lease changes; per-violation revisions; rely on fencing alone; optional revision indefinitely. |
| Reasoning | One session revision makes a bootstrap snapshot a usable precondition for the complete aggregate. Fencing cannot detect an authorized admin or legacy mutation that does not use the lease. Row-level revisions miss changes to aggregate/sign/evidence state. |
| Compatibility impact | Keep field optional for legacy clients outside enforcement; require it only after a client cohort is proven capable. Existing output fields remain; add `revision` and conflict payload. Existing admin writes remain allowed but invalidate stale queued work. |
| Failure modes | Route omissions create undetected stale writes; incrementing a revision too broadly causes avoidable conflicts. Rules/schedule/absence approval can affect calculated scoring without being one session-row mutation, so they need their own version or explicit affected-session revision propagation (see below). |
| Decision status | `TECHNICAL_DECISION`: every session aggregate mutation increments revision once; direct/admin writes participate. Week assignment, rules and scoring inputs use their own version. Stale queue receives conflict and must reconcile; no last-write-wins. |
| Source task | `SOURCE_GAP`: map all W01-W29 writers to session/policy version impact and test every route before required enforcement. |

### Canonical Request Hash

| Field | Proposal |
| --- | --- |
| Selected proposal | Hash a versioned canonical semantic envelope, not raw request bytes: `SHA-256("edp-duty-op-v1\\0" || JCS(envelope))`. Envelope includes operation type, resolved session ID, operation/entity UUIDs, normalized fields and attachment content digest where applicable. Use RFC 8785 JCS after route-specific normalization: object key order and insignificant whitespace do not matter; arrays retain order; JSON `null` remains distinct from omitted unless that route's current normalization maps them to the same effective value; numbers use JCS/IEEE-754 serialization (`-0` canonicalizes to `0`, non-finite numbers are rejected); Unicode is preserved as exact scalar sequence with no NFC/NFD normalization, while existing route `.trim()` behavior is applied before hash. Reject duplicate object names, invalid UTF-8 and unpaired surrogates before hashing. |
| Alternatives | Raw JSON bytes; ordinary `JSON.stringify`; hash only selected business fields; generic semantic dedupe hash. |
| Reasoning | Key order/whitespace should not change identity. Route normalization must preserve distinctions that affect behavior. Generic payload deduplication would collapse legitimate independent violation intents. Version tag permits future canonicalization changes. |
| Compatibility impact | Add nullable ledger hash. Existing NULL rows retain legacy same-ID/scope replay only and cannot be integrity-verified. New rows compare hash before returning receipt. Keep old error body fields and add stable code `OPERATION_ID_REUSED`. |
| Failure modes | Canonicalizer/version mismatch rejects valid retry; normalizing absent/null or numeric forms incorrectly could equate different semantics; large multipart hashing costs CPU. Hash file bytes as streamed SHA-256 and include normalized MIME and sanitized filename only if those affect persisted result. |
| Decision status | `TECHNICAL_DECISION`: hash a versioned semantic envelope after each handler's validation/default/coercion, with JCS for deterministic JSON and streamed SHA-256 for file bytes. Missing/null/number/string equivalence follows the route's actual normalized DTO; no generic content dedupe. |
| Source task | `SOURCE_GAP`: route adapters must expose the exact normalized DTO used by mutation and hash; contract tests capture current coercions before rollout. |

### Failed Head Resolution

| Field | Proposal |
| --- | --- |
| Selected proposal | Retry preserves operation ID, immutable payload, sequence and attachment identity. Retry is allowed only after the user acknowledges/addresses the displayed cause; server replay/revision checks still apply. Cancel only an operation proven never dispatched. Supersede only an unclaimed pending operation with the same logical intent. An in-flight uncertain operation must reconcile, then use a new compensating operation if needed. Manual resolution records actor, original operation ID and reason; a resolved permanent head becomes `cancelled` only after explicit proof/no-effect or compensation receipt. No “skip” that silently sends a successor. |
| Alternatives | Auto-skip on permanent failure; delete the failed record; retry all failed operations; mark failed as synced. |
| Reasoning | Preserves business order and auditability while allowing correction of stale/invalid work. 4xx classification alone does not prove whether a prior uncertain request committed. |
| Compatibility impact | TypeScript currently offers `retryFailed()` for all failed rows; Rust has no equivalent use case and can bypass failed heads. UI and API behavior need a migration plan; no change is made now. |
| Failure modes | A blocked session may require admin intervention; incorrectly proving an uncertain operation had no effect can duplicate or lose data. Reconciliation must precede resolution. |
| Decision status | `TECHNICAL_DECISION`: no silent skip. Retry preserves immutable ID/payload. Cancel only proven-unsent work; uncertain work reconciles first; permanent head requires explicit user/admin resolution with a compensating operation when an effect may have committed. |
| Source task | `SOURCE_GAP`: add a backend-recorded resolution endpoint/result and client UI; local-only audit is insufficient across devices. |

### Evidence Lifecycle

| Field | Proposal |
| --- | --- |
| Selected proposal | `uploaded` means bytes and an evidence row exist on server; `referenced` means that row is part of the session's accepted evidence set. Existing Duty upload currently inserts directly into `duty_evidence_images`, so it is `referenced` at commit, not a temporary uploaded state. For a future staged design use an explicit staged state. Local bytes may be deleted only after upload receipt and remote identity are durably stored locally, and after no pending retry requires bytes; if deletion was requested, also after remote delete receipt or durable server tombstone ownership. |
| Alternatives | Treat all successful uploads as staged; delete local bytes after HTTP 2xx only; retain all bytes forever; infer remote state from local queue only. |
| Reasoning | Reflects current SQL behavior and makes local garbage collection independent of response timing. Stable client attachment identity is required for reconciliation. |
| Compatibility impact | Existing response IDs/URLs remain. Add lifecycle metadata only additively. Legacy evidence without client attachment UUID cannot be reliably reconciled by client identity. |
| Failure modes | DB commit followed by file-write loss, file write followed by DB rollback, remote delete then lost response, or local deletion before uncertain upload can leave orphan/missing data. Requires staging/outbox/janitor before claiming full safety. |
| Decision status | `TECHNICAL_DECISION`: preserve current immediate referenced-on-commit behavior for compatibility. File metadata/outbox and bytes converge idempotently; explicit delete waits for zero live references. SY-09 requires complete old-year bytes/metadata purge at reset, with no in-app archive. |
| Source task | `SOURCE_GAP`: add stable attachment IDs, staging/outbox, reconciliation and generation ownership; no new attach/reference API is required for current endpoint semantics. |

### Cohort Enforcement

| Field | Proposal |
| --- | --- |
| Selected proposal | Server-side feature flag by stable `installation_id` cohort and resolved session. Maintain `legacy`, `observe`, `lease-required` states. Only lease-aware clients can enter required cohort. Server rejects a no-lease write with 409 `LEASE_REQUIRED` once that session/cohort is enforced. Existing TypeScript client is legacy until updated; Rust is not enrolled before adapter exists. Never infer enrollment from user role or User-Agent. |
| Alternatives | Global cutover; client-side feature flag only; accept unleased writes while a lease is held; infer from API version header without server registry. |
| Reasoning | A backend-only gate is necessary to prevent stale clients from bypassing lease. Cohort can be rolled back without removing additive schema. Installation identity is not authorization. |
| Compatibility impact | Existing clients continue unchanged in legacy cohort. Enforced sessions may reject old clients; operators need a visible migration boundary and rollback procedure. |
| Failure modes | Shared installation IDs, reinstalls, cloned backups or unregistered old clients can bypass or be stranded. A client version label alone is spoofable and is not sufficient to enforce identity. |
| Decision status | `TECHNICAL_DECISION`: generation capability is mandatory for every mutation at cutover; lease-aware cohort gates only cross-device lease writes. Legacy missing-generation client fails closed and must rebootstrap. No role/User-Agent exemption. |
| Source/config task | `SOURCE_GAP`: inventory/version supported clients and add server-controlled rollout/telemetry before cutover; unreachable devices are handled by generation fence. |

## Frozen Contract Summary

The target is: 90-second lease, 30-second renew, DB
clock; atomic offline create+lease; CSPRNG opaque epoch token plus persistent
BIGINT fence; session revision on all session aggregate mutations, with
separate scoring/schedule version handling; versioned JCS hash; failed-head
resolution without silent skip; immediate referenced state for current
evidence upload; and server-enforced installation cohorts.

See [`sync-route-contracts.md`](sync-route-contracts.md) and
[`sync-transaction-and-lock-order.md`](sync-transaction-and-lock-order.md).
No source/API/schema work is performed by this register. Implementation follows
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md)
and remains behind its source/deployment/test gates.
