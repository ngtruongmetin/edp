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

### Shared Duty Core Direction (2026-12-26)

- The agreed client targets are desktop GPUI (direct Rust), Android/iOS (UniFFI),
  and the existing React web app (WebAssembly boundary).
- Node/Express remains authoritative for authentication, authorization, request
  validation, and persistence. Client core results never bypass server checks.
- `edp-core` currently contains schedule DTOs and duty queue operation
  transitions/retry. `edp-sync` selects due operations in per-session order.
  `edp-mobile-ffi` exposes queue transitions, but no WebAssembly crate or browser
  bindings exist yet.
- Existing duty behavior lives across `frontend/src/offline/duty`, backend duty
  routes, and role-specific pages. Audit these contracts before moving or
  duplicating rules. Keep boundary adapters thin and preserve current wire
  payloads.
- Port pure, deterministic duty domain rules and state transitions to Rust with
  parity tests. Do not port dashboards first. Full offline duty editing and
  native Passkey remain out of scope; do not change DB schema or Docker setup.
- WebAssembly is the selected web bridge. Determine the smallest workspace
  boundary for browser exports after inspecting existing build/tooling; do not
  put browser APIs, HTTP, storage, or UI dependencies in `edp-core`.

### Next Agent Prompt

```text
Continue EDP Rust Core in C:\Users\DDEVT\Desktop\edp. Read AGENTS.md and the
Rust Core Desktop Handoff plus Shared Duty Core Direction at the end of
CONTEXT.md. Inspect git status first, stay on feat/rust-core, and preserve every
existing change.

Goal: evolve Rust into the shared client-side duty domain core for GPUI desktop,
Android/iOS through UniFFI, and the existing React web app through WebAssembly.
Node/Express remains authoritative for auth, authorization, validation, and
persistence; do not make the Rust client core an authorization boundary.

First map the existing duty rules and contracts in edp-core, edp-sync,
edp-mobile-ffi, frontend/src/offline/duty, role-specific duty pages, and backend
duty routes. Report a concise implementation plan, then implement the agreed
core and thin platform bridges. Move only pure deterministic rules/state
transitions into edp-core, preserve existing API payloads, and add parity tests
against current behavior. Do not start by porting all four dashboards.

Keep GPUI, browser APIs, HTTP, storage, and platform code out of edp-core. Keep
full offline duty editing and native Passkey out of scope; do not change DB
schema or Docker configuration. Do not inspect or expose .env or credentials.
Do not commit. Run cargo fmt --all -- --check, cargo test --workspace,
cargo clippy --workspace --all-targets -- -D warnings, and
cargo check --workspace --all-targets.
```

