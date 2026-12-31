# Sync Route Contracts

## Scope And Evidence

Node remains the API authority. This is a proposal only. Route names below are
mounted from `backend/server.js`: `/api/duty/offline`, `/api/duty`,
`/api/schedule`, `/api/rules`, and `/api/absence-evidences`. The inventory
follows route handlers and their SQL, not route names alone. See source line
references in the tables. Existing request/response behavior must remain for
legacy clients outside a lease-required cohort.

### Existing Route Inventory

Mutation/read behavior verified in source:

| Current method/path | Persisted effect / source evidence | Lease / revision proposal | Ledger and transaction today |
| --- | --- | --- | --- |
| `GET /api/duty/offline/manifest`, `/bootstrap` | Read snapshot built from session, rules, schedule and evidence. `offlineRoutes.js:329-348`. | No lease; add revision/version fields additively. | No ledger; read only. |
| `POST /api/duty/offline/operations/status` | Reads ledger responses and known aliases. `offlineRoutes.js:350-395`. | No lease; return per-session revision and attachment lifecycle receipts additively. | Ledger read; no transaction. |
| `POST /api/duty/offline/sessions` | Creates/resolves `duty_sessions`, sets primary `client_id`, inserts alias after schedule/week checks. `offlineRoutes.js:397-477`. | Atomic create + acquire lease; create path is special because session ID starts absent. | Explicit PostgreSQL transaction; schedule uniqueness and alias UUID; no operation ledger. |
| `POST /api/duty/offline/sessions/claim` | Adds alias and may set session primary `client_id`. `offlineRoutes.js:479-504`. | New clients supply installation ID and acquire lease atomically; legacy behavior stays until enforcement. | Explicit transaction; no ledger. |
| `GET /api/duty/current`, `GET /api/duty/my/week`, `GET /api/duty/co_do/week/:weekId`, `GET /api/duty/ban_can_su/week`, `GET /api/duty/ban_can_su/week/:weekId`, `GET /api/duty/gvcn/week/:weekId` (plus `/bancansu` aliases) | Read handlers call `ensureDailySessionsForDate`, which inserts missing `duty_sessions` for every schedule assignment. Helper is `duty/routes.js:340-377`; calls at lines 2620, 2802, 2882, 5821, 5889, 6074. | These GETs must retain read response compatibility but their hidden creation side effect must use the same week + schedule-key lock/unique constraint as create. No per-device lease required for server materialization; a later client claim/create acquires it. Mark `created` session revision 0. | No operation ledger; helper has a DB transaction (`BEGIN`/insert/`COMMIT`) but no explicit week row lock in current code. |
| `POST /api/duty/offline/sessions/:clientId/violations` | Inserts violation and edit log; rule score snapshot. `offlineRoutes.js:506-538`. | Lease + required revision in enforced cohort; increment revision. | Ledger in same explicit transaction; violation client UUID unique. |
| `POST /api/duty/offline/sessions/:clientId/violations/update` | Updates violation fields and edit log. `offlineRoutes.js:578-622`. | Lease + expected revision; increment. | Ledger in same explicit transaction. |
| `POST /api/duty/offline/sessions/:clientId/violations/delete` | Deletes violation and edit log. `offlineRoutes.js:540-577`. | Lease + expected revision; increment. | Ledger in same explicit transaction. |
| `POST /api/duty/offline/sessions/:clientId/evidences` | Writes file, inserts evidence row, edit log. `offlineRoutes.js:624-665`. | Lease + expected revision; increment. | Ledger and row in DB transaction; file write occurs before transaction and cleanup is best-effort on failure. |
| `POST /api/duty/offline/sessions/:clientId/evidences/delete` | Deletes row, logs, then removes file after commit. `offlineRoutes.js:667-689`. | Lease + expected revision; increment. | Ledger in DB transaction; filesystem delete outside transaction. |
| `POST /api/duty/offline/sessions/:clientId/sign` | Inserts signature, updates session status/snapshot hash, logs. `offlineRoutes.js:691-...`. | Lease + expected revision; increment. | Ledger and writes in DB transaction; optional signature file is written before transaction. |
| `POST /api/duty/create` | Creates today's scheduled Duty session. `duty/routes.js:2688-2782`. | Lease-aware clients acquire as part of create; session ID uniqueness and schedule lock. | Callback sequence, no surrounding transaction and no operation ledger; pre-read then insert race is possible. |
| `POST /api/duty/violation` | Adds or smart-merges violation by rule/note/score. `duty/routes.js:3246-3350`. | Lease + revision for leased client; revision increment. | No ledger; multiple DB callbacks and audit after mutation, no transaction spanning all effects. Repeated request can add quantity twice. |
| `DELETE /api/duty/violation/:id` | Deletes violation and later logs/reconciles signature. `duty/routes.js:3354-3407`. | Lease + revision for leased client; increment. | No ledger; multiple callbacks, no encompassing transaction. |
| `POST /api/duty/admin/violation` | Admin inserts a violation using active rule. `duty/routes.js:3411-3469`. | Privileged mutation locks session and increments revision; no device lease token. | No ledger; callback sequence, no encompassing transaction. |
| `PUT /api/duty/violation/:id` | Co_do updates violation and logs. `duty/routes.js:3471-3508`. | Lease + revision for leased client; increment. | No ledger; mutation and later signature/log work are separate operations. |
| `PUT /api/duty/admin/violation/:id` | Admin updates violation. `duty/routes.js:3512-3571`. | Privileged lock + revision increment. | No ledger or encompassing transaction. |
| `DELETE /api/duty/admin/violation/:id` | Admin deletes violation. `duty/routes.js:3575-3625`. | Privileged lock + revision increment. | No ledger or encompassing transaction. |
| `POST /api/duty/sign` | PIN-protected signature with optional file and session status update. `duty/routes.js:3629-3749`. | Lease + expected revision for coordinated client; increment. | No operation ledger. File upload middleware may write before handler; status/signature/log are callback operations without one transaction. |
| `POST /api/duty/session/:id/evidences` | Inserts one or more evidence rows and edit log. `duty/routes.js:3036-3144`. | Lease + revision for a coordinated co_do client; increment. | Explicit transaction; files are written by upload middleware outside transaction and removed best effort on failure. |
| `DELETE /api/duty/evidence/:id` | Deletes evidence row, logs, then removes file. `duty/routes.js:3145-3208`. | Lease + revision for coordinated co_do client; increment. | Explicit transaction for DB; file removal after commit. |
| `POST /api/duty/admin/session/:id/sign` | Admin password re-auth, inserts signature, updates status/hash/log. `duty/routes.js:4167-4255`. | Privileged session lock + revision increment. | No ledger; serialized callback calls, no DB transaction. |
| `DELETE /api/duty/admin/session/:id` | Deletes session; FK cascade removes violations/signatures/logs/aliases. `duty/routes.js:5606-5738`. | Admin lock/invalidate lease, increment is moot after deletion; reject/expire active lease and preserve stale-fence tombstone outside deleted session row. | No ledger; one delete plus cascade, no explicit transaction. |
| `POST /api/schedule/save` | Adds versioned schedule assignment effective date; checks no future session. `schedule/routes.js:656-712`. | No session lease. Serialize schedule version under week lock; new session create reads it. Increment separate week assignment revision. | `withTransaction`, locks week row `FOR UPDATE`; no operation ledger. |
| `POST /api/schedule/update-week`, `POST /api/schedule/create-week`, `DELETE /api/schedule/week/:id` | Change week dates/create/delete; delete may cascade Duty sessions. `schedule/routes.js:441-655`. | No lease for schedule metadata itself. Week/session deletion must serialize with lease acquisition and invalidate existing lease safely. Separate schedule revision. | All three use `withTransaction`; update-week, save and delete explicitly lock the week row; create-week is transactional but inserts a new row and copies previous assignments without an existing-week lock. |
| `POST /api/duty/admin/week/:id/close`, `POST /api/duty/admin/week/:id/reopen` | Changes week close/edit state used by Duty write validation. `duty/routes.js:3966-4031`. | No device lease and no session revision for state-only change. Lock week first; concurrent session writes recheck closure under same week lock. Increment a week write-state revision if exposed to clients. | No operation ledger; route uses helper/callback behavior that must be transaction-audited. |
| `POST /api/rules/create`, `PATCH /api/rules/:id`, `DELETE /api/rules/:id`, `PATCH /api/rules/:id/status`, `POST /api/rules/import` | Changes active rules/score deltas used by writes and scoring. `rules/routes.js:285-453`. | No per-session lease. Add `rules_revision` and include in bootstrap/expected precondition for operations whose validation/scoring depends on it; preserve score snapshots. | No ledger. `/import` uses one `db.withTransaction`; other writes are single statements. No explicit row lock/version. |
| `POST /api/bonus/apply-day`, `POST /api/bonus/co_do/apply-day` | Upserts/deletes `daily_bonus`; session detail and offline sign read these points. `bonus/routes.js:1407-1532`, `1858-...`. | No Duty client lease; privileged scoring write locks week/session identity and increments the affected session revision plus week score revision. | No operation ledger; `db` callback sequence and weekly bonus reconciliation are separate. |
| `POST /api/bonus/admin/upload-zip` | Batch parses gradebook files and upserts/deletes `daily_bonus` for multiple dates/classes, then reconciles weekly bonuses. `bonus/routes.js:706-1110`, SQL around 1026/1046. | No lease. Resolve all affected persisted sessions and lock sorted; increment their revisions and week score revision atomically with all bonus effects. | No operation ledger; one `withTransaction` covers batch mutations, weekly reconciliation and upload marker. ZIP/XLSX parsed in memory; no persisted source file in shown handler. |
| `POST /api/bonus/co_do/apply-week-30`, `POST /api/bonus/apply-week`, `POST /api/bonus/admin/week/:weekId/class/:className/apply-weekly-bonus`, `POST /api/bonus/admin/week/:weekId/reconcile-weekly-bonuses` | Mutates/reconciles `weekly_bonus`, not `duty_sessions` or `daily_bonus`. | No session lease/revision; use week scoring revision if cached aggregate summaries are revisioned. | No operation ledger; route-specific transaction, `reconcileWeeklyBonus` may use its own transaction. |
| `DELETE /api/bonus/admin/week/:weekId`, `DELETE /api/bonus/admin/week/:weekId/grade/:grade` | Clears gradebook data and related weekly bonuses; source comment says Duty sessions, violations, signatures and timetables are preserved. | No lease; lock week and increment week score revision. If deletion changes daily bonuses for sessions, increment affected session revisions. | `clearGradebookData` uses a transaction; exact row range by grade is route-specific. |
| `POST /api/absence-evidences/` | Creates absence evidence and files. `absence-evidences/routes.js:333-418`. | No Duty lease; no Duty row mutation. | DB transaction; files written before transaction and removed on failure. |
| `DELETE /api/absence-evidences/:id` | Deletes pending/rejected absence evidence and its files. `absence-evidences/routes.js:420-481`. | No Duty lease; approved exemption cannot be deleted by this route. | DB transaction; file removal after commit. |
| `POST /api/absence-evidences/admin/:id/review` | Approve/reject/reopen evidence; approval inserts `absence_exemption_logs` against one or more Duty violations and recalculates caches. `absence-evidences/routes.js:735-...`. | No device lease token. Lock all affected duty sessions in ascending ID order and increment their revision when exemption effect changes. | Explicit transaction, locks evidence `FOR UPDATE`; candidate session/violation rows are not explicitly locked in shown query. |
| `DELETE /api/absence-evidences/admin/:id` | Deletes evidence and exemption logs; recalculates week/period caches. `absence-evidences/routes.js:482-563`. | Lock all affected sessions in ascending ID order and increment their revisions. | Explicit transaction; files removed after commit. |
| `POST /api/absence-evidences/admin/:id/support-message` | Creates/reuses a support ticket linked to pending absence evidence and inserts message/notification. `absence-evidences/routes.js:641-733`. | No Duty lease/revision: inspected handler does not change evidence decision, exemption logs or Duty rows. Preserve ticket/evidence authorization. | Explicit transaction; locks evidence and existing ticket when found; no operation ledger. |
| `POST /api/support/`, `POST /api/support/:id/messages`, `DELETE /api/support/:id` | Writes ticket/message/attachment references; tickets can link to Duty session or absence evidence. `support/routes.js:372-...`, `481-...`, `536-...`. | No Duty lease/revision when reference remains read-only. Include in separate attachment retention/reconciliation. | Explicit DB transactions; ticket delete locks ticket `FOR UPDATE`; files saved before or removed after SQL transaction. |

