# Node to Rust Backend Migration Plan

## Current State And Rules

Node/Express with PostgreSQL is the sole authoritative backend. Routes combine
request validation, role checks, SQL, business logic, and responses; newer
system-settings and AI code has some service/repository separation. Shared
infrastructure includes `backend/config/database.js`, `backend/db.js`, session
middleware, scheduler utilities, and filesystem uploads under `backend/assets`.

Migration constraints:

- Preserve the PostgreSQL schema, response fields, HTTP status behavior, session
  cookie name/semantics, and role names.
- Route each workflow to one writer. Never dual-write Node and Rust.
- Keep Node available as rollback until the Rust path is verified; rollback
  changes routing/ownership, not database data.
- Keep session authorization, transactions, ownership checks, and persistence
  authoritative in the active backend. Do not trust client role/class fields.
- Transfer the duty scheduler with its module, with exactly one scheduler owner
  at cutover.

## Module Inventory

| Module and current route families | Handler/service and persistence | Validation, rules, authorization, and side effects | Rust fit, dependencies, risk, and contract to preserve |
| --- | --- | --- | --- |
| Auth: `/api/auth/login`, `/admin/login`, `/logout`, `/me` | `modules/auth/routes.js`; `accounts`, `classes`, `admins`, Express session table | bcrypt and role normalization; login creates/destroys server session; login role claims cannot elevate a class account | High migration risk; every protected module depends on it. Move last. Preserve paths, `{success, role, password_changed, needs_password_change}`, `/me` fields, statuses, `connect-pg-simple` and cookie semantics. |
| Account: `/api/account/profile`, `/change-password`, `/change-pin` | `modules/account/routes.js`; `accounts`, `admins` | Requires login; validates old/new/confirmation values, password/PIN policy, bcrypt and first-login flags; updates credentials | Medium fit. Preserve role-specific fields, password flags, PIN behavior and errors. Depends on auth and role/account model. |
| Passkeys: `/api/passkeys/register/options`, `/register/verify`, `/login/options`, `/login/verify`, list, delete | `modules/passkeys/routes.js`; `user_passkeys`, `admins`, `accounts`, session challenge state | Secure-context and WebAuthn challenge/origin/RP checks; authenticated ownership for registration/list/delete; verification mutates credentials and session | Low early priority, high security/integration risk. SimpleWebAuthn and browser ceremony remain boundary concerns. Preserve challenge flow, credential JSON and session compatibility; migrate after auth. |
| Classes: `/api/classes` list and admin CRUD/import routes | `modules/classes/routes.js`; `classes`, `accounts`, dependent duty checks | Admin guards on writes; class name/grade/account validation, active state and uniqueness; may reject destructive actions with dependent data | Good early candidate after route contracts. Preserve class-option payloads and write status/errors; depends on accounts, assignments, duty and reports. |
| Rules: `/api/rules` list/filter and admin create/import/update/delete/activation | `modules/rules/routes.js`; `rules`, references from `duty_violations` | Admin-only writes; category/name/code/score and active-state validation; persisted score snapshots protect historical calculations | Good read-first candidate. Preserve `score_delta`, category, active fields and snapshot behavior; depends on duty history and frontend selectors. |
| Schedule: `/api/schedule`, `/all`, `/admin`, `/week/:id`, week create/save/delete, assignment and calendar-period routes | `modules/schedule/routes.js`; `school_years`, `semesters`, `months`, `schedule_weeks`, `schedule_assignments`, `schedule_assignment_versions`, summaries and duty references | Public/role-scoped reads and admin writes; date/period/assignment validation, history, protection from edits conflicting with duty sessions; multi-step writes | Medium fit, high dependency risk. Preserve route payloads and week IDs/statuses. Coordinate with duty creation and closure. |
| Duty online: `/api/duty` public stats; class-role session/detail/evidence/signature routes; admin period reports, adjustments, closure/reopen, scoring and exports | `modules/duty/routes.js`, `utils/absenceEvidenceScoring.js`; `duty_sessions`, `duty_violations`, `duty_signatures`, `duty_revision_logs`, `duty_evidence_images`, weekly scores, bonuses/summaries/adjustments and schedule tables | Login/role guards; class ownership, week state, limited-edit categories, signature/evidence validation; transactions, score snapshots, file writes/deletes and report generation | High risk and broad dependencies. Preserve route templates, aggregate/detail payloads, state transitions, exports and side effects. Split reads, simple writes, transactional flows; test concurrency and rollback. |
| Duty offline: `/api/duty/offline/manifest`, `/bootstrap`, `/operations/status`, session claim/create, violation CRUD, evidence upload/delete, sign | `modules/duty/offlineRoutes.js`, `dutyFiles.js`; duty tables plus `duty_session_client_ids`, `duty_offline_operations`, rules, schedule and settings | Login + `co_do` + offline feature setting; UUID/payload validation; server verifies owner, assignment, week openness, edit policy, idempotency and signatures. Transactions and filesystem side effects | Very high risk; migrate after online duty and idempotency/concurrency coverage. Preserve operation IDs, route payloads, reconciliation JSON, replay behavior, files and queue ordering. |
| Bonus/scoring: `/api/bonus` daily/weekly bonuses, imports, timetable upload/list/delete, reconcile/apply/delete | `modules/bonus/routes.js`; `daily_bonus`, `weekly_bonus`, `bonus_uploads`, `timetables`, `timetable_entries`, schedule/duty/classes/settings | Mostly admin-only; workbook parsing, grade/date/threshold validation, week-closed checks, reconciliation and transactional writes | Medium-high fit. Separate deterministic policy from XLSX/file adapters. Preserve templates, reconciliation and scoring contracts; depends on schedule and duty totals. |
| Absence evidence: `/api/absence-evidences` list/create/delete, files, review, support link, exemption approval | `modules/absence-evidences/routes.js`; `absence_evidences`, `absence_evidence_files`, `absence_exemption_logs`, duty/rule/class/week and support tables | GVCN/committee/admin scopes; class/week ownership, file validation, approval quantity and score rules; transactions, file cleanup, support notifications/tickets | High risk because it changes duty scoring and can create support workflows. Preserve response shapes, file URLs, approved quantities, audit logs and transactions. |
| Support: `/api/support` notifications/meta/duty sessions/admin/my/create/files/detail/messages/delete | `modules/support/routes.js`; `support_tickets`, `support_messages`, `support_attachments`, `support_notifications`, linked duty/class/week data | Authenticated role scopes, creator/class ownership and ticket state checks; file upload/delete, notifications, linked-ticket flows and transactions | Medium fit after storage strategy. Preserve unread counts, attachment access, notification visibility and file URLs; depends on identity and absence evidence. |
| AI chat/config: `/api/ai` history/session chat and admin configuration; `/api/system-settings/ai*` | `modules/ai` routes/services/config repository/provider factory/prompt builder; `duty_ai_chat_histories`, `ai_settings`, rules and duty sessions | `co_do` duty chat, admin provider config; schema validation, model settings and provider errors; external Google GenAI | Low early priority; external API, prompt and secret handling. Preserve request/response fields and provider configuration; never expose API keys. |
| GVCN AI: `/api/v1/gvcn/ai` report generation | `modules/gvcn-ai` routes/service/context builder; `gvcn_ai_weekly_reports` plus schedule, class, duty, score, rule, absence and settings tables | GVCN role and class scoping; period/context aggregation, AI generation and report persistence | Low early priority; broad read dependencies and external provider. Preserve report JSON, class visibility and generated-context policy. |
| System settings: `/api/system-settings/offline-duty`, root get/put, AI settings/models/test | `modules/system-settings` routes/service/repository; `system_settings`, `ai_settings` | Login; admin for configuration, admin/co_do for offline-duty status; validates setting keys/values and provider connectivity; writes updater | Medium fit for non-AI settings after contract tests. Preserve defaults, feature flag behavior, AI secret redaction and response shape. |
| Background and maintenance: duty auto-create/backfill, week state, absence scoring, initialization and scripts | `utils/dutyAutoCreate.js`, `dutyBackfill.js`, `weekState.js`, `absenceEvidenceScoring.js`, `init.js`, scripts; spans schedule, duty, scores and settings | Startup repair, scheduled duty creation, compatibility updates, score rebuilds and seed/QA flows | Migrate with the owning module, not as duplicate jobs. Inspect every script before transfer; preserve idempotency, timezone and repair ordering, with one scheduler owner. |

