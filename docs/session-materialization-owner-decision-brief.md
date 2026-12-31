# Session Materialization Owner Decision Brief

## Owner Confirmation

The owner confirmed SM-01=B, SM-05=A, SM-06=A, SM-07=A, SM-08=C, SM-10=C,
SM-12=C, SM-13=A*, SM-14=B and SM-15=A*. The unqualified policy choices are
approved. The owner has now also approved complete year-end purge of old-year
operational database rows and files (SY-03/SY-09), resolving the annual
boundary for SM-13/15. These confirmations do not authorize code, API, schema
or migration work.
Formal statuses are in
[`session-materialization-decision-register.md`](session-materialization-decision-register.md);
the implementation gate is in
[`session-materialization-implementation-gates.md`](session-materialization-implementation-gates.md).

The source-backed invariant is that `(week_id,date,red_class)` identifies one
session for a non-null date. Duplicate inserts use PostgreSQL's existing
unique index. Materialization never rewrites an existing session. The
engineering proposal uses a week `FOR SHARE` lock only while reading effective
assignment state that can race schedule save's `FOR UPDATE`.

## Decisions

### SM-01: Alias Authority

**Accepted: B.** A second authenticated client may add its own alias to the
same session. An existing UUID mapping is never transferred. The session
mapping table remains authoritative; operation history is scoped by alias.

**Question:** May a second client/device for the same authenticated red class
claim an alias/session created by another client, or may it only use its own
existing UUID mapping?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Existing UUID mapping is exclusive; only the same UUID can retry it. | Simple ownership and replay story; matches the mapping table. | A device replacement may be unable to continue an existing offline queue. | No mapping transfer. New UUID can create/claim only under separately approved session ownership rules. No backfill effect. |
| B. Another authenticated client in the same red class may add its own alias to the same session. | Supports device replacement and multiple clients. | More aliases and operation histories refer to one session; needs clear cross-client queue/replay rules. | Additive alias response remains possible, but claim eligibility/error contract must be explicit. No backfill effect. |
| C. Alias ownership is installation-scoped and transferable only through an admin recovery flow. | Stronger device identity and auditable recovery. | Current schema/API has no installation identity or transfer history. | Requires a later API/schema design; older offline clients need a compatibility path. |

**Engineering direction:** `duty_session_client_ids` is the authoritative
UUID-to-session mapping; authenticated class is authorization, not proof that
an existing UUID may be moved. Never reassign an established UUID. A same-map
retry is idempotent; a different-map conflict fails closed. Under accepted B,
a new UUID may map to the same persisted session after class/session checks.

### SM-05: GET Materialization

**Accepted: A.** Keep GET auto-materialization. The choice preserves the
current date-wide behavior: a request can create all missing assignment
sessions for that date. A GET for an already-existing requested session still
fills any other missing date keys; it does not update the existing row.

**Question:** Should GET keep creating missing sessions, or should clients use
an explicit initialization workflow?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Keep GET materialization. | First view remains self-initializing for existing clients. | A read still has write effects; deletion may be followed by recreation unless lifecycle policy blocks it. | Successful JSON envelopes can remain unchanged. Offline and backfill keep their own entry points. |
| B. Move creation to an explicit initialization endpoint/job; make GET read-only. | Writes are visible, retryable and easier to authorize/observe. | A failed initialization leaves a missing session until retry; clients may display an empty state. | Requires frontend/Node client rollout and a defined empty response. Offline create and backfill remain separate. |

**First request vs existing session:** a GET-triggered helper currently
materializes every assignment red class for the date, not only the requesting
class. The first request can therefore create several sessions. Repeated GET
is a no-op only when every scheduled key already exists; it still fills any
other missing key. An existing session itself must never be rewritten.

**Engineering direction:** Under accepted A, keep the response body per route
and make the date-wide ensure complete before the current read. Do not return
a new “processing” state.

### SM-06: GET Wait Behavior

