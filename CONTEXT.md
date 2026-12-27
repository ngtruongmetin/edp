# EDP Technical Context

This document is a factual technical inventory of EduDiscipline Platform (EDP).
Use it as onboarding context for future work; it describes the implementation
that exists today, not a proposed target architecture.

## Product And Roles

EDP manages discipline, class competition, duty monitoring, scoring, and student
activities for a Vietnamese high school.

| Role | Main responsibility |
| --- | --- |
| `admin` | System configuration, schedules, rules, accounts, reports, and review workflows. |
| `gvcn` | Homeroom teacher dashboard and class/weekly AI reporting. |
| `ban_can_su` | Class committee dashboard and authorized class workflows. |
| `co_do` | Red-flag duty class; creates and submits duty sessions, including offline work. |

`ban_can_su` is canonical. Authentication and initialization code normalize
legacy `bancansu` data for compatibility.

Main domains: classes, accounts, rules, calendars, duty sessions and violations,
signatures/evidence, competition summaries, gradebook bonuses, absence evidence,
support tickets, passkeys, and AI helpers.

## Repository Map

```text
backend/                 Express and PostgreSQL application
  config/                Environment loader and pg Pool
  middleware/            Login and role guards
  modules/               Feature routers; some features add services/repos
  scripts/               Seed, reset, import, smoke, and duty QA scripts
  sql/                   PostgreSQL schema
  utils/                 Startup, DB compatibility, scheduler, helpers
  assets/                Runtime-uploaded files
frontend/                Vite React single-page app
  public/                Logos, PWA icons, manifest
  src/
    api/                 Shared Axios client
    auth/                Session/user context
    components/          Reusable UI, modal, selector, evidence/signature UI
    offline/duty/        IndexedDB cache, queue, sync, PIN verification
    pages/               Public and role-specific screens
    services/            Feature service wrappers
    utils/               Formatting, caching, UI hooks, API error helpers
deploy/nginx/            Host Nginx example
docker-compose.yml       PostgreSQL, backend, and frontend services
```

This is not an npm workspace. Run package commands inside `frontend` or
`backend`. Keep the applications loosely coupled and avoid folder moves in
normal feature work.

## Tech Stack

### Frontend

- React 19, TypeScript 5, Vite 7, React Router 7, and Tailwind CSS 3.
- Axios, React Hot Toast, Radix Slider, Signature Pad, and SimpleWebAuthn.
- `vite-plugin-pwa` with injected custom worker at `src/sw.ts`.
- Browser storage for cache, chat history, and the dedicated duty offline system.
- Tailwind's local primary color is `#2e77df`.

### Backend And Infrastructure

- Node.js 20 Alpine, Express 5, and CommonJS JavaScript.
- PostgreSQL 16 through `pg`; `connect-pg-simple` persists Express sessions.
- `bcrypt`, SimpleWebAuthn server, AJV, Multer, XLSX, and ExcelJS.
- Docker Compose runs `edp-postgres`, `edp-backend`, and `edp-frontend`.
- The production frontend is a Vite build served by Nginx. Nginx proxies
  `/api` and `/assets`, and provides SPA history fallback.
- Application/database time defaults to `Asia/Ho_Chi_Minh`.

## Application Architecture

### Frontend

`frontend/src/main.tsx` registers the PWA worker, handles Zalo WebView, and
renders `App` inside `React.StrictMode` and `AuthProvider`.

`App.tsx` owns routing. Public screens include landing, login, schedule,
account settings, passkeys, support, and open-in-browser. Role layouts protect
`/admin/*`, `/co_do/*`, `/ban_can_su/*`, and `/gvcn/*`.
`RequireRole` is a navigation guard only; backend authorization is authoritative.

`AuthContext` calls `/api/auth/me`, exposes `user`, `loading`,
`isOffline`, `refresh`, and `logout`, and clears related client caches.
Its offline fallback deliberately restores only a cached `co_do` user, enabling
red-flag duty work while disconnected.

Use `src/api/api.ts` for authenticated requests. It uses `baseURL: "/api"`
and `withCredentials: true` for same-origin session cookies.

### Backend

`backend/server.js` loads environment values, sets body limits/static assets,
initializes PostgreSQL, starts the duty scheduler, configures the PostgreSQL
session store, and mounts feature routers.

| API prefix | Responsibility |
| --- | --- |
| `/api/auth` | Class/admin session login, logout, current user. |
| `/api/account`, `/api/passkeys` | Credentials, PINs, profile, WebAuthn. |
| `/api/classes`, `/api/rules`, `/api/schedule` | Core setup and calendar data. |
| `/api/duty`, `/api/duty/offline` | Duty, reports, evidence, signatures, offline sync. |
| `/api/bonus`, `/api/absence-evidences` | Gradebook bonus and absence workflows. |
| `/api/support` | Tickets, messages, notifications, attachments. |
| `/api/ai`, `/api/v1/gvcn/ai`, `/api/system-settings` | AI and system settings. |

`requireLogin` checks `req.session.user`; `requireRole([...])` checks role
membership. Errors usually have a `{ error: "..." }` response with `400`,
`401`, `403`, or `500`. Preserve established response fields.

Most modules are route-centric: `routes.js` contains validation, business
logic, SQL, and responses. Newer modules can use a service/repository split;
`system-settings` and AI are examples. Follow the local pattern. Duty and
bonus route files are large established modules: make focused edits rather than
unrelated reorganization.

## Database And Persistence

`backend/config/database.js` owns the shared `pg.Pool`, accepting
`DATABASE_URL` or individual DB settings and setting PostgreSQL timezone.

`backend/db.js` is a compatibility layer from earlier SQLite-like code. It:

- converts `?` placeholders to PostgreSQL `$1`, `$2`, ...;
- exposes callback-compatible `get`, `all`, and `run`;
- appends `RETURNING id` for known identity tables;
- serializes compatibility statements and exposes `withTransaction`.

Code may use this adapter, promise helpers in `utils/dbp`, or direct
`pool.query`. Preserve the local pattern and parameterize all new SQL.

`backend/utils/init.js` applies `backend/sql/schema.postgresql.sql` at
startup, then runs data-preserving initialization/compatibility updates. Schema
initialization is runtime behavior, not a standalone migration system. Do not
drop, rename, or destructively change tables without an explicit migration plan.

Important tables include:

- setup: `classes`, `accounts`, `admins`, `rules`, `system_settings`,
  `ai_settings`;
- calendar: `school_years`, `semesters`, `months`, `schedule_weeks`,
  `schedule_assignments`, timetables;