Route families above are grouped for readability; dynamic period loops and
redirect aliases exist. Generate an exact method/path/role contract listing
from route source and use contract tests as cutover criteria.

## Recommended Migration Order

1. Freeze route contracts and establish PostgreSQL fixtures, authorization
   negatives, transaction tests and rollback routing.
2. Move isolated reads, then classes/rules reads and simple writes. Keep Node as
   the only writer for each route until ownership changes atomically.
3. Move schedule/calendar writes after duty conflict rules and historical
   assignment behavior are covered.
4. Move bonus/reporting reads, then absence evidence and online duty writes
   with score snapshot, transaction, file and concurrency coverage.
5. Move offline duty only after replay/idempotency and reconciliation contract
   tests pass. Move uploads and support/AI integrations with explicit storage
   and retry plans.
6. Move authentication/passkeys last. Cut over the scheduler with an
   operational check that exactly one instance owns it.

For every module, record a rollback switch and the Node/Rust owner at each
stage. Rollback routes requests to the previous single writer; it must not
replay or dual-write completed mutations.

## Dependency And Advisory Triage

The frontend lockfile currently reports 26 advisories (3 low, 15 moderate,
8 high). The eight high package paths are `brace-expansion`, `browserslist`,
`fast-uri`, `flatted`, `js-yaml`, `picomatch`, `tar`, and `zod`. All are
transitive:

| Package | Current path/use | Patched range indicated by current audit | Exposure and action |
| --- | --- | --- | --- |
| `brace-expansion` | ESLint/type tooling, `filelist`/`glob`, and Workbox paths | 1.x `>=1.1.21`; 2.x `>=2.1.7`; 5.x `>=5.0.12` | Still reported by `npm audit --omit=dev`; validate owning paths before updating. |
| `browserslist` | Vite/PWA build metadata | `>4.28.6` | Still reported with `--omit=dev`; build-time path. Verify generated metadata after a narrow update. |
| `fast-uri` | Transitive URI parser | `>=3.1.9` | Still reported with `--omit=dev`; identify its exact consumer before changing. |
| `flatted` | Tooling dependency path | `>=3.4.2` | Not in the omit-dev high set; update the owning tool and verify lint/build. |
| `js-yaml` | Lint/build configuration tooling | `>=4.3.2` for the current 4.x line | Not in the omit-dev high set; verify configuration parsing. |
| `picomatch` | `anymatch`, `micromatch`, `readdirp` watcher/glob paths | `>=2.3.2` for current 2.x paths | Not in the omit-dev high set; verify Vite, Tailwind and Vitest watching. |
| `tar` | `wasm-pack` install/build tooling | `>=8.0.2` | Not in the omit-dev high set; major line change needs wasm-pack compatibility verification. |
| `zod` | ESLint hooks plugin/tooling | `>=4.6.6` | Not in the omit-dev high set; verify lint configuration. |

`vite-plugin-pwa` and its `workbox-build` path have a moderate advisory. The
reported npm fix downgrades the direct plugin from 1.3.0 to 1.1.0 across a
major version boundary; do not apply it without separate PWA compatibility
evaluation. No dependency changed in this milestone because the audit did not
identify a narrow fix proven compatible with the current Vite, WASM, PWA and
Docker build flow.