The session status/signature helper `syncSignedStatusAfterChange` and the
callback compatibility `db` wrapper can issue additional reads/writes after a
route's primary statement. These must be audited/migrated into the target
transaction before the route is lease-enforced. There is no general
`cancel`/`supersede` API today: cancellation/coalescing exists in the local
TypeScript repository and is not a backend route. The current status endpoint
does not report arbitrary evidence objects.

Support attachments are a separate storage/reference domain. Inspected
handlers link tickets to Duty/absence evidence but do not mutate Duty scoring
or session rows. They remain in the filesystem cleanup inventory without
entering the Duty lease scope.

### Additional Scoring, Schedule And Policy Writers

These are not all per-session writes, but can change data used to authorize,
create, score or report a Duty session and must be covered by the write-path
specification:

| Current method/path or caller | Persisted effect and evidence | Current boundary |
| --- | --- | --- |
| `POST /api/duty/admin/month/preview`, `/admin/semester/preview`, `/admin/year/preview` | Calls `upsertPeriodSummary` and persists membership/updated timestamp even when named preview. `duty/routes.js:4319-4368`, `4928-5008`, `5322-5400`. | Single upsert after reads; no ledger or explicit period lock. |
| `POST /api/duty/admin/week/:id/close` and `/reopen` | Writes/replaces `weekly_scores`, `week_closings`, and `schedule_weeks.status`. `duty/routes.js:3966-4031`. | Weekly score replacement is transactional; closing/status writes follow separately. Reopen performs separate updates, no encompassing transaction. |
| Month/semester/year adjustment and close/reopen routes | `POST/DELETE /api/duty/admin/{month,semester,year}/adjustment`, dynamic `.../adjustment/import` and `.../adjustment/all`, `/admin/month/adjustment/upload`, plus period close/reopen. Writes adjustment, summary and score tables. | Imports and score replacement use transactions; single adjustment/bulk delete/close metadata are separate statements. No operation ledger/version. |
| `POST /api/schedule/admin/school-years`, `/admin/semesters`, `PUT/DELETE /admin/semesters/:id`, `/admin/months`, `PUT/DELETE /admin/months/:id` | Changes period hierarchy; month rename/rekey updates summary, adjustment, score and semester membership keys. `schedule/routes.js:772-1080`. | Mix of single statements and transactions; no consistent lock or period revision. |
| `POST /api/bonus/admin/upload-timetable`, `DELETE /api/bonus/admin/timetable/:id` | Changes `timetables`/`timetable_entries` used by ZIP gradebook interpretation. `bonus/routes.js:547-656`. | Both DB operations use transactions; no lease/revision/ledger. |
| `PUT /api/system-settings/` | Changes base score, bonus policy, electronic gradebook, limited edit categories, diary schedule binding and offline enablement. `system-settings/routes.js`, service/repository. | Sequential upserts, not one transaction; no policy revision/ledger. |
| `POST /api/classes/create`, `PATCH /api/classes/:id/toggle`, `DELETE /api/classes/:id` | Adds class/account, changes active membership, or deletes class. `classes/routes.js:82-...`, `167-...`, `211-...`. Class deletion can cascade to Duty session/evidence/ledger/score tables through schema FKs. | No ordinary Duty lease for create/toggle; add assignment/scoring version on active change. Class delete must be blocked while Duty references exist or use explicit cross-session lock/cascade/file reconciliation. | Create/delete use transaction; delete locks class row only. Toggle is standalone update. No operation ledger/revision. |
| `server.js -> initDb()` | Startup DDL and data repair updates rule codes and duty revision-log metadata; executed before listener starts. `utils/init.js:298-...`. | Multiple pool queries, no single encompassing transaction. |
| `server.js -> startDutyAutoCreateScheduler()` | Startup/midnight session materialization and minutely week status update. `utils/dutyAutoCreate.js`. | Process-local scheduler; no distributed ownership or row locks. |
| `node backend/utils/dutyBackfill.js <dates>` | Manual direct session insertion using its duplicate helper. | Transaction per date, no lock, lease or ledger. |
| `node backend/scripts/import_rules.js` | Manual file-to-rules direct inserts. | One insert per rule; no encompassing transaction/lock/ledger. |