- duty: sessions, violations, signatures, revision logs, evidence, client IDs,
  and offline operation records;
- competition: weekly/month/semester/year summaries, scores, adjustments, and
  gradebook bonuses;
- support: tickets, messages, attachments, and notifications;
- authentication: session data and `user_passkeys`.

Historical fields such as `score_delta_snapshot` intentionally preserve prior
scores when rule definitions change.

## Offline Duty And PWA

Offline duty is a client/server protocol, not generic API caching.
`frontend/src/offline/duty` contains:

- `types.ts`: snapshots, sessions, operations, attachments, sync contracts.
- `storage.ts`: IndexedDB records and storage-change events.
- `repository.ts`: bootstrap download and snapshot creation.
- `offlinePinVerifier.ts`: local PIN verification.
- `networkMonitor.ts`: browser network transitions.
- `syncEngine.ts`: queue, reconciliation, retry/backoff, failed state.
- `DutyOfflineContext.tsx`: React state and commands for co_do UI.

`backend/modules/duty/offlineRoutes.js` is its server counterpart. UUID
client/session/operation IDs plus recorded completed operations make retries
idempotent. Changes to offline payloads, operation kinds, queue statuses, or
response fields must update storage, sync engine, server routes, and
reconciliation behavior together.

The worker caches application assets. Nginx intentionally prevents long-lived
caching for HTML, API data, manifests, and service-worker files. Do not cache
authenticated API responses.

## Code Conventions

### Frontend

- Use functional components and hooks.
- Pages commonly own local state, API calls, and page-local types.
- Reusable UI belongs in `components`; role-specific UI belongs below
  `pages/<role>`. Reuse existing selectors, modals, evidence, signatures, and
  admin helpers.
- TypeScript is strict. API types are mostly local, not centrally modeled; add a
  shared type only for real cross-feature reuse.
- Tailwind is primary styling. `src/index.css` defines fonts, safe areas,
  panel/input helpers, and global animation. Vietnamese copy is normal.
- `App.css` is unused Vite starter residue, not the design source of truth.

### Backend

- Use CommonJS `require` and `module.exports`.
- Validate external data before state changes and keep business/authorization
  rules in the backend.
- Older routes can be callback-based and newer code uses async/await. Keep a
  narrow patch consistent with nearby error handling.
- General JSON requests allow 25 MB; support and absence evidence allow 60 MB
  because they may carry base64 files.
- Sessions are HTTP-only, rolling, PostgreSQL-backed, and proxy/HTTPS aware.
  Do not replace them with JWTs without an explicit migration.

## Design And UX

Implemented components, layouts, and global CSS are the primary design source of truth. `DESIGN.md` is an aspirational reference: use its typography, palette, spacing, elevation, accessibility, and friendly-tone guidance where appropriate, but do not treat its child-focused lessons, mascots, rewards, or confetti as default requirements for current operational interfaces.

Admin and teacher UI should prioritize dense, readable, data-first workflows. Co_do UI must prioritize touch ergonomics, offline/sync visibility, camera/signature flows, and safe mobile submission. Use Be Vietnam Pro, light slate surfaces, #2e77df primary actions, white elevated panels, restrained shadows, rounded-xl/rounded-2xl controls, and semantic blue/emerald/amber/rose states. Pair meaningful color with text, iconography, or another status signal.

Use constrained responsive content widths, safe-area-aware mobile layouts, dvh sizing, keyboard-safe sticky actions, centered desktop modals, and existing mobile bottom sheets. Reuse ModalShell, selectors, admin UI helpers, signature/evidence components, and toast/loading patterns. Inputs require labels, visible focus, validation feedback, and touch-friendly sizing. Explicitly render loading, disabled, empty, error, offline, pending-sync, and completed states; a local duty save is not complete until sync confirms it. Use short feedback motion only, avoid hover-only controls, and respect reduced motion.

## Tooling And Quality

`.editorconfig` sets UTF-8, LF, two-space indentation, final newline, and
trailing whitespace removal. `.prettierrc` sets no semicolons, double quotes,
ES5 trailing commas, and 80-column print width. Legacy backend code is not
uniformly formatted: avoid unrelated formatting churn.

Frontend ESLint uses flat config with JavaScript recommended, TypeScript ESLint,
React Hooks, and React Refresh rules. Explicit `any` is a warning due to legacy
untyped API payloads. React Compiler-specific hook rules are disabled.

Available routine commands:

```powershell
docker compose up -d

Set-Location frontend
npm run lint
npm run build

Set-Location ../backend
npm start
```

When this document was created, `frontend` lint completed without findings.
The backend has no lint script, and its `npm test` script is a placeholder.

Backend verification is primarily executable QA:

- `scripts/qa-api-smoke.js` covers API flows and can start a temporary server.
- `scripts/qa-duty-online.js` creates temporary DB fixtures for online duty.
- `scripts/qa-duty-offline.js` validates offline duty synchronization.

QA scripts require a valid database, expected schedule data, and credentials.
They create fixtures and attempt cleanup, so inspect them before using a
non-disposable environment.

## Change Guardrails

1. Read the target route/page and adjacent helpers before editing.
2. Preserve API fields, session behavior, role names, score snapshots, and data
   unless compatibility change is explicitly required.
3. Prefer additive, idempotent database initialization changes.
4. Trace all of IndexedDB, queued operation, server idempotency, and client
   reconciliation when touching offline duty.
5. Run frontend lint/build and the smallest relevant backend QA/API flow.
6. Do not commit, rebase, change Docker/deployment configuration, or expose
   secrets unless explicitly requested.

## Sensitive Configuration

Root `.env` is loaded by `backend/config/env.js`; `.env.example` documents
supported names. Never put database credentials, session secrets, AI keys,
WebAuthn relying-party values, or account/PIN defaults in source, documentation,
logs, or frontend bundles. Production WebAuthn needs an HTTPS public origin and
a relying-party ID matching that domain.

## Rust Core Desktop Handoff (2026-12-26)

### Branch And Git State

- Active branch: `feat/rust-core`.
- Baseline Rust workspace and initial GPUI schedule shell are committed as
  `a57a5ad` (`feat(rust-core): add Rust workspace and GPUI schedule shell`).
- The current desktop/API/UI work is intentionally uncommitted. Do not discard,
  stage, commit, or amend it; inspect `git status` before continuing.

### Rust Workspace

The root Cargo workspace currently contains:

- `crates/edp-core`: schedule DTOs and duty operation queue transitions/retry.
- `crates/edp-api`: REST client for login, session, classes, profile, password/PIN
  updates, logout, and public schedule.
