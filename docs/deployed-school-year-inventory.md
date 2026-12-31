# Deployed School-Year Inventory

## Evidence And Gate

The workspace-local Docker Compose instance was observed read-only on 2026-12-28. It is not identified as the production deployment. There is no production DB connection detail, SSH access, or external job/queue configuration in the repository or current context. The production inventory remains **UNVERIFIED**. Continue verification against local/staging Compose `edp`, and keep G1 **BLOCKED** until deployment-specific evidence is supplied. `backend/scripts/inventory_school_year_deployment.js` inventories the configured PostgreSQL endpoint and `backend/assets`; operators must run it against each deployment target and separately inspect external volumes, cron/scheduler configuration, and direct DB writers.

Observed local catalog: 46 public tables, 54 foreign keys, and 93 indexes. The only configured backend file mount in this Compose project is `./backend/assets:/app/assets`; it contains 1,318 files (284,758,626 bytes) in the current inventory run. This is a snapshot of the workspace, not a production storage inventory. No `cron.job` catalog was found through the checked local database. The checked-in writer inventory lists W01-W29 and maintenance/QA paths but explicitly cannot establish external writers.

**G1: BLOCKED.** Production identity, production catalog comparison, external storage, deployment jobs/queues, full deployed writer coverage, and row/file ownership reconciliation remain unverified. No ownership-dependent backfill, enforcement cutover, or destructive operation is authorized by this inventory.

## Ownership Mapping

Ownership below describes the intended source of truth inferred from current schema and code. `Year-bound` means a path to one school year exists; it does not mean row-level ownership has been validated. `Mixed/unverified` cannot be assigned safely without data inspection and mapping evidence.

| Tables/entities | Ownership | Cross-year references / evidence |
| --- | --- | --- |
| `school_years`, `semesters`, `months`, `schedule_weeks`, `week_closings` | Year-bound hierarchy, through semester -> school year | Structural FK path; weeks point to months. Existing rows still need validation. |
| `schedule_assignments`, `schedule_assignment_versions` | Year-bound through `week_id` | Assignment class names and JSON snapshots refer to global class identities; JSON historical names can outlive current assignment rows. |
| `duty_sessions`, `duty_violations`, `duty_signatures`, `duty_revision_logs`, `duty_session_client_ids`, `duty_offline_operations`, `duty_evidence_images`, `duty_ai_chat_histories` | Year-bound through session -> week -> month -> semester -> year | Child records inherit session ownership. File paths are external bytes and must be inventoried independently. |
| `absence_evidences`, `absence_evidence_files`, `absence_exemption_logs` | Mixed/unverified; evidence references class/week, exemption log references session/violation/evidence | Multiple ownership paths must agree; attachments need storage reconciliation. |
| `daily_bonus`, `weekly_bonus`, `weekly_scores`, `bonus_uploads`, `gvcn_ai_weekly_reports` | Year-bound through week where present | Class-name links are global; report rows may also carry direct class identity. Validate both paths. |
| `month_scores`, `month_adjustments`, `month_summaries` | Mixed/text-period ownership | `month_key` is text and must resolve to actual month/year. Class references do not themselves scope year. |
| `semester_scores`, `semester_adjustments`, `semester_summaries` | Mixed/text-period ownership | Text semester keys and JSON/text month-key lists require validated hierarchy mapping. |
| `year_scores`, `year_adjustments`, `year_summaries` | Mixed/text-period ownership | `year_key` is text; map to immutable school-year identity before any ownership-sensitive change. |
| `classes`, `accounts` | Shared/platform identity plus mutable roster link | Classes have global names and no year FK. Account credentials are platform identity; `class_id` is a current roster mapping and currently cascades on class deletion. |
| `rules`, `system_settings`, `admins`, `user_passkeys`, `session`, `ai_settings` | Shared platform configuration/identity | May affect all years; no per-year ownership boundary established. |
| `timetables`, `timetable_entries` | Mixed/unverified scoring input | Timetable is not directly year-scoped; entries reference global class names. |
| `support_tickets`, `support_messages`, `support_attachments`, `support_notifications` | Mixed/unverified | Tickets may reference year-bound duty/absence/week rows, or only a class/shared platform entity. Files need storage reconciliation. |

## Unverified Before G1