**Accepted: A.** Await the date materializer before running the existing read
query. Preserve each route's successful response body; do not expose a
processing state.

**Question:** When GET needs to create at least one date key, should it wait
for the database transaction before returning?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Wait, then run the current SELECT. | Response can include the committed session; removes the current first-read race. | Adds transaction latency and lets DB contention affect read availability. | Existing success body can stay unchanged. Failure mapping is SM-07. Offline/backfill unaffected. |
| B. Return immediately and materialize in background. | Keeps GET latency low. | First response may omit the session; retries and concurrent initialization are harder to observe. | Preserves today's timing style but needs durable work/status if the caller must know completion. Offline/backfill unaffected. |
| C. Return `202` or a processing marker. | Makes pending state explicit. | Requires durable job state and recovery semantics absent today. | Changes every affected GET contract and frontend behavior. Offline/backfill unaffected. |

**Engineering direction:** A is accepted. Materialization completes before
the current SELECT; no processing response is needed.

### SM-07: GET Failure Response

**Accepted: A.** A materialization failure is an HTTP error, not a successful
partial view. Engineering still needs to select the route-level status/error
mapping; 503 with the existing `{error}` envelope is the proposal for a
transient database/materializer failure.

**Question:** If a waited materialization fails, should GET fail or return its
current read response even though the date may be incomplete?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Fail the GET with an error envelope. | Does not present an incomplete date as successfully initialized. | Temporary DB outage makes a read unavailable. | Successful body stays unchanged; proposes 503 for infrastructure failure. Offline sync/backfill can retry separately. |
| B. Return the existing read body and report the materialization error internally. | Preserves read availability. | Client may treat an incomplete session list as complete. | No success contract change; requires metrics/alerting. Offline/backfill remain independent repair paths. |
| C. Fail only if the requested class's key is missing; tolerate other-key failures. | Keeps the requesting view meaningful while allowing partial date initialization. | A date-wide endpoint has partial state whose completeness is unclear. | Could preserve envelope but needs per-key result/observability. Offline/backfill unaffected. |

**Engineering direction:** A is accepted. Keep no-assignment/closed behavior
aligned with route contracts; do not introduce a generic 409 where the route
currently returns an empty/list body. Map materializer/database failure to an
error response, with 503 proposed for transient infrastructure errors.

### SM-08: Offline Timestamp Authority

**Accepted: C.** Keep client intent time distinct from server receipt time and
server materialization time. Do not use the client value as receipt time or
the authoritative `session.created_at`.

**Question:** Should the client-supplied `created_at` determine the persisted
session timestamp?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Server materialization time is authoritative; ignore client `created_at` for the session row. | Cannot backdate/future-date server records; consistent across producers. | Loses the client's original offline intent time from current storage. | Old request field can be accepted but ignored; returned `session.created_at` changes for old clients. Backfill uses server time. |
| B. Preserve client `created_at` as current code does. | Retains existing offline metadata and behavior. | Client clocks can be skewed or malicious; field may look like server creation time. | Best immediate compatibility; backfill/server producers still have different timestamp sources. |
| C. Store client intent, server receipt and materialization timestamps separately. | Auditable timeline distinguishes offline capture from server persistence. | Requires additive schema/API and retention rules; none exist now. | Requires later migration and old-client fallback. Backfill populates server timestamps and has no client intent. |

**Engineering direction:** C is accepted. Use server receipt and
materialization times as distinct server timestamps; retain client time only
as intent metadata. `duty_sessions.created_at` stays server materialization
time. A future client timestamp must never affect date eligibility. Storage
and backward-compatible API shape require a later additive design because the
current schema has only one timestamp and session-create has no ledger row.

### SM-10: Backfill Into Closed Weeks

**Accepted: C.** Reopen the affected week, run a scoped repair, then reclose
through the normal weekly scoring workflow.

