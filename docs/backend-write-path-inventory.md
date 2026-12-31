# Backend Write-Path Inventory

## Scope And Method

This is a source-level inventory of production write paths that can affect
Duty sessions, violations, evidence, assignments, rule validation, attendance
exemptions, bonuses, competition scores or their supporting data. It follows
router mounts in `backend/server.js`, handlers into helpers, SQL statement
callers, scheduler/startup entry points and checked-in maintenance/QA scripts.
It records current behavior only; proposed protocol behavior is in
[`backend-protocol-coverage-matrix.md`](backend-protocol-coverage-matrix.md).

“Transaction” means one explicit transaction client/context covers the listed
DB statements, not merely that PostgreSQL executes each statement atomically.
`db.serialize()` queues statements in one AsyncLocalStorage context and pins
the BEGIN/COMMIT sequence to a pool client, but it does not add row locks.
“No row lock” means the audited path contains no explicit `FOR UPDATE` or
equivalent lock for that write set. PostgreSQL still takes ordinary tuple and
constraint locks as part of statements.

Mounted route prefixes verified in `backend/server.js`: `/api/duty`,
`/api/duty/offline`, `/api/schedule`, `/api/rules`, `/api/bonus`,
`/api/absence-evidences`, and `/api/system-settings`. Source line references
refer to the current checked-in tree at audit time.

## Call Graph Findings

### Session Creation

`ensureDailySessionsForDate` is defined independently in three places:

| Definition | Callers | Trigger and SQL |
| --- | --- | --- |
| `backend/modules/duty/routes.js:340` | `GET /api/duty/current` (2620), `/my/week` (2802), `/co_do/week/:weekId` (2882), `/ban_can_su/week` (5821), `/ban_can_su/week/:weekId` (5889), `/gvcn/week/:weekId` (6074) | Read-with-write side effect; each calls `INSERT INTO duty_sessions ... SELECT ... WHERE NOT EXISTS ... ON CONFLICT DO NOTHING` inside `BEGIN`/`COMMIT`. No explicit week/session row lock or ledger. `ban_can_su` has `/bancansu` aliases. |
| `backend/utils/dutyAutoCreate.js:36` | `runMidnightJob` (98), `startDutyAutoCreateScheduler` (110) | Startup repair plus local-midnight timeout and daily interval; fills missing sessions for all scheduled assignments in a non-Sunday, open week. Same insert/transaction, no explicit row lock. |
| `backend/utils/dutyBackfill.js:24` | `backfillDates` (98) | Manual CLI `node backend/utils/dutyBackfill.js <date...>`; same insert/transaction, skips future dates and Sundays. |

The scheduler starts once in each server process after `initDb()` at
`backend/server.js:99-100`; no distributed singleton/leader lock was found.
The one-minute scheduler interval also calls `syncAllWeekStatuses`. Multiple
Node replicas may therefore run the same create/status jobs; unique session
constraints make duplicate create attempts converge, but they do not create
lease ownership.

`POST /api/duty/create` has one production frontend caller:
`OfflineDutyRepository.createSession()` at
`frontend/src/offline/duty/repository.ts:201-208`, when offline mode is
disabled. It reads current schedule/session then posts with no operation ID.
QA callers exist in `backend/scripts/qa-api-smoke.js`,
`qa-duty-online.js`, and `qa-schedule-handover.js`. Its route checks existing
session then inserts without one encompassing transaction; the unique
week/date/red-class constraint is the last duplicate guard.

### Indirect Helpers And Background Paths

