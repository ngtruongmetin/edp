# Session Materialization Implementation Gates

## Status

Gates for W01-W05 and expansion to W06-W14. A gate is open only when every
check is verifiable by source review or a passing test. Owner purge policy and
associated queue/account/seed/downtime contracts are closed; deployment
configuration, source audit and implementation checks remain. No implementation is
authorized by this document.
Decision statuses are maintained in
[`session-materialization-decision-register.md`](session-materialization-decision-register.md).

The current unique session key index handles duplicate creation; do not add a
schedule-key advisory lock. Week `FOR SHARE` is only for coordinating an
effective-assignment read with schedule save's `FOR UPDATE`. Each key is
processed in a bounded transaction; there is no transaction spanning all
weeks, dates, writers or domains.

## Gate Summary

| Gate | Scope | Status | Why |
| --- | --- | --- | --- |
| G1 | Shared materializer W01-W03 (GET, startup, scheduler, backfill) | **BLOCKED** | Purge, queue, account rollover, seed/scoring and downtime policies are closed. Source has no lifecycle/generation fence or reset/file reconciliation; `initDb()` still seeds a fixed hierarchy. Full old-row/old-file zero checks and required PostgreSQL recovery tests have not run. |
| G2 | Integrate online W04 and offline W05 create/claim | **BLOCKED** | Alias policy is approved, but separate intent/receipt/materialization timestamp storage and mandatory generation validation are absent. Old requests must be rejected before lookup; compatibility and PostgreSQL tests remain. |
| G3 | Expand to session mutation writers W06-W14 | **BLOCKED** | Requires G2, owner-approved lease/revision/idempotency contracts, online/admin transaction unification, purge generation fence and evidence outbox implementation gate. |

## G1: W01-W03 Shared Materializer

### Required Decisions

- [x] Owner approved GET materialization (SM-05=A), waiting (SM-06=A), and
      returning an error on failure (SM-07=A). Exact HTTP status mapping is
      engineering work.
- [x] Owner approved reopen -> repair -> reclose for closed-week/historical
      repair (SM-10=C, SM-12=C).
- [x] Owner approved prospective deactivation: block new assignments while
      existing effective-date assignments remain eligible (SM-14=B).
- [x] Owner approved in-year session tombstone/archive and class
      deactivate/archive (SM-13=A*, SM-15=A*).
- [x] Owner approved complete purge of old-year operational DB rows and files,
      with no queryable in-app historical archive (SY-03/SY-09).
- [ ] Server generation high-water fence is checked before operation/alias/
      session lookup; old per-operation receipts and ledgers are purged.
- [ ] Reset final scans prove zero old-year operational DB rows and zero
      old-year managed-file bytes before `READY_FOR_SEED`.
- [ ] Fixed startup hierarchy has been removed from `initDb()` and server
      startup honors persisted `CLOSING`/`RESETTING`/`INITIALIZING` gates.
- [ ] Explicit year ownership and same-name class identity are migrated before
      a second year is seeded or stale requests can be rejected.
- [ ] Bounded reset recovery and file reconciliation pass the
      [reset test plan](school-year-reset-test-plan.md). Mandatory encrypted
      external backup and isolated restore verification pass using deployment
      configuration under SY-15.

### Source And Test Checks

- [ ] All six GET call sites, startup repair, midnight scheduler and CLI call
      one service; no duplicate `INSERT duty_sessions` implementation remains
      in those adapters.
- [ ] Each adapter retains its current input/date/role/closed/future/Sunday
      gates unless an approved policy explicitly changes them.
- [ ] Service resolves `week_id` and effective assignment server-side under a
      week `FOR SHARE` transaction when creating; schedule save's `FOR UPDATE`
      is proven to serialize against it.
- [ ] Service uses targeted session-key `ON CONFLICT DO NOTHING`, then reads
      the winner; no advisory lock is present and no existing row is updated.
- [ ] Service rejects null/malformed date before SQL; current schema date is
      nullable, so the unique index alone does not dedupe rows with NULL date.
- [ ] PostgreSQL integration tests pass for two GETs, two scheduler replicas,
      GET+scheduler, backfill+GET, unique conflict fallback, assignment save
      both lock orders, process rollback/retry and existing-session
      preservation.
- [ ] Tests pin fixed +07:00 date derivation and host-local midnight timer
      behavior, invalid backfill input, no-week and approved closed-week cases.
- [ ] Session/class deletion and deactivation race tests have explicit
      approved outcomes; no dangling DB references or untracked file cleanup
      is assumed.
- [ ] Reopen -> repair -> reclose is an observable resumable workflow. Current
      `week_closings` only stores mutable `closed_at`; test must cover failures
      after reopen and after score rebuild.
- [ ] Direct CLI repair refuses a closed week; after admin reopen, the scoped
      repair succeeds and the normal close path recomputes and closes scores.
- [ ] Reopened week state is interpreted consistently: scheduler currently
      treats any `week_closings` row as closed even when `closed_at` is NULL;
      repair remains explicitly date-scoped.
- [ ] Audit deployed DB and external runbook/source; prove every old-year
      operational table and managed storage root is included in the approved
      purge, with interruption recovery and stale-client cutoff.
- [ ] Reset/seed gate proves startup initialization cannot recreate the fixed
      prior-year hierarchy or expose mixed old/new runtime state.
- [ ] Test proves same-name class seed creates a new class identity after an
      approved purge without reusing identity sequences or joining old scores.
- [ ] Old offline alias/operation after reset is rejected on generation before
      lookup and cannot bind to a new session; old ledgers/receipts are purged.