**Question:** May an operator create missing sessions in a closed/summarized
week?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Deny writes while closed. | Closed results stay stable. | Historical gaps remain until a repair path exists. | CLI reports missing keys only; explicit reopen/reclose or approved repair needed. No GET/API contract change. Offline create already checks week-open. |
| B. Allow controlled historical repair without reopening. | Repairs missing rows while preserving normal close workflow. | Can change historical reports and caches; current CLI lacks actor/reason/durable audit. | CLI needs approved actor, scope, reason and audit; existing CLI is not sufficient. Offline create should remain governed by its own week-open contract. |
| C. Require explicit reopen, repair, then reclose. | Reuses visible period lifecycle and score rebuild workflow. | Reopen/reclose can affect rankings and needs careful audit. | Backfill command must refuse until reopened; offline behavior follows open state. |

**Engineering direction:** C is accepted. The operator workflow must explicitly
reopen, repair a bounded scope and reclose through scoring. Existing close and
reopen endpoints are separate requests; they do not form an atomic workflow.
The current close row does not retain an event history.

### SM-12: Missing Historical Sessions When Closed Writes Are Denied

**Accepted: C.** A missing historical session follows the same explicit
reopen -> repair -> reclose sequence; no silent CLI or GET bypass.

**Question:** How should the team handle a missing session discovered in a
closed week?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Report-only reconciliation; owner/admin decides each repair. | No silent historical mutation. | Gaps remain until reviewed; operational queue may grow. | CLI emits missing-key report; API remains unchanged; offline create stays blocked by closed-week validation. |
| B. Audited exception creates the row without reopening. | Faster correction. | Changes historical completeness and potentially scores; needs audit storage and cache invalidation. | New CLI authorization/reason contract; offline client should not get an implicit bypass. |
| C. Explicitly reopen and use normal create/backfill, then reclose. | Makes historical change visible in existing lifecycle. | Can trigger wider recalculation and temporary unlocked period. | Operator workflow only; no silent offline behavior change. |

**Engineering direction:** C is accepted. Reopen, repair and reclose are
required. Define recovery for interruption while the week is reopened before
implementing the orchestrated workflow.

### SM-13: Session Deletion And Create-Again

**Accepted: A*.** Use tombstone/archive to prevent a deleted session from
reappearing during the active year. At year end, purge old-year session rows,
aliases, ledgers and dependent files under SY-03/SY-09. Advance the platform
generation high-water mark before purge and reject stale-generation requests
before lookup. The mechanism is not implemented in current source.

**Question:** After admin deletes a session for `(week,date,red_class)`, may a
later GET, scheduler, online create or backfill create that same key again?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Deletion is an archive/tombstone; key cannot be recreated implicitly. | Stable identity and replay history; no accidental resurrection. | Requires durable tombstone/generation and a deliberate restore flow. | Create endpoints return a defined deleted/archive conflict; offline aliases cannot bind to a new generation; backfill reports tombstone. Schema work is required. |
| B. Deletion is reversible cleanup; same key may be created again. | Simple operational recovery and no permanent key block. | New session ID can strand old client aliases, operation receipts and attachments or make old retries ambiguous. | Must preserve old generation/tombstone and never rebind aliases/ledger to the new row. Offline queues need explicit stale-session response; backfill can create a new generation only under an approved rule. |
| C. Restrict delete while aliases, ledger or attachment references exist; allow purge only after reconciliation/retention. | Protects active offline work and bytes. | Can block admin cleanup; requires a visible cleanup workflow. | Offline aliases remain stable; backfill cannot override restriction. Purge needs audited operator process. |

**Lifecycle invariant required under every choice:** an alias and its operation
ledger belong to one logical session generation and are never rebound to a
recreated row. Attachment/evidence references must either remain attached to
that generation or become a committed tombstone/outbox cleanup intent. File
bytes must not be removed before that intent commits, and a crash after commit
must be recoverable by idempotent reconciliation. After delete commits, no
materializer response may claim the deleted generation is still current.
Current FK cascades remove alias/ledger/evidence rows, while files are outside
SQL; there is no tombstone/outbox to enforce this invariant yet.