| Helper/function | Callers and writes | Current boundary / protocol impact |
| --- | --- | --- |
| `backend/utils/weekState.js:syncWeekStatus` | Duty/schedule route middleware and helpers; updates `schedule_weeks.status` when derived state changes. `syncAllWeekStatuses` updates every eligible week row. | Single update statement per helper call; no explicit lock, revision or ledger. It runs before many unrelated GET and write handlers, so a GET can write week state. |
| `backend/modules/duty/routes.js:ensureSignedSnapshot` | Co_do/admin violation edits and `ensureSignedSnapshotAsync`; computes violation/evidence hash and may update `duty_sessions.signed_snapshot_hash`. | Several separate callback queries; no encompassing transaction or explicit row lock. It is a lazy repair write. |
| `syncSignedStatusAfterChange` / async wrapper | Online violation/evidence edits; recomputes hash and may update `duty_sessions.status`/`signed_at`. | Runs after the primary mutation in separate statements and often after commit. No encompassing transaction/row lock. |
| `recordRevision` | Online co_do violation add/update/delete. Inserts `duty_revision_logs` after mutation/status helper. | One statement only; no operation ledger and not atomic with primary mutation. |
| `writeWeeklyScores` | `POST /api/duty/admin/week/:id/close`. Deletes/reinserts `weekly_scores`. | Uses `db.withTransaction` for cache replacement; week closing/status writes happen later in separate statements. No explicit row locks/ledger. |
| `writePeriodScores` | Month/semester/year close handlers. Replaces `month_scores`, `semester_scores`, or `year_scores`. | Uses `db.withTransaction` for cache replacement; summary `closed_at` update is separate. No explicit row locks/ledger. |
| `upsertPeriodSummary` | Month preview and some close workflows; creates/updates period membership/summary rows. | Single insert/upsert, no explicit transaction or lock. Some “preview” POST routes persist data. |
| `upsertAdjustment` / `deleteAdjustment` | Period adjustment routes for month/semester/year. Writes adjustment tables. | Single statements; bulk import paths use a transaction, bulk delete and single adjustments do not. No ledger/locks. |
| `reconcileWeeklyBonus` | Daily bonus apply/import, weekly bonus apply/reconcile handlers. Upserts/deletes `weekly_bonus` according to rules/settings. | A sequence of reads and a write; transaction depends on caller. Explicit transaction only on the route that wraps batch reconciliation. No row lock/ledger. |
| `clearGradebookData` | `DELETE /api/bonus/admin/week/:weekId` and `/grade/:grade`. Deletes daily/weekly bonuses and upload markers. | One `withTransaction`; no explicit locks, operation ledger or session revisions. |
| `recalculateWeekScores` | Absence admin review/delete; rebuilds `weekly_scores`. | Joins caller transaction when passed a transaction client; otherwise owns a transaction. Current callers pass their transaction client. No explicit locks. |
| `applyExemptionToClosedPeriodCaches` | Absence admin review/delete; updates closed month/semester/year score totals and ranks. | Uses supplied pool/client but does not acquire locks. Current callers pass the transaction client. Affected session set and revision are not recorded. |
| `SystemSettingService.update` | Admin `PUT /api/system-settings`; per-setting repository upsert and refresh. Settings include base score, bonus policy, gradebook binding, limited-edit categories and offline enablement. | Sequential individual upserts, not one transaction. No scoring-policy revision or ledger. |

No separate `node-cron`, queue consumer, message worker or other scheduled
package/caller was found by source search. The current recurring backend work
is in `dutyAutoCreate.js`; `dutyBackfill.js` is a manually invoked utility.
This conclusion is limited to checked-in repository source and deployment
configuration, not external job runners.

## Production Writer Inventory

Legend: **Direct** performs the table mutation itself; **Indirect** calls a
helper that performs it; **Read/write** has an HTTP read-shaped route with a
write side effect. Ledger “existing” means `duty_offline_operations`.

