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