**Engineering direction:** The in-year A* rule and annual purge boundary are
accepted, but the lifecycle mechanism is not present. Do not allow
uncoordinated hard-delete/recreate in W01-W05. Implement generation fencing,
committed file cleanup and final zero-old-year verification before purging
old-year ledgers/tombstones or allowing seed.

### SM-14: Class Deactivation

**Accepted: B.** Block new/changed assignments to an inactive class while
keeping already-published effective-date assignments eligible. Existing
sessions and their history remain intact.

**Question:** What should deactivation do to new assignments, existing
assignments, and historical sessions?

| Choice | New assignments | Existing assignments and new sessions | Historical session/API/offline/backfill effect |
| --- | --- | --- | --- |
| A. Immediate stop. | Reject any assignment containing inactive class. | Do not materialize new sessions from an existing assignment once either class is inactive; report the gap. | Keep old sessions/scores. Offline create follows same eligibility; backfill needs explicit historical exception. |
| B. Prospective stop. | Reject new/changed assignments, but allow an unchanged existing assignment through its configured end/effective date. | Existing scheduled assignments continue to materialize until explicitly replaced/expired. | Keep history. Offline create for eligible existing assignment continues; backfill uses historical assignment versions. |
| C. Administrative visibility only. | No assignment rule change. | Inactive classes remain eligible wherever schedule data references them. | Keep history; API/offline/backfill behavior remains close to current SQL function. |

**Source fact:** assignment save checks active classes for new pairs but allows
an unchanged existing pair; `schedule_assignments_for_date` itself does not
filter inactive classes. Class toggle is a separate update.

**Engineering direction:** B is accepted. The current schedule save already
rejects new pairs involving inactive classes while allowing an unchanged
existing pair; the assignment lookup has no active filter. Keep historical
sessions when deactivating.

### SM-15: Class Deletion And Retention

**Accepted: A*.** Deactivate/archive during active school-year operations.
At year end, purge the old class identity and all dependent operational DB
rows and files under the approved SY-03/SY-09 policy. New-year classes may
reuse display names with new immutable IDs after purge.

**Question:** Should a class with session/history/file references be archived,
protected from deletion, or purged after an approved retention process?

| Choice | Benefits | Data risk | API / offline / backfill effect |
| --- | --- | --- | --- |
| A. Archive/deactivate only. | Preserves session, alias, ledger, score and evidence references. | Historical names/identity remain stored; archival retention must be managed. | Class API needs archive state; offline writes follow deactivation policy; backfill can still identify historical class. |
| B. Restrict delete while references or bytes exist. | Prevents cascade loss and orphan files. | Admin deletion may be blocked indefinitely. | Existing DELETE can return conflict; offline aliases/history remain. Backfill is unaffected. |
| C. Purge after explicit reconciliation and retention. | Supports approved erasure/cleanup. | Irreversible; current cascades can erase ledger/evidence rows before bytes are reconciled. | Requires lifecycle transaction, durable tombstones/outbox, audit and old-client stale-session response. Backfill must not recreate purged class/session identity implicitly. |

**Engineering direction:** The in-year A* rule and annual purge boundary are
accepted. Treat active=false as the current deactivate mechanism; there is no
separate archive field. W13/W29 still require reconciliation of FKs, aliases,
ledgers, attachments and bytes before purge can safely execute.

## G1 Reassessment

### Source-Proven

- Unique index deduplicates non-null session keys; date validation is needed
  because schema allows NULL.
- GET creates a date-wide set of assignment sessions; it does not only create
  the requesting class row. Existing row is not updated by the helper.
- Current GET timing is not consistently awaited; startup/scheduler use
  `week_closings`; CLI does not reject closed weeks.
- Schedule save locks week `FOR UPDATE`; effective assignments are
  date-versioned. Inactive classes remain visible to the assignment function.