- `crates/edp-sync`: selects due operations and preserves order per duty session.
- `crates/edp-mobile-ffi`: UniFFI queue transition exports; no mobile app projects
  or generated Kotlin/Swift bindings exist yet.
- `apps/desktop-gpui`: native GPUI login, account-update dialogs, and schedule
  slice. `src/ui.rs` owns EDP design tokens, native theme setup, and bundled
  frontend assets; `src/components.rs` owns shared header, field, card, modal,
  status, and schedule-column presentation.

GPUI is pinned through Cargo to `gpui`/`gpui_platform` 0.3. The desktop app also
uses `gpui-component` 1.1 with its GPUI 0.3 feature for text inputs and buttons.
On Windows, the session cookie is stored through Windows Credential Manager.
Non-Windows desktop builds still use process-only in-memory session storage.

### Desktop Behavior Implemented

- Login role choices: `admin`, `gvcn`, `ban_can_su`, `co_do`.
- Class login loads public `/api/classes` into a searchable keyboard-navigable
  selector; admin login uses username/password. Password visibility can be
  toggled without changing the submitted value.
- Startup checks `/api/auth/me` and restores the saved server session.
- First-login password change is required when the login API says it is needed.
- First-login `ban_can_su` flow also requires changing its six-digit PIN.
- The schedule screen displays `/api/schedule/all`, supports week selection,
  reload, and logout, and groups assignments into grade 10/11/12 columns.
- The public Landing screen is intentionally minimal: EDP identity, one short
  description, and Login/Schedule actions. It does not fetch dashboard previews.
- The window title is `EduDiscipline Platform`. The native UI uses the existing
  web palette, Be Vietnam Pro theme family, EDP logo asset, shared design tokens,
  and reusable GPUI presentation components.
- Backend remains authoritative. Native Passkey and full offline duty editing
  are not part of this desktop slice.

### API And Verification State

The EDP Docker stack was confirmed running on 2026-12-25, with backend at
`http://127.0.0.1:3000`, frontend at port `5173`, and PostgreSQL healthy on
`5432`. Public runtime checks returned 41 classes and 4 schedule weeks;
unauthenticated `/api/auth/me` returned `401` as expected.

An optional live API smoke test is in `crates/edp-api/tests/live_backend.rs`.
Run it against the local backend with:

```powershell
$env:EDP_API_BASE_URL = "http://127.0.0.1:3000/api"
cargo test -p edp-api --test live_backend -- --nocapture
```

Live API checks exercised successful local login, `/api/auth/me`, schedule load,
and logout for `admin`, `gvcn`, `ban_can_su`, and `co_do`; each session returned
four schedule weeks. Credentials are not stored in this document or source.
The desktop admin session was also verified to restore after restart, load the
schedule, and clear on logout. Do not inspect `.env` to obtain credentials.

Screenshot comparison was performed against the running web login, schedule,
password-change, and PIN-change screens, and native screenshots were captured
with Windows window capture. The GPUI login and schedule have been ported toward
the web layout, colors, logo, and component sizing. Password/PIN screenshots
were captured using a temporary debug-only screen preview; that preview hook was
removed before the final build. No password or PIN change request was submitted.

The following checks passed on 2026-12-26:

```powershell
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo check --workspace --all-targets
```

The authenticated smoke test used local credentials supplied interactively by
the developer; do not repeat credentials in prompts, docs, shell history, or
logs.

### Previous Desktop Follow-up (superseded)

1. Continue native visual/interaction verification against the web: test role and
   searchable class selection by mouse and keyboard, week changes, password
   visibility, focus/hover/disabled/loading/error states, schedule reload, and
   logout. Do not submit password/PIN changes to real accounts during visual QA.
2. Check and, if needed, align assignment sorting with `frontend/src/pages/Schedule.tsx`;
   the web sorts assignments within grades while the current native screen keeps
   backend order.
3. Preserve API payloads, session compatibility, and all current uncommitted
   changes. Keep Passkey and full offline duty editing out of scope.

### Previous Chat Prompt (superseded)

```text
Continue the EDP Rust desktop work in C:\Users\DDEVT\Desktop\edp. Read AGENTS.md
and the Rust Core Desktop Handoff section at the end of CONTEXT.md, then inspect
git status. Stay on feat/rust-core and preserve all current uncommitted work.
The GPUI login, account-update dialogs, and schedule UI have been ported toward
the existing web design and screenshot-compared. The local EDP stack is expected
at backend 127.0.0.1:3000, frontend 5173, PostgreSQL 5432.

Continue by verifying role/class/week selection, keyboard navigation, password
visibility, focus/hover/disabled/loading/error states, reload, and logout against
the real app/backend. Check assignment ordering against frontend/src/pages/Schedule.tsx
and fix any reproducible mismatch. Do not submit password/PIN changes during QA.
Never inspect or expose .env secrets; use only credentials I enter in the app if
needed. Run cargo fmt --all -- --check, cargo test --workspace, cargo clippy
--workspace --all-targets -- -D warnings, and cargo check --workspace --all-targets.
Do not commit. Keep native Passkey and full offline duty editing out of scope.
```

### Shared Duty Core: Architecture And Domain Specification (2026-12-26)

#### Architecture Direction

- Long-term target: Rust domain core, Rust backend (Axum + SQLx + PostgreSQL),
  GPUI desktop, Android/iOS through UniFFI, and React + TypeScript + WASM web.
- Node/Express remains operational and authoritative until a gradual backend
  migration is implemented and verified. Do not add NAPI-RS for the temporary
  Node backend and Rust client core.
- Client calculations support display and interaction only. They are not an
  authorization boundary and do not replace server validation or persistence.
- Keep GPUI, browser APIs, HTTP, IndexedDB, SQL, and platform dependencies out of
  `edp-core`. Full offline editing and native Passkey remain out of scope.

#### Current Workspace And Web Integration

- `edp-core` owns schedule DTOs, duty queue transitions/retry, and typed duty
  scoring inputs/calculations.
- `edp-sync` selects due queue operations in per-session order.
- `edp-mobile-ffi` exposes queue transitions and duty scoring via UniFFI JSON
  adapters. Android/iOS app projects and generated bindings are still separate
  future work.
- `edp-wasm` exposes the same scoring rules through wasm-bindgen. `wasm-pack`
  builds browser ES module bindings for Vite and Node bindings for Vitest.
- React initializes WASM before mounting. Scoring helpers call the WASM adapter;
  `violationQuantityLabel` remains presentation code in TypeScript. If WASM
  cannot initialize, the startup error view offers a page reload retry; there is
  no TypeScript production scoring fallback.