| ID / path and source | Trigger / class | Tables affected | Filesystem/object side effect | Current transaction / explicit locks | Ledger / current revision effect | Lease scope / authorization | Classification and protocol status |
| --- | --- | --- | --- | --- | --- | --- | --- |
| W01 `duty/routes.js:ensureDailySessionsForDate` and six callers listed above | HTTP GET; co_do, ban_can_su or gvcn | `duty_sessions` | None | Manual BEGIN/COMMIT via `db.serialize`; no explicit row locks | No ledger; no revision column | No lease; route role plus server schedule determines inserts | Read-with-write side effect; owner approved synchronous wait. No tombstone means GET can recreate a deleted key if schedule remains. |
| W02 `utils/dutyAutoCreate.js:runMidnightJob` | Startup repair, local-midnight scheduler, daily interval; internal | `duty_sessions`, reads `schedule_weeks`, assignment function, `week_closings` | None | Manual transaction; no row lock; multiple processes may run | No ledger/revision | No lease; internal server-derived schedule/class | Direct background writer; unique key is duplicate guard, no deletion-generation check. Must stop/reject during annual reset. |
| W03 `utils/dutyBackfill.js:backfillDates` | Manual maintenance CLI | `duty_sessions` | None | Manual transaction; no row lock | No ledger/revision | No lease; CLI args and DB schedule | Direct maintenance writer; owner requires reopen -> repair -> reclose for closed weeks. Can recreate a key while its week/assignment remains; no reset-generation check. |
| W04 `POST /api/duty/create` (`duty/routes.js:2688-2782`) | HTTP; authenticated co_do | `duty_sessions` | None | Several callback reads then insert; no encompassing transaction/explicit lock | No ledger/revision | No lease; `requireLogin`, co_do, server class/week/assignment | Direct writer; live caller confirmed in frontend repository; not enforceable until modern contract and transaction. |
| W05 `POST /api/duty/offline/sessions` and `/sessions/claim` (`offlineRoutes.js:397-504`) | HTTP; co_do offline client | `duty_sessions`, `duty_session_client_ids` | None | Explicit transaction; no `FOR UPDATE` in handler | No ledger/revision | No lease; global co_do/offline-enabled middleware and class-owned alias | Direct writer; needs atomic create/claim + lease; current session uniqueness/alias constraints only. |
| W06 offline violations add/update/delete (`offlineRoutes.js:506-622`) | HTTP queue replay; co_do | `duty_violations`, `duty_revision_logs`; may change session signed status | None | One explicit transaction per request; no explicit row locks | Ledger lookup/insert in same transaction; current replay scope ID+alias+type, no payload hash; no revision | Candidate lease per resolved session; co_do/offline-enabled, class alias, week/rule/category checks | Direct writer; ledger protection exists but stale/concurrent distinct operations are not serialized by protocol today. |
| W07 offline evidence upload/delete (`offlineRoutes.js:624-689`) | HTTP queue replay; co_do | `duty_evidence_images`, `duty_revision_logs`, ledger; may alter signed session status | Upload writes image before DB transaction and removes on caught failure; delete removes file after commit | DB transaction for row/log/ledger; no row lock; filesystem not transactional | Ledger exists, no payload hash/client attachment identity/revision | Candidate lease per session; co_do/offline setting, owner/week/limit checks | Direct writer with external side effects; cannot enforce/reconcile safely without staging/outbox. |
| W08 offline sign (`offlineRoutes.js:691-...`) | HTTP queue replay; co_do | `duty_signatures`, `duty_sessions.status/signed_at/signed_snapshot_hash`, revision log, ledger | Optional photo written before DB transaction; cleanup on caught error | Explicit DB transaction; no explicit session row lock | Ledger exists, no payload hash/current revision | Candidate lease per session; co_do/offline setting, ownership/week and signature validation | Direct writer; needs transaction/fencing and staged file lifecycle. |
| W09 online co_do violation add/delete/update (`duty/routes.js:3246-3508`) | HTTP; co_do (frontend, assistant and online path) | `duty_violations`, `duty_sessions` via signature helper, `duty_revision_logs` | None | Primary mutation and helpers are separate statements; no encompassing transaction or explicit row locks | No ledger/revision; add uses smart merge by rule/note/score, so retries may add quantity again | Candidate lease per session for coordinated co_do paths; role/class, week, rule/category checks | Direct + indirect writer; lease enforcement must include both primary and helper writes. |
| W10 online admin violation add/update/delete (`duty/routes.js:3411-3625`) | HTTP; admin | `duty_violations`, `duty_sessions` signed state, revision logs | None | Multi-statement callbacks; no encompassing transaction/explicit row locks | No ledger/revision | No device lease; admin role, week/rule checks | Privileged direct writer; must lock same session and increment revision or bypass queued revision. |
| W11 online evidence upload/delete (`duty/routes.js:3036-3208`) | HTTP; co_do | `duty_evidence_images`, revision logs, session signed state | Multer writes upload files before SQL; delete removes bytes after commit | Explicit transaction for main evidence row/log, then post-commit status/log updates; `FOR UPDATE` on session for upload and evidence/session for delete | No ledger/revision | Candidate lease per session; co_do and class/assignment ownership, week/limit | Direct writer; DB transaction does not cover post-commit helper/file work. |
| W12 co_do/admin sign (`duty/routes.js:3629-3749`, `4167-4255`) | HTTP; co_do with PIN or admin with password re-auth | `duty_signatures`, `duty_sessions`, revision logs | Optional signature photo via multer; admin path no photo | Callback sequences, no encompassing transaction or explicit row lock | No ledger/revision | Candidate session lease for co_do; admin privileged lock; existing role/PIN/password/week checks | Direct writer; duplicate signature/replay and partial failure possible. |
| W13 admin session delete (`duty/routes.js:5606-5738`) | HTTP; admin | `duty_sessions`; FK cascade to violations/signatures/revision logs/client aliases/ledger/evidence | Does not remove evidence/signature files in shown handler | Single delete statement, no explicit transaction/row lock | No ledger/revision; cascade destroys offline ledger rows | Admin privileged session lock/invalidate lease required | Direct destructive writer; current cascade can erase replay records while files may remain. |
| W14 signed-state/hash/log helpers (`duty/routes.js:2466-2548`, `recordRevision:5731`) | Indirect from W09-W12 and lazy repair | `duty_sessions`, `duty_revision_logs` | None | Separate callbacks; no lock and often outside caller transaction | No ledger/revision | Inherit caller auth, but helper itself has no ownership check | Indirect writer; must be folded into the caller's transaction. |
| W15 week status helper/middleware (`utils/weekState.js:syncWeekStatus`, `syncAllWeekStatuses`; `duty/routes.js:42`, `schedule/routes.js:20`) | HTTP middleware on all mounted Duty/schedule requests; scheduler minute interval | `schedule_weeks.status` | None | Single or bulk UPDATE; no explicit row lock/transaction across validation | No ledger; no session revision | Internal derived state; no direct user auth in helper | Read/write side effect and write gate; bypasses route-only inventory. |
| W16 schedule assignment/week routes (`schedule/routes.js:441-712`) | HTTP; admin | `schedule_weeks`, `schedule_assignments`, `schedule_assignment_versions` | None | create-week, update-week, delete-week, save use `withTransaction`; update/save lock week `FOR UPDATE`; create/delete transaction but row lock specifics differ | No ledger/revision | No session lease; admin plus week/month unlock and assignment validation | Direct schedule writer; affects create eligibility and week IDs. Must coordinate week version and all session materializers. |
| W17 school-year/semester/month hierarchy routes (`schedule/routes.js:772-1080`) | HTTP; admin | `school_years`, `semesters`, `months`, summary/adjustment/score key rewrites/deletes | None | Creates/simple updates mostly one statement; month update and month delete use transaction; no consistent explicit lock | No ledger/revision | No Duty lease; admin and period unlock checks | Direct schedule/competition writer; month rekey rewrites summary, adjustment, score keys. Must be inventoried as scoring-period input. |
| W18 rules route CRUD/import (`rules/routes.js:285-453`) | HTTP; admin | `rules` | Import workbook is in-memory base64; no server file effect | `/import` uses one `db.withTransaction`; create/update/status/delete are single statements; no explicit locks | No ledger/revision/version | No session lease; admin role and current validation/reference checks | Direct scoring/validation writer; import and rule toggles can race queued rule validation. |
| W19 startup rule/data repair (`utils/init.js:initDb`) | Startup after DB connection | DDL; `rules.rule_code`; `duty_revision_logs` actor/metadata backfill/delete; fixed default school-year hierarchy; other account/settings migrations | None | Many separate `pool.query` calls; no encompassing transaction shown | No ledger/revision | Internal startup, no request auth | Direct startup writer. `ensureDefaultTimeHierarchy` upserts 2026-2027/09-2026; it can recreate the fixed year after reset and is not reset-aware. |
| W20 rule import CLI (`scripts/import_rules.js`) | Manual maintenance script | Inserts `rules` rows | Reads `backend/sheets/ruleset2526.xlsx` | One insert per row, no transaction/lock | No ledger/version | CLI operator/process access | Direct maintenance writer and protocol bypass unless prohibited during enforcement. |
| W21 daily gradebook ZIP import (`bonus/routes.js:706-1110`) | HTTP; admin | `daily_bonus`, `weekly_bonus` via reconciliation, `bonus_uploads`; reads timetable entries | ZIP/XLSX bytes held in memory; no durable file write in shown path | One `withTransaction` covers batch daily bonuses, reconciliation calls and upload marker; no row locks | No ledger/revision | No session lease; admin, open week, grade/date/class validation and settings | Direct batch scoring writer; revisions for every affected session and score-version must be atomic. |
| W22 daily bonus apply (`bonus/routes.js:1407-1532`, `1858-1958`) | HTTP; admin route `/apply-day`; route named `/co_do/apply-day` is also guarded as admin in source | Inserts/deletes `daily_bonus`, reconciles `weekly_bonus`, one branch writes `duty_revision_logs` | None | Daily write and weekly reconcile/log are separate callbacks; no overall transaction/explicit lock | No ledger/revision | No session lease; admin guard, week/date/session checks | Direct/indirect score writer; session resolution and all version increments are incomplete. |
| W23 weekly bonus helpers/routes (`bonus/routes.js:86-197`, 1297-1395, 1647-1845) | HTTP; admin or co_do route as middleware actually specifies | `weekly_bonus`; gradebook clear also removes daily bonus/upload markers | None | Reconcile may be standalone statements or inside caller transaction; clear uses transaction; no locks | No ledger/revision | No session lease; role/week/config/eligibility validation | Direct/indirect competition writer. Weekly bonus affects period aggregate but is not part of current per-session sign query. |
| W24 timetable import/delete (`bonus/routes.js:547-656`) | HTTP; admin | `timetables`, `timetable_entries` | Parses base64 workbook in memory; no persistent file shown | Upload and delete each use transaction; no explicit lock | No ledger/revision | No session lease; admin role and parsed validation | Direct scoring-input writer: ZIP gradebook import consults timetable binding and setting. Needs timetable/scoring version, even though it does not edit sessions. |
| W25 absence evidence create/delete/review (`absence-evidences/routes.js:333-561`, `735-...`) | HTTP; GVCN/ban_can_su create/delete; admin review/delete | `absence_evidences`, `absence_evidence_files`, `absence_exemption_logs`; admin path updates weekly and closed-period score caches | Evidence files saved before transaction; delete removes after commit; review has no new file write | Explicit transaction per handler; evidence `FOR UPDATE`; review candidate Duty sessions/violations are not explicitly locked; cache helpers join transaction client | No operation ledger/revision | No session lease; class ownership for submit/delete; admin review authorization | Direct scoring writer for approved exemption and indirect cache writer. Must enumerate/lock all affected sessions in stable order. |
| W26 scoring cache/period routes (`duty/routes.js:writeWeeklyScores/writePeriodScores`, month/semester/year handlers) | HTTP; admin close/preview/adjust/import/reopen | `weekly_scores`, `month_scores`, `semester_scores`, `year_scores`, period summary/adjustment/closing tables | Excel data parsed in memory; exports generate response files only | Score replacement helpers use transactions; summary/close/reopen and most adjustment writes are separate; lock coverage inconsistent | No ledger/revision | No session lease; admin plus period/week closed checks | Direct competition/cache writers. Preview POSTs can persist summary metadata; close can partially commit scores before closed marker. |
| W27 system settings (`system-settings/routes.js:PUT /`, service/repository) | HTTP; admin | `system_settings`, including base_score, weekly bonus policy, diary schedule binding, limited edit categories, offline toggle | None | Sequential one-setting upserts; no transaction/lock | No ledger/revision | No Duty lease; admin role | Direct policy/scoring writer; in-memory `settingsCache` is refreshed in this process only, so replicas can observe different policy versions. |
| W28 support links/attachments (`absence-evidences/routes.js:POST /admin/:id/support-message`; `support/routes.js:POST /`, `POST /:id/messages`, `DELETE /:id`) | HTTP; admin, ticket creator/class roles | `support_tickets.linked_duty_session_id` or `linked_absence_evidence_id`, `support_messages`, `support_attachments`, notifications | Files are saved before SQL tx and removed on caught failure; ticket delete removes files after commit | Create/message/delete use explicit transaction; delete locks ticket `FOR UPDATE`; no Duty lease/revision or operation ledger | No operation ledger/revision | No Duty lease; ticket access/creator role/class validated; Duty link validated for complaint type; admin response links pending evidence | Adjacent attachment/reference writer, not a Duty session mutation. Include in file retention/orphan audit; no Duty lease unless it changes Duty/absence score state. |
| W29 class lifecycle (`classes/routes.js:POST /create`, `DELETE /:id`, `PATCH /:id/toggle`) | HTTP; admin | `classes`, accounts; names globally unique and not school-year scoped; FK cascade can delete sessions, aliases, ledger, evidence metadata and score rows | Excel update after DB commit; class/session delete does not remove duty/absence evidence or signature bytes in shown handlers | Create/delete use `withTransaction`; delete locks class `FOR UPDATE`, toggle is standalone update | No Duty operation ledger/revision; cascade removes dependent alias/ledger rows | Admin auth; delete checks schedule-assignment-version JSON history, but not every current reference/file | Owner approved in-year deactivate/archive; annual purge is a separate reset phase with no source/runbook. |