BLOCKED evidence: external operator SQL/jobs and untracked clients; whether
all dynamic period routes are covered by deployment monitoring; all cache
writers outside the checked-in Node tree; and distributed scheduler topology.
The in-repository schedule/rules/bonus paths and six GET callers are now
source-traced in `backend-write-path-inventory.md`. `/api/duty/create` is
confirmed to have a frontend caller.

## Proposed Wire Additions

Common headers for a new coordinated client:

```http
X-Duty-Lease-Token: <opaque base64url token>
X-Duty-Lease-Fence: <positive decimal BIGINT>
X-Duty-Installation-Id: <UUID>
```

`expected_revision`, `expected_rules_revision`,
`expected_week_assignment_revision`, and `expected_week_score_revision` are
JSON/form fields because multipart and existing route parsers already use
request bodies. The session revision is required for every new session write;
rule revision is required when a request selects/validates a rule, assignment
revision for create/claim based on schedule, and week-score revision for sign
or other operation that returns a score snapshot. Bootstrap/status return the
versions. Use decimal strings for BIGINT fields in JSON to avoid JavaScript
precision loss. Auth remains the existing server-side session cookie;
installation ID and owner/class fields never grant access.

### Acquire, Renew, Release

| Contract | Proposed schema |
| --- | --- |
| `POST /api/duty/offline/sessions/:clientId/sync-lease/acquire` | Request `{ installation_id: UUID, lease_token?: string, fence?: decimal-string }`; 200 `{ session_id: integer, lease_token: string, fence: decimal-string, expires_at: ISO-8601, revision: decimal-string }`; 409 `LEASE_HELD` for another owner or `LEASE_ALREADY_HELD` when same installation lacks current epoch token, with `expires_at` only; 404 unknown/foreign alias. With matching live token/fence, same-install acquire is equivalent to renew and returns the same epoch. |
| `POST /api/duty/offline/sessions/:clientId/sync-lease/renew` | Request `{ installation_id, lease_token, fence }`; 200 same lease fields (same token/fence, extended expiry); 409 `LEASE_LOST` if expired/taken over; 404 alias not owned by auth class. |
| `POST /api/duty/offline/sessions/:clientId/sync-lease/release` | Request `{ installation_id, lease_token, fence }`; 200 `{ released: true }` for current epoch, idempotent `{ released: false }` for stale/already-released epoch; must never clear another owner's lease. |

