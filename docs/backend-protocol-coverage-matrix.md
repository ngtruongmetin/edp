# Backend Protocol Coverage Matrix

## Reading This Matrix

Writer IDs refer to [`backend-write-path-inventory.md`](backend-write-path-inventory.md).
This matrix compares observed Node behavior with the proposed protocol in
[`sync-transaction-and-lock-order.md`](sync-transaction-and-lock-order.md).
“Covered” describes existing implementation evidence, not proposal text.

Legend:

- `Tx`: current relevant DB statements are in one transaction.
- `Lock`: explicit lock order/row lock follows the proposed global order.
- `Fence`: current writer validates a server lease token and fence.
- `Rev`: current revision precondition and atomic increment.
- `Idem`: current operation ledger or explicit stable entity identity.
- `Audit`: durable domain/audit trail is written atomically with mutation.
- `Evidence`: file lifecycle is transactionally/reconcilably covered where relevant.
- `BLOCKED` means this writer cannot be lease-enforced until its bypass or
  transaction gap is addressed.

## Coverage

### Route Crosswalk

This crosswalk checks the API-oriented contract inventory against the
source-level writer inventory. Indirect/background and maintenance writers
are listed separately because they have no HTTP route.

| Route contract family | Writer inventory IDs |
| --- | --- |
| Offline manifest/bootstrap/status and session create/claim | W05; status/read is not a writer |
| GET session materializers and online create | W01, W04 |
| Offline violation/evidence/sign operations | W06, W07, W08 |
| Online co_do/admin violation/evidence/sign/session delete | W09, W10, W11, W12, W13, W14 |
| Week close/reopen, schedule assignment/week and period hierarchy | W15, W16, W17, W26 |
| Rules routes/import and class lifecycle | W18, W20, W29 |
| Gradebook, daily/weekly bonus, timetable and settings | W21, W22, W23, W24, W27 |
| Absence evidence/exemption and linked support/attachments | W25, W28 |
| Startup scheduler/manual backfill/startup repair | W02, W03, W19 |

All 29 writer IDs in the inventory have a corresponding coverage row below.