## Maintenance And QA Bypass Paths

| Source | Class | Direct writes and relevance | Guardrails observed |
| --- | --- | --- | --- |
| `backend/scripts/qa-duty-online.js` | Test/QA script | Creates classes/accounts/assignments, calls `/api/duty/create`, then exercises online violation/sign routes and reads logs. | Temporary fixtures and cleanup; writes outside route protocol during setup. |
| `backend/scripts/qa-duty-offline.js` | Test/QA script | Creates classes/accounts/assignments/settings, calls offline endpoints, and checks signature/ledger effects. | Restores setting and cleans records; fixture SQL bypasses app routes. |
| `backend/scripts/qa-schedule-handover.js` | Test/QA script | Directly creates/updates rules, classes, weeks, assignments, sessions, closings and calls schema twice plus online routes. | Explicit cleanup of created fixtures/files. Direct fixture writes do not represent a production writer but demonstrate potential harness bypass. |
| `backend/scripts/qa-api-smoke.js` | Test/QA script | Calls rule create/update/import and cleanup routes; no direct Duty SQL in the route harness itself. | QA-named rules and cleanup. |
| Other `backend/scripts/*` | Maintenance | Reset scripts update account credentials/PIN; seed scripts seed accounts/admin. QA scripts clean fixtures. No school-year reset or class seed command found; no direct Duty session/score writes found except `import_rules.js`. | Treat as privileged DB bypass. No production annual reset contract is represented in checked-in scripts. |
| `backend/utils/migrate_*` | Maintenance/schema | Foreign-key/index/schema or account field migrations. `migrate_daily_bonus_fk.js` changes constraints/indexes, not Duty business rows. | Run manually/startup per script; migration coordination required, but not a runtime lease writer. |