- Session/class FK cascades affect database children; file bytes and deletion
  tombstones are outside current SQL lifecycle.
- No in-repository school-year reset workflow exists. The two `reset:*`
  package scripts reset account credentials/PINs; seed scripts seed accounts
  or admin, not class/year data.
- `initDb()` upserts `2026-2027`, semester 1 and `09/2026` on startup. It is
  not a reset workflow and can recreate that fixed hierarchy after deletion.
- Class names are globally unique and classes have no school-year key. Alias
  and operation-ledger rows have no year/generation key. Deleting sessions
  cascades these rows; file bytes are not removed.
- Year/month/semester close rows hold current `closed_at`, not reopen/close
  event history. Reopen -> repair -> reclose spans separate operations.
- Reopened-week checks differ: GET uses synchronized week status, the
  scheduler treats any `week_closings` row as closed even if `closed_at=NULL`,
  and the backfill CLI does not check closure. Shared service adapters need a
  consistent reopened-state contract and explicit date scope.

## School-Year Reset Alignment

Within the active year, SM-13/15 A* means preserve history and prevent
uncoordinated delete/recreate. At year-end, SY-03/SY-09 require complete purge
of old-year operational rows and files from active EDP, with no queryable
historical archive. Source does not show the execution/recovery workflow.

Current source facts:

- `classes.name` is unique globally; classes have no year ID or archive
  timestamp. A same-name class can be created only after the old row is
  removed. Generated class IDs are identity values.
- Sessions join year/semester through their week. Alias UUIDs and operation
  IDs have no year/reset generation. Session deletes cascade alias/ledger and
  evidence metadata; filesystem bytes stay outside those FK actions.
- Class DELETE can cascade schedules, sessions, aliases/ledger, evidence
  metadata and scores, but some references RESTRICT/SET NULL. It does not
  clean files.
- Existing reset scripts only reset accounts; seeds only create/update
  accounts/admin. No year/class reset-seed command is checked in.
- Startup always upserts the fixed `2026-2027`/`09/2026` hierarchy. This can
  recreate that year after a purge and is not a reset-aware seed path.

Do not infer a purge order from FK cascade. Before W01-W03, audit the deployed
catalog and any owner/operator runbook; reconcile every old-year database row,
alias, operation ledger, attachment, managed byte, schedule and period
summary. An incomplete reset must block seed and materializers. Old offline
requests must be rejected by the platform generation high-water fence before
a new-year alias/session/operation lookup; old per-operation receipts are
purged. External backup policy remains separate under SY-15.

### Engineering-Only Preparation

No advisory lock for schedule-key duplicate insert, valid non-null date
validation, targeted `ON CONFLICT` plus reread, preserving existing session,
and adapter-specific response translation are technical constraints. They do
not choose whether GET writes, closed weeks may change, inactive assignments
continue, or deleted keys can return.

### Gate Result

Owner policy blockers SM-05/06/07, SM-10/12/13/14/15 and purge scope SY-03/
SY-09 are resolved. G1 remains **BLOCKED** by SM-16 source gap, SM-11 audit
gap, fixed startup seed, SM-20 reopened-week mismatch, and missing
implementation/tests for awaited GET error handling and the reopen ->
repair -> reclose workflow. A production
W01-W03 slice still cannot
avoid these conditions: GET can recreate missing keys; backfill can target old
weeks; session/class deletion can remove aliases/ledgers while leaving bytes;
and no year-generation marker rejects stale offline requests after reset.
Documentation and test-spec work can continue, but no partial production gate
is opened.

## Decision State

The ten choices are recorded in
[`session-materialization-decision-register.md`](session-materialization-decision-register.md).
SM-13/15 annual purge policy is now owner-approved through SY-03/SY-09.
SM-16 and implementation remain blocked because the current repository does
not show a reset process, generation fence or file reconciliation to verify.

No source/API/schema/migration/runtime work was authorized or performed by
this brief update.