- Generated WASM packages are ignored build artifacts. Rebuild them through the
  frontend npm scripts; do not hand edit generated files.

#### Audit Sources And Business Rules

- Client contracts: `frontend/src/offline/duty/types.ts`, repository, storage,
  sync engine, and co_do duty pages. The browser owns local draft/cache/queue
  orchestration and sends existing operation payloads to the backend.
- Server contracts: `backend/modules/duty/routes.js` and `offlineRoutes.js`.
  These routes enforce login/role/ownership, UUID and operation idempotency,
  rule availability, quantity/note checks, week edit rules, signature checks,
  reconciliation, score calculation, and database writes.
- Server scoring source: `backend/utils/absenceEvidenceScoring.js`. Effective
  quantity is `max(quantity - sum(approved exemption quantities), 0)`. Violation
  points use `COALESCE(score_delta_snapshot, current rule score_delta, 0)` times
  effective quantity. A signed session's violation points are combined with its
  daily bonus. Weekly/class ranking also includes configured base and weekly
  bonus values; those aggregate results remain server-owned.
- Duty queue states are `pending`, `syncing`, `completed`, `failed`, and
  `cancelled`. Retryable failures return to pending with capped exponential
  delay; terminal queue states cannot be restarted. `edp-sync` prevents a later
  operation for a session from passing an earlier delayed operation.
- Persisted duty session states are `draft` and `signed`. Backend signature
  snapshots and edit reconciliation can invalidate a signature. Client code may
  display those states but does not authorize or persist them as truth.

#### Scoring Input And Compatibility

- The pure scoring input contains `quantity`, `exempted_quantity`, optional
  `effective_quantity`, and resolved `score_delta`; current JSON accepts numeric
  values and numeric strings using legacy JavaScript `Number` semantics. Missing
  score values default to zero.
- If a finite `effective_quantity` is supplied by the server, use it after
  clamping at zero. Otherwise derive `max(quantity - exempted_quantity, 0)`.
  Exempted quantity displays as `max(exempted_quantity, 0)`. Per-violation score
  is `score_delta * effective_quantity`; session display total is the sum of
  violation scores plus supplied bonus points.
- Server API routes and existing request/response payloads are unchanged. The
  web adapter consumes current response field names and does not submit scoring
  results as trusted values.
- Earlier TypeScript helpers used JavaScript `Number` coercion and preferred a
  supplied finite effective quantity. Rust/WASM parity tests retain those
  observable numeric/string cases as an independent test-only TypeScript
  oracle. Arrays and objects are outside the declared score input type. Backend
  scoring remains authoritative and additionally resolves approved exemptions
  and score snapshots from persisted data.

#### Validation And Error Boundary

- Pure numeric normalization, zero clamping, score aggregation, and queue
  transitions may be shared and deterministic.
- Authentication, role/class ownership, active rule checks, signature
  validation, week state, limited-edit categories, idempotency, and write
  acceptance are server decisions. Any client-side validation is user feedback
  only and must not be treated as authorization.
- WASM and scoring UniFFI adapters return binding errors through their result
  types for invalid JSON. Existing queue UniFFI exports keep their JSON error
  object contract. Core domain errors remain explicit Rust types where a
  transition can fail.

#### Verification State And Next Work

- Rust workspace tests, formatting, Clippy, and check commands passed after the
  current duty/WASM slice: `cargo fmt --all -- --check`, `cargo test --workspace`,
  `cargo clippy --workspace --all-targets -- -D warnings`,
  `cargo check --workspace --all-targets`, and the wasm32 target check. Frontend
  `npm test`, `npm run build`, and `npm run lint` pass; lint still reports legacy
  warnings. The browser package has reproducible `build:wasm` and
  `build:wasm:test` commands plus TypeScript/WASM parity tests.
- Continue auditing edge cases and all eligible role-page calculations before
  claiming full duty parity. Do not duplicate backend aggregate rankings,
  authorization, week-state decisions, IndexedDB, or network synchronization.
- Future backend work is a separate incremental migration plan. Preserve API
  and session compatibility until each backend module is migrated and verified.

### Post-WASM Stabilization Audit

The stabilization findings, parity matrix, runtime fixes, `edp-application`
proposal, and Node-to-Rust backend inventory are documented in
`docs/rust-duty-stabilization-audit.md`. Preserve the existing API/schema/session
contracts and unrelated work described by the desktop handoff above.

- Duty scoring now preserves legacy JavaScript `Number` behavior for supported
  numeric/string inputs, including null/missing and non-finite JS numbers across
  the JSON boundary. The TypeScript oracle uses independent test types and
  backend-shaped response fixtures.
- WASM output is included in Workbox precache. Startup failure offers a reload
  retry action. Frontend Docker now builds from repository context with a Rust
  WASM stage and a Node 22 bundle stage; root `.dockerignore` excludes env files.
- Vite is at 7.3.8 and `cross-spawn` at 7.1.2 to clear the two critical npm
  advisories. Other dependency advisories and existing lint/build warnings are
  listed in the audit report for a separate dependency maintenance pass.

### Initial Stabilization Handoff (2026-12-27)

- Branch remains `feat/rust-core`. Preserve the existing uncommitted GPUI/API
  files and all current Rust/WASM/frontend changes; do not commit or reset.
- The latest stabilization passed `cargo fmt --all -- --check`,
  `cargo test --workspace`, `cargo clippy --workspace --all-targets -- -D warnings`,
  `cargo check --workspace --all-targets`, `cargo check -p edp-wasm --target
  wasm32-unknown-unknown`, `npm test` (31 tests), `npm run build`, and
  `npm run lint` (155 warnings, 0 errors). The frontend Docker image also built
  successfully from the repository root.
- PWA precache includes the emitted hashed WASM file. Development and Nginx
  production asset requests returned HTTP 200 and `application/wasm`.
- At this initial pass, the audit report's remaining checks were an
  interactive browser click test for the startup retry and a sandboxed
  authenticated API payload capture; do not use or inspect `.env` credentials.
- The initial dependency audit reported 34 advisories (3 low,
  16 moderate, 15 high, 0 critical). Broad dependency upgrades remain separate.
- Docker main stack: `edp-frontend` maps host port 5173, `edp-backend` maps
  3000, and healthy `edp-postgres` maps 5432. The Vite proxy therefore reaches
  the Docker backend at `http://127.0.0.1:3000` and uses the Docker database.
- Keep Docker main on 5173. Start Vite dev separately with
  `cd frontend; npx vite --host 127.0.0.1 --port 5176`; current URL is
  `http://127.0.0.1:5176/`. The existing generated WASM package is used by this
  server; `npm run build:wasm` refreshes it when Rust sources change.