The special create request adds `installation_id` to the existing `/sessions`
body `{ client_id, date, duty_class, created_at? }` and adds lease fields to
existing `{ success, session_id, session }`. A `claim` request may add
`installation_id` and returns lease fields additively. Old callers without the
field retain existing response shape until server cohort enforcement.

### Session Operation Routes

These are the existing route paths. No path or current success fields change.
For an enrolled client, each requires the common lease headers and
`expected_revision`; body also contains `operation_id` and optional
`payload_hash_version: 1` only if the server requires explicit negotiation.
The hash itself is server-computed, never trusted from a client.

| Method/path | Existing request fields and success body | Ledger/idempotency proposal | Errors added |
| --- | --- | --- | --- |
| `POST /api/duty/offline/sessions/:clientId/violations` | `{ operation_id, violation_client_id, rule_id, quantity?, note }`; `{ success, id, violation_client_id, score_delta, revision }` | Existing ledger; same ID/hash returns saved response. Distinct IDs are distinct intents. Existing violation UUID remains entity idempotency. | `LEASE_REQUIRED`, `LEASE_LOST`, `REVISION_CONFLICT`, `OPERATION_ID_REUSED` |
| `POST .../violations/update` | `{ operation_id, violation_id? , violation_client_id?, rule_id, quantity, note }`; `{ success, id, score_delta, revision }` | Existing ledger; do not use content dedupe. | Same common errors plus existing 400/404/403 |
| `POST .../violations/delete` | `{ operation_id, violation_id? , violation_client_id? }`; `{ success, id, revision }` | Existing ledger. Deleting an already-absent row under a new ID remains a distinct accepted no-op only if backend explicitly retains current behavior. | Same common errors plus existing 400/404/403 |
| `POST .../evidences` | multipart `operation_id`, `file`; success `{ success, id, url, lifecycle: "referenced", revision }` | Existing ledger bound to file digest/envelope. Duplicate request cleans staged loser bytes. | Same common errors plus existing file/limit errors |
| `POST .../evidences/delete` | `{ operation_id, image_id }`; `{ success, id, revision }` | Existing ledger and durable delete tombstone; response only after tombstone commit, physical removal may reconcile asynchronously. | Same common errors plus existing 400/404/403 |
| `POST .../sign` | multipart `{ operation_id, signature_svg?, signature_width?, signature_height? }`, optional `photo`; current signature receipt plus `revision` | Existing ledger bound to signature fields and photo digest. | Same common errors plus existing validation/week errors |