- [ ] Reset cannot complete or allow seed before zero old-year DB rows and
      zero old-year managed files are verified.
- [ ] The adopted timestamp contract has additive storage for client intent,
      server receipt and materialization time; existing `session.created_at`
      is server materialization time and old-client payloads remain compatible.
- [ ] Observability records producer, key, created/existing/skipped/conflict
      counts and retry/failure without sensitive content.

### Exit

Open G1 only after the reset implementation/source gap and every source/test checkbox are
resolved and reviewed. W01-W03 may use per-key transactions or bounded chunks with a
documented partial-failure result. Startup/scheduler may run on multiple
replicas; a singleton job lock is optional optimization only.

## G2: W04-W05 Integration

### Required Decisions

- [x] Owner approved a second client adding its own alias to the same session;
      an established UUID mapping is never transferred (SM-01=B).
- [x] Owner approved distinct client intent and server-side timestamps
      (SM-08=C); schema/API representation remains blocked by source.
- [ ] Owner confirms old TypeScript clients and `/sessions/claim` remain
      compatible during rollout.
- [ ] Owner clarifies reset-time tombstone/alias/ledger retirement and how old
      clients are rejected before new-year aliases can be attached.

### Source And Test Checks

- [ ] `/api/duty/create` preserves `{success,existing,session_id}` and all
      approved status/error behavior while moving check/insert into service
      transaction.
- [ ] Offline create preserves `{success,session_id,session}`; claim preserves
      `{success,client_id,session_id}` unless owner explicitly approves an API
      change.
- [ ] `duty_session_client_ids.client_id` conflict is reread and validated;
      same target is idempotent and another target fails without mutation.
- [ ] `duty_sessions.client_id` unique conflicts are handled independently;
      no targeted session-key conflict clause is assumed to catch them.
- [ ] Client intent time is stored separately from server receipt and
      materialization time; client time never drives eligibility or
      authoritative `session.created_at`.
- [ ] Alias same-session, wrong-session, missing/unverifiable mapping,
      competing claims, stale/future client timestamp, and session delete race
      tests pass against PostgreSQL connections.
- [ ] New server session has draft status; resolve-existing preserves status,
      duty assignment snapshot, timestamps and child rows; aliases are the
      only separately committed state change in the create/claim transaction.
- [ ] Source review confirms session creation does not initialize evidence or
      signature placeholders and does not make client timestamp authoritative
      unless approved.

### Exit

Open G2 only after G1 is open, all alias/timestamp policies are approved, and
both old online and offline client contracts pass integration/contract tests.

## G3: Expansion To W06-W14

### Required Decisions And Dependencies

- [ ] Owner-approved lease TTL/acquire/renew/release and fence recovery from
      `sync-protocol-decision-register.md`.
- [ ] Owner-approved revision scope, stale conflict UX and admin invalidation
      behavior.
- [ ] Owner-approved operation hash/replay, signature uniqueness and failed
      queue-head policies.
- [x] Owner approved in-year session/class archive behavior and complete
      year-end purge of dependent operational rows/files (SM-13/SM-15,
      SY-03/SY-09). Generation fencing and cleanup implementation remain open.
- [ ] Additive schema and API work for durable lease/fence/revision/tombstone
      and attachment lifecycle/outbox is separately designed and approved.

### Source And Test Checks

- [ ] W06-W12 primary mutation, signed snapshot/status, audit, revision and
      operation receipt share one transaction-scoped domain service.
- [ ] Lock order lifecycle control -> week -> lease -> sorted session(s) ->
      generation-scoped operation ID -> revision
      -> mutation/receipt is followed by every online/offline/admin writer.
- [ ] W13 deletion cannot erase operation history or references before approved
      tombstone/outbox handling; no old writer bypasses the transaction.
- [ ] Evidence upload/delete/signature photo uses stable attachment identity
      and reconciliation; crash-point tests prove retries converge.
- [ ] PostgreSQL integration tests prove stale fence/revision rejection,
      same-ID replay, different-payload conflict and online/admin races.
- [ ] Source review covers all W06-W14 callers and proves no helper writes
      after commit outside the common transaction unless represented by outbox.

### Exit

Open G3 only after G2 is open, protocol decisions are owner-approved, additive
schema/API rollout and rollback are reviewed, and every W06-W14 writer has a
test/source coverage row. Do not expand by enabling only offline routes.

## Implementation Order

1. Apply the closed SY-02/03/09/10/12/13/15 contracts; audit deployed
   DB/runbook/storage state and close generation, file and startup-default gaps.
2. Baseline PostgreSQL contract tests and owner-confirmed adapter behavior.
3. Build shared service for W01-W03 with per-key transactions, unique-index
   arbitration and adapter-specific eligibility/response mapping.
4. Integrate W04 online create with same service and preserve response.
5. Integrate W05 create/claim after timestamp storage and stale-client policy;
   keep alias attach explicit
   and verify existing ownership in the same transaction.
6. Observe created/existing rates, unique conflicts, assignment mismatches,
   alias conflicts, GET failures and backfill results before W06-W14.
7. Implement W06-W14 only after G3 review; keep session operations,
   policy/scoring transactions and file outbox work in their own boundaries.

## Coverage Boundary

G1 checks W01-W03 only. G2 covers W04-W05. G3 covers W06-W14. W15-W29 remain
outside these gates and retain their own foundation requirements. Passing G1
does not imply lease/fence coverage or consistency of scoring, class lifecycle
or file side effects.
