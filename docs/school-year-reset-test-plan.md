# School-Year Reset And Bootstrap Test Plan

This plan specifies future verification. No tests were run in this design-only
milestone. Database cases require disposable PostgreSQL and controlled file
fixtures. Pass requires checking persisted state, not only the HTTP response.
Implementation ownership and phase sequencing are in the
[`school-year lifecycle implementation plan`](school-year-lifecycle-implementation-plan.md).

| ID | Setup | Action | Expected result | Layer | Pass/fail condition |
| --- | --- | --- | --- | --- | --- |
| R01 | Closed year, resolved server work, complete file inventory, encrypted external backup with successful isolated restore | Run preflight and reset | Report is exact target-year scope; all phases complete | PostgreSQL + service + backup integration | Counts reconcile; unrelated-year sentinel rows/files remain; backup evidence is valid |
| R02 | Stop reset before every phase commit | Restart and resume same operation ID | Resumes first incomplete phase | PostgreSQL + process restart | No duplicate effects; completed phase IDs unchanged |
| R03 | DB cleanup committed, outbox pending | Kill process before file delete, restart | Reconciler retries committed intents | PostgreSQL + filesystem | Reset remains incomplete until each required intent is verified terminal |
| R04 | Two administrators request reset simultaneously | Start both requests | One operation claim wins; other gets status/conflict | API + PostgreSQL concurrency | One operation and one purge execution |
| R05 | Queue contains pending operation | Start preflight/reset | Blocks or requires recorded explicit disposition | API/service | No queue item silently skipped; purge has not started |
| R06 | Operation syncing under live lease | Freeze year | Transaction drains/rolls back; stale lease is fenced | PostgreSQL concurrency | No post-cutoff commit; timeout remains resumable |
| R07 | Scheduler/materializer running during freeze | Freeze, then trigger scheduler/materializer | Server state check prevents old-year insert | Scheduler integration | No old session created after freeze acknowledgement |
| R08 | Crash after each bounded delete batch | Resume same operation | Cursor resumes idempotently in FK-safe order | PostgreSQL integration | Counts reconcile; no unresolved FK restriction is skipped |
| R09 | Seed old-year rows in every operational table, including text-key reports/caches, aliases and ledgers | Complete reset and run full scoped DB scan | No old-year operational row remains queryable in active EDP | PostgreSQL integration | Every in-scope old-year row count is zero; only declared platform-level rows remain |
| R10 | Seed old-year referenced and orphan files in every managed store | Complete reset and scan managed storage | No old-year file bytes remain | Filesystem integration | Ownership manifest reconciles to zero old-year bytes; no required outbox intent is pending/failed |
| R11 | Old operation IDs exist in old generation; new generation active | Submit old operations, including previously committed and uncommitted IDs | All old-generation requests are rejected before ID/alias/session lookup | API + PostgreSQL | No old operation is applied to any new-generation row |
| R12 | Backup path/config missing, key unavailable, corrupt backup or isolated restore mismatch | Attempt reset preflight | Purge cannot start; maintenance remains controlled and diagnostic is recorded | Reset service + backup integration | No purge batch commits until an encrypted external backup restores and validates |
| Q01 | Connected device has pending/retryable and permanently failed local operations | Enter scheduled maintenance sync/discard window | Each item syncs successfully or client records explicit discard before cutoff | Frontend + API contract | Server-visible active requests are drained; unresolved connected-client item blocks cutoff |
| Q02 | A device remains offline with local queue through cutoff | Complete reset, reconnect and submit old queue | Old generation receives stale error, local queue is quarantined/cleared, fresh bootstrap required | Browser + Node/Rust contract | No stale operation reaches alias/session/operation lookup or mutates new year |
| Q03 | Server-side operation/lease state is syncing or unknown at preflight | Attempt cutoff/reset | Drain waits; unknown server outcome blocks reset | PostgreSQL concurrency | No purge begins while a server-side mutation or lease is unresolved |
| O01 | Client has old generation; new year is active | Submit old operation | Rejected before new-year lookup/mutation | API + DB | No new-year row changes; stable closed-generation response |
| O02 | Operation committed before reset; response lost | Retry after reset | `GENERATION_CLOSED` returned before operation lookup; no replay occurs | API + PostgreSQL | Original old-year effect is purged; no new-year effect is created; old receipt is absent |
| O03 | Operation was never committed before cutoff | Retry after reset | Rejected as closed generation | API + PostgreSQL | No mutation or new alias |
| O04 | Reuse an old operation ID with changed payload and old generation | Submit after reset | `GENERATION_CLOSED` returned before payload/ID lookup | API contract | No mutation; old receipt is absent |
| O05 | Old alias refers to deleted session | Create/claim with alias and old generation | Generation high-water fence rejects before alias lookup; alias never rebinds | API + PostgreSQL | New-year session unaffected |
| O06 | Client remains offline beyond support window | Reconnect after reset | Client quarantines/exports queue; cannot retag it | Node/Rust contract | Implementations preserve queue and agree on rejection |
| O07 | Old operation envelope has an old signed generation capability | Change the unsigned generation field to current and submit | Signature/claim mismatch is rejected before identity lookup | API contract | No old operation reaches new-year mutation; local queue remains quarantined |
| O08 | Legacy client submits mutation with no generation capability | Submit after enforcement cohort activates | `GENERATION_REQUIRED` and rebootstrap response; no mutation | API compatibility | No legacy writer bypasses the backend fence |
| S01 | Reset is READY_FOR_SEED; valid manifest | Run first seed batch | Creates hierarchy/classes/assignments/settings then validates | Seed service + PostgreSQL | Counts match; ACTIVE set only at final commit |
| S02 | Completed batch and same manifest exist | Rerun same batch | Reuses IDs and reports existing rows | PostgreSQL integration | No duplicate rows; created count zero |
| S03 | Stop seed after each phase | Resume with same batch ID | Reuses completed rows and finishes remaining phases | PostgreSQL + restart | No duplicates; post-seed validation passes |
| S04 | Two seed requests race | Submit same and different batch IDs | Same batch replays; different manifest conflicts | PostgreSQL concurrency | Exactly one coherent active manifest |
| S05 | Old-year class named `10A1` exists before reset | Purge then seed a new-year class named `10A1` | New class identity is created and old identity is absent | PostgreSQL integration | New ID differs from old ID; old class row and links are gone; sequence was not reset |
| S06 | New target year is 2027-2028; old default absent | Start application | Startup does not recreate 2026-2027/09-2026 | Startup integration | Only explicitly selected year is served |
| S07 | Lifecycle is INITIALIZING during restart | Start server and scheduler | Writers/scheduler stay gated; seed resumes | Startup integration | No mixed-year writes before completion |
| S08 | Platform accounts/admins/global rules/settings/passkeys exist; old account class links and year-specific settings exist | Reset then seed new year | Account identities/credentials and global config stay available; old links/settings are cleared or reinitialized under approved seed policy | PostgreSQL + API | Account rows remain with no old class FK; platform sentinels remain; no old-year operational links remain |
| S09 | Seed manifest has unapproved/missing scoring snapshot, invalid digest or duplicate roster mapping | Validate/start seed | Seed remains `INITIALIZING`; no active year is exposed | Seed service + PostgreSQL | `ACTIVE` transition is absent until versioned scoring snapshot and roster mappings pass |
| S10 | New-year roster maps teacher/GVCN/student identities; some accounts are unused | Apply account mapping | Only explicit roster/assignment mappings attach to new class IDs; unused accounts are disabled, identities remain | Seed + account API | No name-based old class match, no credential reset, no old class FK |
| F01 | Committed metadata removal leaves owned bytes | Reconcile outbox | Deletes only verified target-owned file; retry is idempotent | PostgreSQL + filesystem | Intent terminal, bytes absent, unrelated files intact |
| F02 | File metadata exists but physical file is missing at preflight | Run reset | Missing-byte discrepancy is recorded; metadata/outbox is reconciled to verified absent state | Filesystem integration | Reset remains incomplete until the discrepancy has a terminal verified result |
| F03 | DB rolls back after file staging | Reconcile stage | No referenced file removed; stale stage is identity-accounted | PostgreSQL + filesystem | Referenced bytes remain; stage is eventually resolved |
| F04 | Upload/download handle active at freeze | Start reset | Waits or expires handle under policy | API + filesystem concurrency | No post-cutoff attach and no reader loses active bytes |
| I01 | Old-year score/assignment/cache sentinels exist | Seed new year and query reports | New calculations use only new-year inputs | PostgreSQL + API | No old session/class/period contribution |
| I02 | Old week/session rows are purged | Run GET, scheduler and backfill | No old session is recreated | PostgreSQL integration | Zero closed-generation sessions after all attempts |
| I03 | Old class row is purged; same display name is seeded with a new ID | Query schedule and duty bootstrap | New ID/generation resolve only the new assignment | API contract | Old class identity is absent and no class-name-only old assignment leaks |
| I04 | Reset is between DB purge and file verification | Request reset status/seed start | Reset is not complete and seed cannot start | API + PostgreSQL + filesystem | No READY_FOR_SEED/ACTIVE transition before both zero-row and zero-file checks pass |

## Required Assertions

- Compare deployed PostgreSQL catalog constraints with checked-in schema.
- Prove incomplete reset operation state resumes across restart, completed
  old-year operation ledgers/receipts are purged, and the platform generation
  high-water mark survives.
- Test cutoff and lock order across schedule save/materialization and
  class/session delete races.
- Include reports, scoring caches, support links, absence restrictions, audit
  records and all file stores in scope reconciliation.
- Contract-test legacy Node and Rust `edp-core`, `edp-application`, `edp-sync`,
  `edp-api`, WASM, GPUI and future mobile clients.
- Combine generation mismatch with payload hash, idempotent replay and lease/
  fence validation.

## Readiness Gate

G1 remains blocked until owner decisions in
[`school-year-lifecycle-decision-register.md`](school-year-lifecycle-decision-register.md)
are resolved, schema/API and rollout are approved, the reset runbook exists,
and PostgreSQL recovery/concurrency cases pass. This document does not run or
authorize tests.