Do not let replay return before validating authenticated session ownership. For
new ledger rows compare payload hash before returning response. A matching
completed replay still requires a current lease and authorization, but ignores
the original `expected_revision` because the first application advanced it.
Legacy NULL-hash row is replayed only for same ID/alias/type under legacy
compatibility policy and should not be described as payload-verified.

### Direct Online And Administrative Routes

These routes currently have no operation ID/ledger. Preserve old payloads and
responses outside the enforced cohort. A coordinated co_do client must attach
lease/fence and `expected_revision`; server computes hash only when an
`operation_id` is supplied/required by that cohort. Admin writes use
privileged authorization, lock session row, increment revision, and invalidate
stale queue snapshots. Do not require an admin device to impersonate a co_do
lease owner.

| Method/path | Existing request | Proposed response and concurrency behavior |
| --- | --- | --- |
| `POST /api/duty/create` | Empty/current body; server selects current week/date/assignment. | Preserve `{ success, existing, session_id }`; enrolled client includes installation ID and receives lease/revision fields. Create is serialized against `/offline/sessions` by schedule key. |
| `POST /api/duty/violation` | `{ session_id, rule_id, quantity?, note }` | Preserve current `{ success, merged, id, old_quantity?, new_quantity? }`; enrolled client adds `operation_id`, `expected_revision` and lease headers. Modern path must not repeat smart-merge on same-ID replay. Legacy duplicate submission remains as today outside cohort. |
| `DELETE /api/duty/violation/:id` | Path ID. | Preserve `{ success }`; enrolled client adds operation ID/revision/header. |
| `PUT /api/duty/violation/:id` | `{ rule_id, quantity, note }` | Preserve `{ success, id }`; enrolled client adds operation ID/revision/header. |
| `POST /api/duty/sign` | `{ session_id, pin }`, optional photo. | Preserve `{ success }`; enrolled client adds operation ID/revision/header; PIN remains required and server authority. |
| `POST /api/duty/session/:id/evidences` | multipart files, max count/size/type as current middleware. | Preserve existing `images`, `status`, signed-state fields; add revision and lifecycle metadata. Enrolled client adds operation ID per file or stable attachment batch identity; exact granularity BLOCKED. |
| `DELETE /api/duty/evidence/:id` | Path image ID. | Preserve current success/status fields; enrolled client adds operation ID/revision/header. |
| `POST /api/duty/admin/violation`, `PUT /api/duty/admin/violation/:id`, `DELETE /api/duty/admin/violation/:id` | Current `{ session_id, rule_id, quantity?, note }` / update body / path ID. | Preserve current success/id; admin authorized; privileged session lock + revision increment; currently no operation ledger. |
| `POST /api/duty/admin/session/:id/sign` | `{ admin_password }`. | Preserve `{ success }`; re-auth remains; privileged lock + revision increment; no device lease. |
| `DELETE /api/duty/admin/session/:id` | Path session ID. | Preserve `{ success, deleted }`; invalidate active lease and remove/cancel pending protocol records atomically with session deletion or retain tombstone fence. Exact cascade compatibility needs DB review. |