| Writer IDs | Current transaction coverage | Lock-order coverage | Lease/fencing | Revision | Idempotency | Audit logging | Evidence reconciliation | Implementation readiness |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| W01 GET session materializers | Manual transaction per helper; no week lock | None; `NOT EXISTS` plus unique constraint only | None; server-generated row | None; no revision column | Unique `(week,date,red_class)` only | None | N/A | **BLOCKED**: GET side effect must share schedule-key/create ownership and old GET behavior must remain. |
| W02 scheduler/startup auto-create | Manual transaction; no row lock | None | None | None | Unique session constraint | Logs only process output | N/A | **BLOCKED**: no distributed scheduler owner or lease/version awareness. |
| W03 manual backfill CLI | Manual transaction; no row lock | None | None | None | Unique session constraint | Console output only | N/A | **BLOCKED**: maintenance bypass must be disabled or migrated before cohort enforcement. |
| W04 `/api/duty/create` | No transaction over read/check/insert | None | None | None | Schedule unique key only | None | N/A | **BLOCKED**: production online caller confirmed; old create route bypasses lease. |
| W05 offline create/claim | One explicit DB transaction | No explicit row lock/order | None | None | Session and alias uniqueness; no operation ledger | No operation log for creation/claim | N/A | **BLOCKED**: transaction is a useful base but acquire must be atomic and claim aliases need ownership protocol. |
| W06 offline violation CRUD | Mutation + ledger in one explicit transaction | No explicit `FOR UPDATE`/lease lock | None | None | **Partial**: same ID/scope returns stored response; no payload hash; entity UUID only for add | `duty_revision_logs` and operation receipt in same tx | N/A | **BLOCKED**: add lease/fence/revision/hash; scope/type conflict currently generic 409. |
| W07 offline evidence upload/delete | DB row+ledger transaction, file outside | No explicit row lock | None | None | **Partial** ledger, no attachment ID/hash | Domain revision log in tx; file cleanup outside | **No**: upload file before tx, delete after commit, no tombstone/janitor | **BLOCKED**: staging/outbox and stable attachment identity required. |
| W08 offline sign | Signature/session/log/ledger transaction; photo outside | No explicit row lock | None | None | **Partial** operation ledger without hash | Revision log in tx | **No** for photo | **BLOCKED**: same as W07 plus signature snapshot/revision locks. |
| W09 online co_do violations | Separate callback statements and helpers | None | None | None | None; smart merge is business merge, not replay idempotency | Logs occur after primary mutation | N/A | **BLOCKED**: legacy direct calls can race offline lease and lose/duplicate effects. |
| W10 admin violation CRUD | Separate callback statements/helpers | None | No client lease; no shared server lock | None | None | Revision logs after mutation for some paths | N/A | **BLOCKED**: privileged write must serialize on session and increment revision. |
| W11 online evidence upload/delete | Main row/log DB transaction; post-commit helpers and file work separate | Partial `FOR UPDATE` session/image, not global order | None | None | None | Log is in tx but signed-state metadata update is post-commit | **No**: middleware file write/remove outside DB | **BLOCKED**: unify writes and add durable file state/outbox. |
| W12 online co_do/admin sign | Multiple statements, no encompassing transaction | None | None / admin bypass | None | None | Revision log can be last separate statement | **No** for co_do photo | **BLOCKED**: must transactionally protect signature and session state. |
| W13 admin session delete | Single delete with FK cascade | No explicit lease/session lock | None; lease does not exist | N/A / destroyed | Cascade may delete ledger and aliases | Existing logs cascade away | **No**: evidence/signature files not removed by shown route | **BLOCKED**: preserve platform generation high-water control, reconcile files, then purge old-year ledger/aliases as approved. |
| W14 signed snapshot/status/revision helpers | Independent statements, called after writes | None | None | None | None | `recordRevision` exists but separate | Reads evidence file metadata only | **BLOCKED**: move under caller transaction and lock. |
| W15 week state middleware/helper | Single or bulk update | No lock/order with session writes | None | No version | None | None | N/A | **BLOCKED**: route-only enforcement bypassed by middleware and scheduler; define week state revision. |
| W16 schedule week/assignment writers | Core create/update/delete/save use transactions; update/save lock week | Partial: week `FOR UPDATE` in update/save/delete; no common order with session writes | No session lease | No assignment revision | `expected_assignments` only on save | Assignment version stores actor/history; no session revision | N/A | **BLOCKED**: wire schedule version and same week lock into all materializers/session creates. |
| W17 school-year/semester/month hierarchy | Mixed one-statement/transactions; month rekey transaction | Inconsistent, no full lock graph | N/A | No period calendar revision | Unique keys only | No generic audit/version | N/A | **BLOCKED** for competition caches: period key changes can rewrite summary/adjustment/score rows without protocol version. |
| W18 HTTP rules CRUD/import | Import transaction; other CRUD one statement | No locks | No lease | No rules revision | Unique rule identity constraints only, no request ledger | No admin audit in route | N/A | **BLOCKED**: use `rules_revision`; existing score snapshots and active-state validation need serialized version. |
| W19 startup migration/repair | Multiple independent pool queries, no encompassing tx | No locks | None | No revision | Idempotent conditional updates, not request replay | Reconstructs/edit logs but not mutation-linked | N/A | **BLOCKED** during live traffic; run before listener and coordinate with writer cutover. |
| W20 rules import CLI | Per-row insert, no transaction | None | None | None | Unique constraints only | Console output | N/A | **BLOCKED**: external direct DB writer bypasses API/cohort. |
| W21 gradebook ZIP batch | One transaction for daily rows/reconcile/marker | No explicit row locks/sorted session locks | No lease | No per-session revision | No operation ID/upload digest | Upload marker, not Duty mutation log | N/A | **BLOCKED**: map affected sessions and increment revisions/score version inside the same tx. |
| W22 daily bonus apply | Daily write, weekly reconcile and some log steps separate | None | No client lease | No session revision | No ledger | Only one route branch writes a Duty log; separate | N/A | **BLOCKED**: daily bonus changes are read by sign/aggregate; serialize with session and revision. |
| W23 weekly bonus reconcile/clear | Mixed; clear in transaction, reconcile caller-dependent | No row locks | No lease | No session revision; separate week scoring version absent | No ledger | None except calculated rows | N/A | **BLOCKED** for versioning; current bonus changes affect competition summaries. |
| W24 timetable upload/delete | DB transaction | No locks | No lease | No timetable/scoring version | No ledger | Timetable rows provide source data, no mutation audit | N/A | **BLOCKED**: timetable changes alter batch gradebook interpretation; define effective-date version fence. |
| W25 absence evidence/exemption | Explicit transaction; evidence row locked; affected violations not locked | Partial and order differs from protocol | No lease on affected Duty sessions | No affected session revision | No request ledger | Evidence review and exemption logs are durable | **Partial** files outside DB; no delete outbox | **BLOCKED**: discover and lock affected sessions sorted, revise caches/rows, add file reconciliation. |
| W26 weekly/month/semester/year score and adjustment routes | Score replacement transaction; metadata, close and adjustment writes often separate | No consistent period/week locks | No lease | No score-input/cache version | No ledger | Summary/cache rows are not a complete audit trail | N/A | **BLOCKED**: identify authoritative inputs, transactionally publish caches and coordinate close/reopen. |
| W27 settings writes | One upsert per setting; multi-key update is not atomic | None | None | No policy version | No ledger | `updated_by` and timestamp | N/A | **BLOCKED**: base/bonus/rule policy can change expected results mid-queue; introduce versioned policy snapshots. |
| W28 support links/attachments | Create/message/delete use DB transactions; delete locks ticket | No Duty lock; ticket/evidence locks are local | No Duty lease | No Duty revision | No ledger | Ticket/message/notifications are auditable | **Partial**: file operations outside SQL | **Out of Duty-write lease scope**, but file cleanup/orphan reconciliation must include these attachment stores separately. |
| W29 class lifecycle | Create/delete transaction; active toggle is standalone update | Delete locks class row, not referenced session/lease rows | None | No session/policy revision | No ledger; delete cascades offline ledger with aliases | No Duty revision log | **No**: class cascade can remove evidence rows and leave files | **BLOCKED**: owner approved in-year deactivate/archive and complete annual purge; source ownership mapping, reset fencing and file reconciliation remain absent. |