- Current dev page, backend root, and development WASM asset returned HTTP 200;
  WASM is served as `application/wasm`.

### Initial Integration Testing And Production Stabilization (2026-12-27)

- Baseline commit: `76b3a1a` (`feat: integrate shared Rust duty core and WASM`)
  captured all work present before this integration milestone. Milestone results
  and remaining limits are in `docs/edp-integration-testing-report.md`.
- The first workspace run passed Rust fmt and workspace tests (24 tests; the
  optional live backend contract test returned early because its URL variable
  was unset),
  Clippy, workspace check, wasm32 check,
  Vitest (31 tests), frontend production build, and the root-context Docker
  image build. ESLint exits 0 with 155 warnings.
- Playwright verified the real startup retry by blocking the first WASM request,
  seeing the failure view, clicking Retry, and observing a second WASM request
  and a mounted React tree. It also verified the service worker caches WASM and
  reloads the app shell offline without page errors.
- The production Nginx image returned SPA fallback 200, hashed JavaScript with
  immutable caching, service worker with `no-cache`, and WASM with HTTP 200 and
  `application/wasm`. The runtime image contains Nginx only and no Rust toolchain.
- Public classes and schedule API calls returned 200; unauthenticated
  `/api/auth/me` returned 401. At that point, authenticated duty data and role
  workflows remained untested. The local database follow-up below supersedes
  that status with authenticated results.
- The first stabilization pass moved Axios to 1.23.0, PostCSS to 8.5.35, and React
  Router to 7.18.8 within their existing major ranges. `npm audit` now reports
  26 advisories (3 low, 15 moderate, 8 high, 0 critical). At that pass,
  `cargo-audit` was not installed and the Compose stack was not restarted; the
  later local-database follow-up below records the Rust audit and backend-only
  container recreation.

### Authenticated Local Database Follow-up (2026-12-27)

- This supersedes the authenticated/API/PWA/security blockers above. `.env`
  host settings and the running Compose backend identify local database `edp`;
  PostgreSQL was healthy. No schema change or account reset was made. Existing
  admin and class accounts were used through official login routes.
- The live `edp-api` test now passes admin and `gvcn`, `ban_can_su`, and `co_do`
  login, `/api/auth/me`, and logout. Admin read classes, schedule, week 19, and
  session 1510. Its five real violation rows total `-45` in Rust/WASM, matching
  the backend aggregate.
- Role checks confirmed GVCN/ban cán sự class-scoped reads, 403 for admin and
  cross-role routes, and cờ đỏ `10A1` cannot read cờ đỏ session 1511 owned by
  `10A2`. Browser UI login and session restore worked; all four role pages were
  opened. Admin scoring preview rendered `-30` for a `-10` rule at quantity 3.
- A temporary `QAR*`/`QAD*` local fixture passed offline session create and
  violation add/update/delete retries, reload persistence, and backend/WASM
  parity (`-30`). The temporary class/account/session records were removed and
  the offline-duty setting was restored to `0`.
- A second temporary current-week fixture exercised the cờ đỏ React duty page
  while offline. The edit stayed local until reconnect, one sync returned 200,
  reload showed quantity 2 and score `-20`, and the exact QA week/classes/account
  were deleted afterward.
- Two production PWA builds were served at one local origin. The service worker
  and JS bundle updated, the unchanged WASM binary remained compatible and
  precached, and offline reload worked after update. Retry remained PASS.
- `cargo audit` scanned 731 locked crates with zero vulnerability advisories
  and three unmaintained warnings: `basic-toml`, `paste`, and `ttf-parser`.
  `npm audit` remains at 26 advisories (3 low, 15 moderate, 8 high, 0 critical).
- Auth route logs now omit session IDs; `edp-api` no longer owns a nested Tokio
  runtime, fixing the panic found by the live async test. Backend and frontend
  Compose containers were rebuilt separately; PostgreSQL and its volume were
  untouched. The current frontend is served on port 5173.
- At the time of this report, milestone edits were uncommitted after baseline
  `76b3a1a`; the current repository state is recorded below.

### Shared Rust Application Layer Milestone (2026-12-27)

Repository audit found branch `feat/rust-core`, `HEAD` `66ec91c` (`test:
complete local EDP integration verification`), and a clean worktree. The
integration follow-up is committed after baseline `76b3a1a`; older handoff and
report statements that called it uncommitted describe an earlier snapshot.

`edp-application` depends on `edp-core` and `edp-sync`. It owns the Duty queue
orchestration use case and ports for queue storage, gateway submission, and
time. It persists `syncing` before calling the gateway and records success,
retryable failure, or permanent failure using `edp-core` state transitions.
The coordinator reloads the queue after each operation, so successful earlier
work can unlock later work in the same session and stale selections are not
sent after reconciliation changes the queue. A delayed retry blocks later
operations for that session. Store and clock errors stop the run. The
application layer does not infer authorization from client-supplied owner data.

The coordinator is covered with fake ports. Rust clients can depend on the
crate, but production Rust queue and Duty gateway adapters do not exist yet.
The active frontend IndexedDB sync engine and Node offline routes remain in
service; no REST contract or PostgreSQL schema changed. WASM and UniFFI continue
to expose existing core functions directly because this use case requires
platform adapters.

See `docs/edp-application-architecture.md` for dependency diagrams and
`docs/rust-backend-migration-plan.md` for the module inventory and migration
sequence. Admin day/week screens exist in source but are not routed from
`frontend/src/App.tsx`; no route restoration or deletion was made. The current
frontend audit reports 26 advisories, including eight high. Three high package
paths remain in `npm audit --omit=dev`; no dependency update was applied.

### Duty Sync Production Adapter Audit (2026-12-27)

This audit started from commit `0c3d24c` with a clean worktree; all changes in
this section are the current uncommitted Phase 1 work.

Phase 1 expanded `edp-application` tests to 19 cases. The coordinator now
processes one operation per queue load, persists `syncing` before gateway
submission, reloads after each response, and returns both summary counts and
per-operation outcomes. Its clock can report failures. Tests cover empty/due
queues, terminal input states, load/save/clock failures, gateway outcomes,
retry ordering, independent-session progress, replay after uncertain local
persistence, and stale queue mutation during a gateway call. Payload business
validation and application-level domain-transition errors remain server/core
boundaries respectively; the latter cannot be reached from the current
`edp-sync` selector.