### Related Scoring And Schedule Routes

| Method/path | Contract impact proposal |
| --- | --- |
| `POST /api/absence-evidences/admin/:id/review` | Keep current body `{ action: pending|approved|rejected, review_reason?, approved_dates? }` and evidence response. When approval changes exemptions, find/lock affected sessions in ascending ID, increment each revision and recalculate score caches in the same transaction. Pending/rejected without exemption change does not increment session revision. Keep evidence-row `FOR UPDATE` first only if lock order is updated consistently; preferred order is discover IDs, lock sessions sorted, then lock evidence and revalidate candidates. |
| `DELETE /api/absence-evidences/admin/:id` | Preserve `{ success, recalculated }`; lock affected sessions sorted, remove exemption logs, increment revisions, update caches in one transaction; physical files after durable commit/outbox. |
| `POST /api/schedule/save` | Preserve `{ success, effective_date }`; add separate `week_assignment_revision` to schedule response; not a Duty session lease route. Creation locks week and assignment state before resolving session. Existing expected_assignments remains schedule-level optimistic check. |
| `POST /api/schedule/update-week`, `POST /api/schedule/create-week`, `DELETE /api/schedule/week/:id` | Preserve existing payload/results. Add week-level lock and assignment/write-state revision; deletion must coordinate session deletion and lease invalidation. Current transaction/lock facts are source-audited in the inventory. |
| `POST /api/duty/admin/week/:id/close`, `POST /api/duty/admin/week/:id/reopen` | Preserve current response; lock week row and increment separate write-state revision, not each session revision. New session writes validate this under the same week lock. |
| `/api/rules/create`, `PATCH /api/rules/:id`, `DELETE /api/rules/:id`, `PATCH /api/rules/:id/status`, `/api/rules/import` | Preserve current contracts. Increment `rules_revision` for effective changes; include in bootstrap and expected precondition for queued operations. Do not mutate existing violation score snapshots silently. Route and bulk import SQL are source-audited; CLI import is a separate direct DB bypass. |
| `/api/bonus/apply-day`, `/api/bonus/co_do/apply-day`, `/api/bonus/admin/upload-zip` | Preserve current request/response fields. Serialize each affected daily bonus and session revision; return additive affected revision map for modern clients. Add batch idempotency only with an explicit upload/import identity; don't hash-replay a new zip under an unrelated operation ID. |
| Weekly bonus apply/reconcile routes | Preserve current responses; update week scoring revision and relevant summary cache version. They do not alter the persisted Duty session aggregate consumed by `POST /duty/offline/.../sign` today. |
| `/api/system-settings` general update | Preserve current request/response; add scoring/write-policy revision for relevant keys. The service currently upserts keys sequentially and refreshes only its process-local cache. |