## Enforcement Bypass Risks

1. Enforcing only `offlineRoutes.js` leaves `/api/duty/create`, online
   co_do/admin violation, evidence and sign routes as unleased writers.
2. Six GET routes, a startup/midnight scheduler, and the manual backfill
   utility create sessions without a client lease. The week assignment
   materializer is a server writer and must serialize on the same schedule
   key.
3. Every Duty/schedule request runs week-status synchronization middleware;
   the scheduler also updates week status. These writes can race open/closed
   validation even when the handler is read-only.
4. Absence approval/deletion changes effective violation quantity and score
   across potentially many sessions; the current path does not lock those
   Duty rows or increment their revision.
5. Daily bonus, rules, timetable, settings and schedule hierarchy writers can
   affect score/validation without a session operation ledger. Session lease
   alone cannot protect mutable global inputs.
6. Session delete cascades aliases and operation ledger while evidence/signature
   files remain outside SQL. A lease counter stored only on session would also
   disappear.
7. Direct database credentials, QA fixtures and maintenance scripts can bypass
   route middleware. QA paths are test-only; `import_rules.js` is a manual
   production data import utility. External SQL/jobs are not observable here.

## Implementation Boundary

No writer can be declared fully protocol-covered today. W06 has the strongest
base (transaction plus ledger), but still lacks lease/fence/revision/hash and
explicit session locks. The first implementation must establish a backend
write service/transaction boundary shared by all session writers, then bring
server materializers, score inputs, admin routes and file lifecycle into the
same enforcement plan. It must also explicitly disable or gate direct
maintenance/QA writers while a cohort is enforced.

