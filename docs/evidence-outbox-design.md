# Evidence Outbox Design

## Status

Design proposal for evidence/signature/support file effects in W07, W08, W11,
W12, W13, W25, W28 and class/session lifecycle. No current file or API
behavior is changed. The owner has approved complete year-end deletion of all
old-year evidence/signature/absence/support attachment metadata and bytes from
active EDP (SY-09); reset cannot finish until cleanup is verified. Storage
provider location is deployment configuration. For ordinary in-year deletion,
the technical rule is delete after committed removal intent and zero live
references; no arbitrary hold/grace applies to an explicit delete. Orphan
scanning may use a configured grace period to avoid racing in-flight writes.

Year-end worker sequencing, mandatory zero-old-year file verification and
storage-root ownership are specified in
[`year-end-reset-design.md`](year-end-reset-design.md) and the
[`lifecycle implementation plan`](school-year-lifecycle-implementation-plan.md).

## Lifecycle Model

Treat an attachment reference as authoritative SQL state and bytes as external
state that must converge. A future additive attachment identity should be
stable across retries and independent of a filesystem path. Suggested states:
`pending_upload`, `available`, `pending_delete`, `deleted`, and
`quarantined`. A durable outbox event contains event ID, attachment ID,
desired state, storage key, content digest, byte length, media type, attempt
count, next attempt time and last error. Secrets and raw evidence bytes do not
belong in outbox payloads.

Outbox insertion and the domain attachment/reference change happen in the
same PostgreSQL transaction as session revision, signed snapshot, audit and
operation receipt where applicable. A worker claims events with bounded
`FOR UPDATE SKIP LOCKED` batches or equivalent durable claim state, performs
idempotent file work without holding SQL/domain locks, then records completion
in a short transaction. Repeated delivery is expected.

## Operations

### Upload

1. Stream bytes to a generated staging key, calculate SHA-256 and size, and
   validate allowed type/limits. Staging is not user-visible.
2. In one SQL transaction, validate ownership/authorization and session state,
   create stable attachment identity in `pending_upload`, attach reference,
   write audit/revision/ledger as applicable, and enqueue promote/verify event.
3. After commit, worker atomically promotes staging to final storage key (or
   copies then verifies for object storage), checks digest/size, and marks
   `available` in SQL. Reads only expose `available` references.
4. A retry with the same attachment identity and digest returns the committed
   receipt. Same ID with a different digest is a conflict. If SQL fails before
   commit, staging bytes are unreferenced and removed by age-based janitor.

For legacy multipart clients without stable IDs, server may mint an ID before
processing and return it once committed; a lost response requires a defined
reconciliation lookup. This is a compatibility decision, not exactly-once
file delivery.

### Attachment Reference

Creating/removing a reference is a SQL transaction. Reference rows point to
stable attachment identity, not a path supplied by clients. One attachment
may have multiple references only if product policy permits shared ownership;
otherwise enforce one owner/reference. Removing one reference does not delete
bytes while another live reference exists.

### Delete

1. Commit a `pending_delete` tombstone and outbox event in the transaction
   that removes/hides the reference and records operation response/audit.
2. Worker checks for remaining live references. If none, remove bytes
   idempotently, verify absence, and mark `deleted`.
3. If bytes are already missing, mark reconciled with an observable
   `missing_before_delete` result. If the storage delete fails, retain
   `pending_delete`, back off and alert; never restore a visible reference.

Do not physically remove local/remote bytes before the tombstone commits. A
crash after tombstone but before delete is recoverable by retry. A crash after
physical delete but before marking complete is safe because repeat deletion
is idempotent. At year-end, SY-09 requires deletion of every old-year file in
scope; no in-app retention window may leave those bytes behind.

### Session/Class Deletion

Do not rely on FK cascade to trigger file cleanup. The lifecycle transaction
must first identify attachment IDs and set a tombstone/archive/delete intent
plus outbox rows. During the active year, byte cleanup follows the applicable
in-year policy. At year-end, all old-year attachment metadata and bytes,
operation ledgers and session rows are purged after generation fencing and
reconciliation; none remains as a queryable archive. Class deletion must not
erase attachment identity before its committed cleanup intent can finish.

### Failed File Operations And Recovery

- Upload fails before SQL commit: staged bytes expire by janitor; there is no
  visible reference.
- SQL commits but promotion fails: reference remains pending and hidden;
  retries use the same event/attachment ID. Alert on age threshold.
- Promotion succeeds but completion update fails: retry verifies final digest
  and marks available.
- Delete commits but storage fails: tombstone remains; retry until success or
  operator review. API does not report the attachment as available.
- Delete succeeds but completion update fails: retry observes missing bytes
  and completes idempotently.
- DB row exists but bytes are missing: mark quarantined/stale and expose an
  explicit unavailable state; do not silently serve a broken path.
- Bytes exist with no live SQL reference: orphan scanner quarantines first,
  rechecks DB/outbox and ownership, then deletes. A grace period may apply to
  ordinary in-year orphan cleanup, but year-end reset must verify zero old-year
  bytes before completion.

## Reconciliation And Orphan Detection

Run a periodic reconciler over pending outbox events, stale `pending_upload`
and `pending_delete` rows, plus storage inventory. Compare stable attachment
IDs and digests rather than only filenames. Use bounded pages and resumable
checkpoints. A database-to-storage scan finds missing bytes and stale staging;
a storage-to-database scan finds orphans. Quarantine unknown objects before
purge. Emit counts and age histograms, not sensitive filenames or student
content. Support attachments use a separate namespace but can share worker
primitives.

## Concurrency And Security

Outbox workers claim independently; event IDs are idempotency keys. A
per-attachment generation prevents a delayed upload event from resurrecting
bytes after a newer delete tombstone. Workers compare generation/state before
finalizing. Storage keys are server-generated and traversal-safe. Authorization
is checked when the SQL reference mutation commits; worker credentials are
limited to the storage namespace. File operations never happen inside the
session/lease critical transaction.

## Observability

Track pending count/oldest age by state, retry counts, upload digest mismatch,
missing referenced bytes, orphan counts, quarantine volume, worker lag and
cleanup latency. Log event ID and opaque attachment ID, not local paths,
tokens, raw content or student-sensitive metadata. Alert when pending upload
or delete age exceeds the owner-approved threshold or when reconciliation
finds a mismatch.

## Owner Decisions Required

- Local versus remote/object storage authority and whether both replicas are
  used; consistency and atomic-rename guarantees of each backend.
- Stable attachment ID/API compatibility for old multipart and offline queue
  clients; shared-reference rules.
- Active-system storage provider/location and configured orphan grace/alert
  thresholds. Stable attachment ID/API compatibility and shared-reference
  semantics are implementation contracts. Annual old-year purge and old
  ledger/session deletion are owner-approved.
- Behavior exposed to clients while upload is pending, missing or quarantined.
- Digest/size limits, retry/alert thresholds, orphan grace period and operator
  override/audit procedure.
- Whether a rejected operation's staged upload may be deleted immediately or
  must remain for audit/retry.

## Rollout And Rollback

Introduce additive attachment lifecycle/outbox schema and a worker that can
coexist with current path-based rows. Backfill attachment identities from
existing records/paths, mark unverifiable files for audit, and compare SQL
references to local/remote storage before switching reads. Dual-write intents
before making outbox the cleanup authority. Keep old reads compatible until
pending queues drain and reconciliation reports stable parity. Rollback may
stop workers and retain rows for replay; it must not restore direct-delete
behavior after tombstones have committed. Destructive cleanup is irreversible
without retained bytes/backups.

No implementation or schema change is made by this document.