`docs/duty-sync-production-adapter-design.md` records the TypeScript IndexedDB
and Node contract comparison. The current Rust ports are insufficient for
production parity: they lack atomic queue claims, session/attachment hydration,
typed gateway receipts, and startup operation reconciliation. Cross-client
single-writer ownership is also unresolved. No production adapter or GPUI sync
wiring was added; Node remains authoritative and the TypeScript engine remains
active. No API, schema, frontend dependency, or npm lockfile changed.

### Offline Queue Ownership And Consistency Audit (2026-12-27)

This follow-up preserves all existing Phase 1 work above. Source/schema audit
verified `duty_offline_operations.operation_id` is a PostgreSQL primary key;
the ledger records operation type, session client alias, response JSON, and
timestamp, and its row is transactionally written with ledger-backed mutations.
The ledger has no request-payload hash and cascades with its client alias.
Same-ID/same-scope retry is protected; equivalent operations created separately
on two devices are not generally deduplicated. Session creation additionally
has a unique week/date/red-class constraint and violations have a unique
client UUID.

The audit recommends independent per-device queues for offline capture, with
one local worker per queue and a future server-side lease per resolved Duty
session before concurrent devices synchronize. The current backend does not
provide that lease or optimistic session revisions. The Rust selector also
allows a later operation to pass a permanent failed head, unlike TypeScript;
this must be resolved before Rust can drain an existing queue. A TypeScript
in-flight evidence cancellation race is documented. No production adapter,
Node/API/schema change, frontend sync change, or commit was made.

See `docs/offline-queue-consistency-architecture.md` for the ownership
comparison, evidence-based idempotency scope, failure matrix, invariants, and
backward-compatible backend changes proposed for a separately approved phase.

### Backend Sync Ownership Protocol Design Audit (2026-12-27)

Added `docs/backend-sync-ownership-protocol.md` for lease ownership/fencing,
operation payload integrity, revision checks, queue ordering, evidence
reconciliation, and backward-compatible rollout. Leases are proposed per
resolved persisted Duty session, with a monotonic fence checked atomically
with each protected mutation. The current operation ledger supports
same-operation replay but does not bind payloads; different IDs remain
distinct intents. TypeScript failed-head blocking and the Rust selector
mismatch are documented without changing either worker. Evidence compensation
requires stable attachment identity and durable reconciliation.

This milestone changed documentation only. No API, schema, Rust coordinator,
frontend sync, or production adapter changed. Lease duration/cadence, API
shape, create-session acquisition, revision coverage, canonical hashes,
failed-head resolution, evidence reference semantics, and rollout cohort are
BLOCKED for implementation planning. Next, resolve these decisions and write
route-level contract/transaction examples before an additive backend phase.

### Sync Protocol Decision Freeze And Route Contract Specification (2026-12-27)

Added `docs/sync-protocol-decision-register.md`,
`docs/sync-route-contracts.md`, and
`docs/sync-transaction-and-lock-order.md`. Concrete proposals include a 90s
lease/30s renewal using PostgreSQL time, atomic offline create+lease, opaque
epoch token plus monotonic fence, session revision for aggregate writes,
versioned canonical JSON request hashing, no silent failed-head skip,
immediate referenced state for today's Duty evidence upload, and server-side
installation cohorts. Every proposal still requires the owner approval stated
in the register.

The route audit followed Node handlers and SQL across offline and online Duty,
admin Duty edits/sign/delete, schedule, rules, daily bonus and absence
exemption routes. Six GET routes also call a helper that inserts missing daily
Duty sessions. Existing offline operation writes use DB transactions and the
operation ledger, while multiple direct online/admin writes do not atomically
cover mutation, signed-state reconciliation and audit log. File writes/deletes
also cross the SQL transaction boundary. The proposed common order is
week -> lease -> session(s) -> operation ID -> replay/hash -> revision/business
checks -> mutation -> ledger -> commit; completed same-ID replay validates
current lease/auth but ignores the old expected revision. Current routes must
not be partially enforced until they are migrated to one transaction model.

This audit changed documentation only. No API, schema, source, tests, Rust
coordinator, frontend sync, dependencies or runtime behavior changed. Its
remaining route-completeness questions are superseded by the source trace in
the following write-path audit; external client/deployment/DB access evidence
still remains BLOCKED.

### EDP Backend Write-Path Completeness Audit (2026-12-27)

Added `docs/backend-write-path-inventory.md` and
`docs/backend-protocol-coverage-matrix.md`; expanded
`docs/sync-route-contracts.md` and `docs/sync-transaction-and-lock-order.md`.
Source tracing confirmed all six route callers of the Duty session materializer,
the separate auto-create and manual backfill implementations, the live
frontend `/api/duty/create` caller, request-wide week-status middleware,
startup repairs, and the in-process scheduler. The inventory also covers
direct/admin Duty writes, rules import, schedule hierarchy and assignments,
gradebook/timetable/daily and weekly bonus, absence exemption, settings, period
score caches, and QA/maintenance SQL.

Current protocol coverage is incomplete for every writer. Offline violation
routes have transaction plus operation ledger but no lease/fence/revision/hash
or explicit row lock. Online/admin writes and background/materializer paths
can bypass that ledger; file effects and signed-state helpers cross transaction
boundaries. No external cron/job configuration or operator SQL is visible in
the checked-in source, so those remain BLOCKED rather than declared absent.
Class deletion is an additional destructive bypass: FK cascades can delete
persisted Duty rows and ledger aliases while evidence/signature files remain.

This milestone changed documentation only. Pre-existing uncommitted
documentation from prior milestones remains preserved. No API, schema, source,
test, Rust coordinator, frontend sync, dependency or production behavior was
changed. Implementation requires a common transaction boundary for all listed
writers, shared schedule-key/session locking, versioned scoring inputs,
evidence outbox/reconciliation, and an enforcement plan for scheduler,
maintenance and legacy clients.

### Backend Consistency Foundation Design (2026-12-27)

Added `docs/backend-consistency-foundation.md`,
`docs/session-materialization-design.md`,
`docs/scoring-versioning-design.md`, and
`docs/evidence-outbox-design.md`. The foundation classifies all W01-W29 by
domain, shared tables, target transaction boundary/locks, scoped version
impact, side effects, and writer dependencies. It specifies bounded local
transactions rather than a system-wide transaction and keeps lease/fencing as
a later enforcement layer.

Session creation was initially proposed to use a schedule-key lock. The later
readiness audit found PostgreSQL's unique `(week_id,date,red_class)` index is
the duplicate arbiter and no key advisory lock is needed; a week `FOR SHARE`
lock is proposed only to serialize effective-assignment reads with schedule
save. GET-triggered creation is retained during the consistency rollout for
compatibility pending owner decision on explicit initialization. Startup,
multi-replica scheduler, backfill, offline create and `/api/duty/create` use
the same materializer. Scoring uses scoped session, assignment, week-state,
rules, timetable, policy, calendar and score-input versions, with derived
caches published only from a still-current input snapshot. Evidence and
signature bytes are proposed to use transactional lifecycle/outbox records and
idempotent post-commit reconciliation.