## Consistency Foundation Target

Current coverage above is unchanged. The following maps the 29 current-state
rows to proposed transaction domains; “target” does not mean implemented or
owner-approved. Writer-specific shared tables, lock requirements, version
impact, side effects and dependencies are detailed in
[`backend-consistency-foundation.md`](backend-consistency-foundation.md).

| IDs | Proposed transaction/materialization boundary | Current protection gap that remains |
| --- | --- | --- |
| W01-W05 | One canonical per-schedule-key materializer for GET, startup/scheduler, CLI, online create and offline create/claim. Unique session index arbitrates duplicate insert; week `FOR SHARE` only coordinates effective assignment with schedule save `FOR UPDATE`; alias is verified separately. | Multiple implementations, GET side effects, and `/api/duty/create` check/insert gap remain. No lease/fence/revision or reset-generation fencing. |
| W06-W14 | One session-scoped mutation transaction for online, offline and admin paths; helper writes join caller transaction. File changes in W07/W08/W11/W12 and deletion W13 use durable outbox lifecycle. | Existing routes are not all on one transaction; operation ledger only covers some offline writes. No writer has lease/fence/revision today. |
| W15-W17 | Lifecycle control row first, then week-scoped status/assignment transaction and separate hierarchy-scoped calendar transaction; shared week lock where scopes overlap. | Middleware/scheduler and schedule routes do not yet share one version/lock contract. |
| W18-W20 | Rules HTTP and CLI import share one ruleset transaction and version; startup repair is a gated idempotent deployment step. | CLI and startup can bypass route protocol; no rules revision. |
| W21-W25, W27 | Input-specific transactions lock week and affected session rows sorted; authoritative writes, audit, input versions and required session revisions are atomic. | Bonus/settings/timetable/exemption paths do not uniformly lock or version all affected state. |
| W26 | Build score projection from captured scoped input versions, then atomically publish only if still current; close/adjustment authority is separate. | Cache replacement and close/adjustments can partially commit; no freshness watermark. |
| W28 | Ticket/attachment SQL intent transaction plus independent file outbox. | Existing file writes/deletes cross SQL transaction; explicitly outside Duty lease scope for link-only mutations. |
| W29 | Versioned in-year deactivate/archive; approved annual purge removes old-year classes, dependent operational records and bytes after generation fence. | Purge policy is owner-approved; source scope mapping, stale-client fencing and file reconciliation are not implemented. |

All 29 writers remain **unprotected** by the proposed lease/fencing protocol.
W06 is only the strongest current transactional/idempotency base, not a
protected writer. GET behavior, in-year attachment retention, cache-close and
conflict semantics remain owner decisions. Annual old-year data/file purge is
owner-approved under SY-03/SY-09; see the lifecycle foundation and focused
materialization, scoring and outbox designs.

## School-Year Lifecycle Gate

Owner policy choices include complete old-year database/file purge under
SY-03/SY-09, resolving the annual boundary of SM-13/15. W01-W03 remain blocked
because checked-in source has no reset command/runbook, generation fence or
file reconciliation. `initDb()` upserts a fixed 2026-2027 hierarchy; classes
are globally name-unique and not year-scoped; alias/ledger rows cascade with
sessions. Implementation must reject stale generations before lookup and
prove zero old-year rows and bytes before seed.

Lifecycle targets and the G1 dependency are detailed in
[`school-year-lifecycle-architecture.md`](school-year-lifecycle-architecture.md).
Implementation sequencing and per-phase tests/DoD are in
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md).
Coverage must include every W01-W29 path, not only offline routes: each writer
must reject a closed generation at the authoritative transaction boundary,
and file mutations must enqueue durable lifecycle intents. Reset/seed cases
are in [`school-year-reset-test-plan.md`](school-year-reset-test-plan.md).