- Production database target and its exact table, constraint, index, and extension inventory compared with this source schema.
- Production data ownership validation for mixed/text-key tables, global class references, support tickets, absence records, and all JSON snapshots.
- Every production file root, volume, object store, symlink, orphan/shared file, and DB-to-file mapping. The local command sees only `backend/assets` on its configured host.
- Deployment cron, scheduler, queue/worker, replica, and operator script inventory, including workers outside this repository.
- Whether W01-W29 and every direct DB writer in the checked-in inventory match deployed code and runtime configuration.
- Encrypted backup configuration and successful isolated restore evidence required by the plan before any future purge.

## Phase 2 Writer Priority

Priority group wired in the current source change:

| Writer | Fence path |
| --- | --- |
| `backend/modules/duty/routes.js` | Request context; fenced `db` transactions/standalone writes and request-scoped `pool.query` writes; explicit fence in direct pool transactions. |
| `backend/modules/duty/offlineRoutes.js` | Offline transaction wrapper checks generation before alias/session/operation lookups; existing offline operation ledger remains in the same transaction. |
| `backend/modules/classes/routes.js` | Request context plus fenced `db` transactions/standalone writes and request-scoped `pool.query` writes. |
| `backend/modules/schedule/routes.js` | Request context plus fenced `db` transactions/standalone writes and request-scoped `pool.query` writes. |
| `backend/utils/dutyAutoCreate.js`, `backend/utils/dutyBackfill.js` | Derive active year/generation while holding lifecycle `FOR SHARE`; lock the target week `FOR SHARE` before materializing sessions. |

G1 is independent of this source-level priority list and remains blocked by the production inventory gaps above.

The five secondary module groups are now wired. Remaining bypass paths include startup `initDb()`, `scripts/import_rules.js`, auth/account writers, and other maintenance/direct DB scripts; each needs a later explicit coverage pass before enforcement can be considered complete.

## Phase 2 Coverage Snapshot

| Writer IDs | Status | Source group |
| --- | --- | --- |
| W01-W03 | Wired | Duty materializer, auto-create scheduler, and backfill use request/current-generation transaction fences. |
| W04-W14 | Wired | Online and offline Duty routes use request-scoped fences; offline retries use generation-scoped response ledger. |
| W15-W18 | Wired | Week status, schedule hierarchy/assignment, and rule routes use request/current-generation fences. |
| W19 | Unfenced | Startup `initDb()` and its legacy repairs still write outside a generation transaction. |
| W20 | Unfenced | `scripts/import_rules.js` remains a direct maintenance writer. |
| W21-W24 | Wired | Bonus/timetable routes use request-scoped fences. |
| W25 | Wired | Absence evidence routes use request-scoped fences; direct DB transactions begin with the generation check. |
| W26-W27 | Wired | Duty score/period routes and system settings use request-scoped fences. |
| W28 | Wired | Support routes use request-scoped fences; direct DB transactions begin with the generation check. |
| W29 | Wired | Class routes use request-scoped fences. |

Coverage means lifecycle generation validation is in the transaction before route SQL mutations. It does not mean every domain row uses the complete plan lock order. Existing Duty offline handlers can resolve an operation or alias before acquiring week/class/session locks, evidence and support paths lock their owning record without consistently locking week/class first, and bonus/scoring mutations do not all lock affected weeks in sorted order. No lease lock is currently implemented. These remain Phase 2 concurrency gaps.

The existing `qa-api-smoke.js`, `qa-duty-online.js`, and `qa-duty-offline.js` clients now read an ACTIVE lifecycle envelope and send year/generation headers. The two Duty QA scripts were invoked locally and both exited before fixture creation with `QA requires ACTIVE school-year lifecycle; current state is UNINITIALIZED`. `qa-api-smoke.js` was not started because it launches `server.js`, whose existing startup path runs unrelated legacy DDL/repairs. Production clients outside these QA scripts still need the generation contract before enforcement can be enabled.

Fence verification commands: `npm run test:lifecycle-fence` passed 6/6 contract tests; `npm run test:lifecycle-fence:pg` passed 1/1 against local Compose PostgreSQL. The PG test creates and drops only a uniquely named temporary schema and uses separate pooled connections for mutation/cutoff and duplicate retries. The local durable lifecycle singleton was not changed by the test.