Class deactivation/deletion, historical retention, GET semantics, version
conflict behavior, cache close behavior, attachment retention and backfill
policy remain owner decisions. No schema, API, source, runtime behavior,
dependency, migration or test changed. Existing uncommitted work was preserved.
Verification was documentation cross-reference and W01-W29 coverage review;
no tests were run for this design-only milestone.

### Session Materialization Implementation Readiness Audit (2026-12-27)

Added `docs/session-materialization-implementation-plan.md` and
`docs/session-materialization-test-plan.md`; updated
`docs/session-materialization-design.md`. Source tracing covered the six GET
callers, startup/midnight scheduler, backfill CLI, online create and offline
create/claim, plus PostgreSQL constraints and schedule assignment updates.

The unique index on `(week_id,date,red_class)` is sufficient to arbitrate
concurrent session inserts under PostgreSQL; `WHERE NOT EXISTS` is not itself
a lock. No schedule-key advisory lock is proposed. A week `FOR SHARE` lock is
proposed only when reading effective assignments, because schedule save takes
`FOR UPDATE` on that same week row. Materialization is insert-if-absent and
must preserve an existing session. The audit also found GET materialization
is not consistently awaited, backfill does not reject closed weeks, offline
create accepts client `created_at`, and alias conflict paths do not all verify
existing mappings. Session rows do not snapshot school year/semester, and the
current week update route can change `month_id` when session dates remain the
same; historical period attribution needs a separate owner policy.

Readiness is **BLOCKED** for complete W01-W05 implementation pending owner
decisions on alias ownership/conflicts, timestamp compatibility, GET
failure/timing, backfill closed-week policy and deletion races. No source,
API, schema, migration, test code or runtime behavior changed. Verification
was source/SQL trace, W01-W05 crosswalk and documentation consistency review;
tests were specified but not run.

### Owner Decisions And School-Year Lifecycle Alignment (2026-12-27)

Historical status at this milestone; the owner later closed the annual purge
boundary and the technical lifecycle decisions in the final closure entry.

Recorded the owner's choices in
`docs/session-materialization-decision-register.md`: SM-01=B, SM-05=A,
SM-06=A, SM-07=A, SM-08=C, SM-10=C, SM-12=C, SM-13=A*, SM-14=B and
SM-15=A*. SM-01/05/06/07/08/10/12/14 are policy-approved. SM-13/15 are
approved for the active school year but remain `NEEDS_CLARIFICATION` at the
year-end purge boundary. SM-09 timestamp storage, SM-11 reopen/repair audit,
and SM-16 delete/reset recovery remain `BLOCKED_BY_SOURCE`.

Source review found no checked-in school-year reset/runbook or class reset
seed command. Account reset scripts only change credentials/PINs; account/admin
seed scripts do not seed classes. `initDb()` upserts the fixed 2026-2027,
semester 1 and 09/2026 hierarchy, so it can recreate that hierarchy after
deletion. Classes are globally name-unique with no school-year ID; session
aliases and operation ledger have no generation key and cascade with deleted
sessions. Class/session delete cascades database metadata but does not clean
duty evidence/signature bytes. Existing week reopen/close endpoints update a
single mutable `closed_at` rather than retaining a reset/repair event history.

G1 remains **BLOCKED**. Owner policy for GET, closed-week repair and
prospective deactivation is resolved, but tombstone/reset generation, stale
offline request rejection, filesystem reconciliation, the actual annual reset
sequence, startup seed behavior and PostgreSQL lifecycle tests are unresolved.
This milestone changed documentation only. Source/API/schema/migration/runtime
were not changed; no tests or database operations were run. Cross-reference,
writer coverage, link and whitespace checks plus `git diff --check` remain the
verification scope.

### Session Materialization Owner Decision Freeze And Gate (2026-12-27)

Added `docs/session-materialization-decision-register.md` and
`docs/session-materialization-implementation-gates.md`; updated the session
materialization design/implementation/test plans. The register distinguishes
`OWNER_REQUIRED`, `ENGINEERING_DECISION`, `BLOCKED_BY_SOURCE` and `APPROVED`;
no item is marked `APPROVED` because no owner confirmation was supplied.
Engineering proposals include no advisory lock for the session key, valid
non-null date validation, week `FOR SHARE` only for effective-assignment
coordination, explicit alias conflict failure, and insert-if-absent preservation.

Gate G1 for W01-W03, G2 for W04-W05 and G3 for W06-W14 are all BLOCKED.
Unresolved policy covers GET side effects/wait/error mapping, alias claim
authority, offline timestamp semantics, closed-week backfill, class
deactivation, historical period attribution and delete/recreate/retention.
Source shows FK cascades remove database references on session/class delete,
but evidence/signature bytes have no outbox cleanup and deletion has no durable
tombstone. The W01-W05 target rows in the consistency foundation, inventory
crosswalk and coverage matrix were aligned to the no-advisory-lock design.
No source, API, schema, migration, runtime behavior or tests changed. Document
links, writer scope and whitespace were checked; `git diff --check` was clean.

### School-Year Lifecycle And G1 Reassessment (2026-12-27)

Historical status at this milestone; the final lifecycle closure entry below
supersedes its open-decision list.

The owner's later confirmation supersedes the preceding waiting state:
SM-01=B, SM-05=A, SM-06=A, SM-07=A, SM-08=C, SM-10=C, SM-12=C and SM-14=B
are `APPROVED`. SM-13=A* and SM-15=A* are approved for in-year archive/
tombstone behavior but remain `NEEDS_CLARIFICATION` for annual reset/purge
scope. SM-09 timestamp storage and SM-11 reopen/repair audit remain
`BLOCKED_BY_SOURCE`.

The lifecycle audit found no school-year reset/runbook or class seed command in
the repository. Account reset scripts only reset credentials/PINs. `initDb()`
still upserts fixed 2026-2027/09-2026 hierarchy. Classes are global-name unique
and not year-scoped; aliases/operation IDs have no generation marker. FK
cascades delete DB references but not evidence/signature bytes. A reopened
week is also interpreted inconsistently: the GET path uses synchronized week
status, while `dutyAutoCreate.isWeekClosed()` treats any `week_closings` row as
closed even when `closed_at` is NULL; backfill does not check closure.
The owner-approved reopen -> repair -> reclose path therefore also needs an
engineering correction and PostgreSQL test for reopened-week adapter parity.