### Error And Replay Rules

| HTTP/code | Meaning | Client action |
| --- | --- | --- |
| 401/403 | Existing authentication/role/week/rule authorization boundary. | Preserve server behavior; do not classify a forbidden mutation as completed. |
| 404 | Session alias, violation, evidence or target is absent/foreign. | Permanent until explicit queue resolution; do not auto-skip. |
| 409 `LEASE_HELD` | Another live installation owns session. | Wait with jitter; do not send operations. |
| 409 `LEASE_REQUIRED` | Client is in enforced cohort but did not present lease headers. | Stop dispatch; client/config error. |
| 409 `LEASE_LOST` | Token/fence stale or expired. | Pause session, reconcile, reacquire, retry same ID. |
| 409 `REVISION_CONFLICT` | Snapshot revision is stale. | Refresh and present operation for user conflict resolution; never silently rebase destructive/signing intent. |
| 409 `OPERATION_ID_REUSED` | Existing ID has different hash/type/session. | Permanent integrity failure; preserve original operation and require new user intent if appropriate. |
| Current generic 400/409/500 and `{ error }` | Existing route behavior for validation, conflict and internal error. | Remains compatible for legacy cohort; new `code` is additive. |

The active operation ledger schema has a global operation UUID PK but no
payload hash. Its replay scope is `(operation_id, session_client_id,
operation_type)` plus authenticated class lookup. `create_session` and
`sessions/claim` do not use the ledger. Direct online routes do not use it.
No generic content unique key is proposed.