No other checked-in direct SQL writer for the listed Duty/scoring tables was
found after searching `backend/**/*.js`; this is not proof about operator SQL,
external scripts, deployment jobs or untracked code. PostgreSQL superusers and
other applications can always bypass route-level protocol unless credentials
and network access are constrained.

## Schema Anchors

Current schema has `duty_sessions` unique by `(week_id,date,red_class)` and
unique nullable primary `client_id`; `duty_session_client_ids.client_id` is
primary key and maps aliases to session; `duty_violations.client_id` is
unique; `duty_offline_operations.operation_id` is global primary key with
session alias/type/response but no request hash; `duty_evidence_images` has a
numeric ID and no client attachment UUID/lifecycle; signatures have no
per-session uniqueness; revision logs are audit rows but not a concurrency
revision. Evidence/signature file paths point outside DB transaction state.
These are the only DB constraints relied upon in the inventory; no lease or
session revision column exists.
Classes have globally unique names but no `school_year_id`; sessions join the
year hierarchy through week/month/semester. Alias and operation tables have no
year/generation field. The schema has no reset epoch, session tombstone or
evidence outbox.

## Consistency Foundation Crosswalk

The target transaction grouping for every production writer is specified in
[`backend-consistency-foundation.md`](backend-consistency-foundation.md).
This is a design overlay; the current-state rows above remain the evidence of
what is implemented today.