G1 remains **BLOCKED** by absent reset source/epoch/tombstone/file
reconciliation, startup default behavior and lifecycle tests. No code, API,
schema, migration or runtime behavior changed. No tests or database operations
were run; only source/document trace and documentation checks were performed.

### School-Year Lifecycle, Reset And Bootstrap Design (2026-12-27)

Added [`docs/school-year-lifecycle-architecture.md`](docs/school-year-lifecycle-architecture.md),
[`docs/year-end-reset-design.md`](docs/year-end-reset-design.md),
[`docs/school-year-bootstrap-design.md`](docs/school-year-bootstrap-design.md),
[`docs/school-year-reset-test-plan.md`](docs/school-year-reset-test-plan.md),
and [`docs/school-year-lifecycle-decision-register.md`](docs/school-year-lifecycle-decision-register.md).
The proposal uses one active writer generation and a server-controlled
monotonic epoch; operation envelopes carry year and generation and the backend
validates these with operation identity/hash and lease/fence before mutation.
Durable closed-generation receipts must outlive session alias/ledger purge.
Reset is resumable with preflight, cutoff/drain, snapshot, bounded FK-scoped
database work, committed file-outbox reconciliation and final verification.
Seed uses a stable batch ID, year-scoped class identity and post-seed
validation before activation.

Source trace confirms `initDb()` runs at every server startup and upserts the
fixed 2026-2027, semester 1 and 09/2026 hierarchy; startup after deleting those
rows can recreate them. Class names are globally unique and classes lack
`school_year_id`; class, session, alias and ledger deletion cannot define
complete year scope. Summary/cache tables use text period keys without
hierarchy FKs. Duty, absence and support files are outside SQL transaction
state, while FK cascades can erase metadata and operation ledger references.
No checked-in annual reset workflow or class seed command exists. Retention,
queue disposition, account/class rollover, support policy, external operator
SQL and production FK state remain owner/source blockers.

Updated the session materialization decision register with SM-21 and aligned
G1 gates, backend consistency foundation, write-path inventory, protocol
coverage matrix and session materialization design. G1 remains **BLOCKED**
until owner lifecycle choices, generation and receipt storage, reset source,
startup behavior, file reconciliation, compatibility rollout and PostgreSQL
recovery tests are resolved. This milestone changed documentation only. No
source, API, schema, migration, database, seed/reset or runtime behavior was
changed; no tests or database operations were run.

### Owner Confirmation: Complete School-Year Purge (2026-12-27)

The owner explicitly approved **SY-03** and **SY-09**. At year end, all
old-year operational records must be deleted from the active EDP database,
including classes, assignments, Duty sessions, violations, scoring,
attendance/absence, reports, caches, aliases, operation ledgers and every
other school-year-specific record. Active EDP must not provide a queryable
historical school-year archive. Old-year evidence, signatures, absence
evidence and all other school-year-specific attachment bytes and metadata must
also be deleted. Reset cannot complete until committed idempotent cleanup and
full database/filesystem zero-old-year verification pass.

Only explicitly identified platform-level data needed for the next year
survives, including platform identities/credentials and global configuration
where applicable. Class/account associations and the authoritative seed
manifest still need SY-10/SY-12 decisions. The backend retains only a minimal
platform monotonic generation high-water mark to reject stale requests before
operation lookup; old-year aliases, ledgers, receipts and payload hashes are
purged. Old-generation retries receive `GENERATION_CLOSED`, including retries
whose original response was lost. New-year class names may repeat with new
immutable class IDs after old identities are purged.

Backups are separate from active EDP and are not an in-app archive. SY-15 now
requires encrypted backup and isolated restore verification; deployment must
configure destination/access/retention or reset stays blocked. SY-02/08/10/12/13
are closed technical decisions recorded in the lifecycle register. SY-07/SY-11
remain source/deployment inventory tasks. G1 remains **BLOCKED** because the
generation fence, deployed FK/storage inventory, file reconciler, startup
gating and PostgreSQL recovery tests are not implemented or verified.
Documentation only; no source, API, schema, migration, database or runtime
behavior changed.

### Final Lifecycle Design Closure And Implementation Handoff (2026-12-27)

The owner-approved purge policy remains unchanged: no old-year operational
database records or managed files remain in active EDP, and no in-app
historical archive exists. Platform identities/configuration needed for the
next year survive; classes receive new IDs even when display names repeat.
Only the platform generation high-water control survives from old-year
fencing; old aliases, operation ledgers and receipts are purged. Old-generation
requests are rejected before any alias/session/operation lookup.

Closed technical decisions: SY-02 queue handling drains/requires explicit
discard for reachable devices before cutoff; server-side syncing/unknown work
blocks, while unreachable local queues are handled by generation fencing and
clear/rebootstrap on return. SY-10 keeps account identities, clears old class
links and reapplies a verified roster mapping without name matching. SY-12
requires a versioned manifest, batch ID/digest and approved scoring snapshot;
no silent scoring-rule inheritance. SY-13 keeps scheduled maintenance active
through all reset, seed, account, score, permission and zero-old-year checks;
no fixed duration. SY-15 requires encrypted external backup and isolated
restore verification before purge; destination/access/retention are deployment
configuration and not an in-app archive. SY-07/SY-11 remain source/deployed
environment audit tasks, not unresolved policy questions.

Added [`docs/school-year-lifecycle-implementation-plan.md`](docs/school-year-lifecycle-implementation-plan.md)
as the phase-by-phase source handoff: deployed inventory and backup setup;
lifecycle schema/startup gate; backend mutation fence; Node/Rust queue
contract; materialization; DB purge; outbox/filesystem; idempotent seed,
account mapping and scoring; admin workflow; staged rollout/recovery. It names
actual source paths, proposed migrations/routes, lifecycle->week->lease->session
lock order, tests and per-phase DoD. The maintenance announcement has a
pre-cutoff sync/discard window; after cutoff every mutation is rejected.

No owner policy remains open in SY-02/03/08/09/10/12/13. Every mutation also
carries a server-signed generation capability bound to installation/class/year;
it supplements session authentication and prevents an old queue from changing
only its generation field. SY-15 requires the
specified deployment configuration. G1 remains **BLOCKED** pending source and
deployed catalog/runbook/file-root audit, schema/API implementation, full
generation enforcement, and recovery/zero-row/zero-file tests. This closure
changed documentation only; no source, API, schema, migration, database,
runtime, reset or seed action was performed. No commit was created.