Owner policy now approves complete active-system purge of old-year operational
rows and managed files, with no queryable historical archive. Use
[`school-year-lifecycle-architecture.md`](school-year-lifecycle-architecture.md)
for the lifecycle boundary, [`year-end-reset-design.md`](year-end-reset-design.md)
for reset phases and table/file disposition, and
[`school-year-reset-test-plan.md`](school-year-reset-test-plan.md) for
recovery and isolation acceptance. See
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md)
for source ownership and phase dependencies. W01-W05 remain generation-unaware until
all direct, admin, background, scheduler and maintenance writers use the same
server-side lifecycle check.

| Target boundary | Writer IDs | Shared state / core strategy |
| --- | --- | --- |
| Canonical session materialization | W01-W05 | Per-key transaction; unique session index resolves duplicate create. Week `FOR SHARE` coordinates effective assignment reads with schedule save `FOR UPDATE`; no schedule-key advisory lock. Alias mapping is separately verified. GET, startup, scheduler, CLI, online and offline create converge here, but generation/tombstone fencing across annual reset is absent. |
| Session mutation transaction | W06-W14 | Week, session (and later lease/op ID) lock order; business mutation, signed-state/hash, revision, audit and ledger commit together. W07/W08/W11/W12 file bytes move through outbox. W13 needs approved archival/deletion semantics. |
| Week/schedule/calendar | W15-W17 | Week state and assignment updates are week-scoped and serialized; calendar rekeys are hierarchy-scoped transactions with explicit period versions. |
| Rule/policy inputs | W18-W20, W24, W27 | Rules CLI/API share ruleset transaction; rules, timetable and policy versions are scoped and published from committed DB state. |
| Bonus and exemption inputs | W21-W25 | Lock affected week/session sets in stable order; authoritative rows, affected session revisions, audit and input versions commit atomically. Evidence files use outbox. |
| Score projections and lifecycle | W26, W29 | Period caches publish only from a still-current captured input version. Class toggle/deletion is versioned lifecycle work; no implicit cascade policy is assumed. |
| Adjacent support attachments | W28 | Ticket transaction records attachment/reference intent; outbox reconciles bytes. Link-only support work is not a Duty lease mutation. |

Per-writer target lock, version impact, side effects and dependencies are
listed in the foundation table. All rows remain unprotected by lease/fence at
present; this crosswalk is not evidence of implemented coverage.
