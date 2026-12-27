# EDP Rust Duty Core Stabilization Audit

Date: 2026-12-26

## Executive Summary

The current scoring path is isolated in `edp-core`, exposed through wasm-bindgen,
and called by the migrated React scoring helpers and duty screens. This audit
verified five concrete issues and fixes them in this milestone:

- Rust's decimal parser disagreed with JavaScript `Number()` for supported
  strings such as `0x10`, binary/octal prefixes, and non-decimal invalid forms.
- Workbox's precache list omitted the WASM asset, so the offline app shell could
  mount without the scoring module it requires.
- The frontend Docker context excluded the Rust workspace and its Node image had
  no Rust toolchain, so `npm run build` could not generate WASM in Docker.
- WASM startup failure had no retry action.
- The frontend lockfile contained critical advisories in direct Vite and
  transitive `cross-spawn` versions.

API routes and payloads, database schema, backend authorization, and existing
GPUI/API work remain unchanged. Node/Express continues to own authoritative
validation, scoring, and writes.

## Duty Parity

| Behavior | TypeScript/API behavior | Rust/WASM behavior after stabilization |
| --- | --- | --- |
| Effective quantity | Use finite `effective_quantity`; otherwise `max(quantity - exempted_quantity, 0)` | Same, including null, omitted fields, and JS numeric-string conversion |
| Exempted quantity | `max(Number(value || 0), 0)` | Same for supported numeric, string, boolean, null, and missing inputs |
| Violation score | `Number(score_delta || 0) * effective quantity` | Same; malformed numeric strings remain NaN as in JS |
| Session display total | Sum violation points and supplied bonus | Same through `duty_total_score_json` |
| Backend detail payload | `{ session, week, violations }`; violation rows include `quantity`, `exempted_quantity`, `effective_quantity`, and resolved `score_delta`; bonus is `session.bonus_points` | Adapter passes these existing fields without changing wire payloads |

Backend source of truth is `backend/utils/absenceEvidenceScoring.js`: sum
approved exemption logs, clamp effective quantity to zero, use the violation's
score snapshot before current rule score, then aggregate session bonus. Detail
routes return the resolved effective quantity and score delta, which the client
uses directly. Period rankings and base/weekly bonus totals remain server-owned.
The route-shaped fixture follows those SQL aliases and `res.json` structure;
this audit did not make an authenticated live API request or inspect credentials.

The parity suite runs the generated Node WASM binding, not a Rust-native
substitute. Its TypeScript oracle has independent types and copied legacy
behavior. The browser adapter preserves non-finite JavaScript numbers through
the JSON boundary. Cases cover zero/partial/full/excess exemption, server
effective quantity, null, omitted/undefined serialization, numeric and radix
strings, invalid strings, Infinity/NaN, backend-shaped detail payloads, and
bonus totals.
Arrays/objects are excluded because the production TypeScript score input type
does not permit them.

Remaining parity gap: none identified for supported scoring input types. Queue
state coverage is narrower than scoring coverage; completed transitions,
re-entered syncing, retry counter saturation, and extreme timestamps remain
useful additions.

## Runtime Reliability

- Bootstrap awaits `initializeDutyCore()` before loading/mounting the React app.
- On initialization failure the root displays a retry action that reloads the
  page, avoiding cached failed ES module state.
- Vite emits the `.wasm` asset under `fe-assets`; Nginx serves that directory as
  static immutable assets. Workbox precaches `.wasm` along with the JS shell.
- Docker now builds from the repository root. A Rust 1.100.1 stage builds the
  web WASM package; a Node 22 stage installs the frontend lockfile, consumes that
  package, runs `build:frontend`, and the existing Nginx stage serves `dist`.
  All three base image references are pinned by digest.
- Root `.dockerignore` excludes environment files, node_modules, target, and
  generated output from the frontend image build context. No environment file
  was inspected.
- Docker image build succeeded; the built image served the precached WASM URL
  with HTTP 200 and `application/wasm`.

## Repository Quality

- `edp-core` remains free of UI, HTTP, database, browser, and platform crates.
- `edp-wasm` remains a JSON-in/number-or-binding-error boundary. UniFFI scoring
  methods use `Result`; existing queue UniFFI methods retain their JSON error
  object output for compatibility. Android/iOS apps are not present.
- `wasm-pack` and Vitest are pinned through `frontend/package-lock.json`;
  `Cargo.lock` pins Rust dependencies. Generated web and Node packages are
  ignored. `build` generates web bindings then invokes `build:frontend`; Docker
  invokes `build:frontend` after copying the package from the Rust stage.
- Vite is updated to 7.3.8 and transitive `cross-spawn` to 7.1.2, removing both
  critical advisories without a major-version upgrade. The current lockfile
  still reports 34 advisories (3 low, 16 moderate, 15 high, zero critical);
  unrelated dependency remediation is deferred.
- ESLint exits successfully with 155 existing warnings. No new warning is
  expected from the scoring adapter or parity test.
- Production build still reports an existing large `App` chunk and stale
  Browserslist data. These are unrelated to the WASM correctness fixes.
- No browser automation dependency is present. Development and production WASM
  asset requests were checked over HTTP, but the failure-view retry button has
  not been click-tested in a real browser.

## Application Layer Follow-up

The subsequent milestone added `edp-application` for a Duty offline queue
orchestration use case. It depends on `edp-core` and `edp-sync`; ports cover
queue storage, gateway submission, and time. The coordinator persists state
transitions around gateway calls and delegates transitions and retry delays to
`edp-core`.

No production Rust queue or gateway adapters have been added. The frontend
IndexedDB engine and Node endpoints remain active. Future adapters must preserve
operation IDs and idempotent REST behavior; the gateway maps backend/network
errors to retryable or permanent failures. Authorization, week status,
ownership, rule eligibility, and transactions remain server-side. See
`docs/edp-application-architecture.md` and
`docs/rust-backend-migration-plan.md` for current architecture and migration
sequence.

## Application Layer Proposal (historical)

Do not add `edp-application` yet. `edp-core` currently exposes pure scoring and
queue state operations; a new layer would only forward calls without owning a
shared use case.

When a workflow is shared across platform adapters, use this dependency shape:

```text
edp-core <- edp-application <- inbound adapters (Axum, GPUI, WASM, UniFFI)
                    ^
                    +-- infrastructure adapters (SQLx/PostgreSQL, files, HTTP)
```

`edp-application` would contain use cases, application errors, and narrow ports
such as duty repository, clock, ID generation, and file access. Infrastructure
implements those ports; core knows none of them. Desktop/WASM/UniFFI should call
application services only for actual orchestration, while pure scoring can
continue calling `edp-core` directly. Axum handlers map current request/response
contracts to use cases; SQLx adapters keep the existing PostgreSQL schema.

Test core rules with unit/property cases; test use cases with fake ports; test
SQLx and Axum adapters against PostgreSQL fixtures and request/response contract
tests. Introduce this crate alongside the first cross-adapter workflow, not as a
pass-through layer for existing scoring.

## Node Backend Migration Inventory

| API namespace | Route declarations | Main responsibilities |
| --- | ---: | --- |
| `/api/auth`, `/api/account`, `/api/passkeys` | 4 / 3 / 6 | Login/logout/session profile, password/PIN, WebAuthn registration/authentication; `express-session` backed by `connect-pg-simple` |
| `/api/rules`, `/api/classes`, `/api/schedule` | 9 / 7 / 16 | Rule and class management, schedule reads/writes, calendar periods and assignment history |
| `/api/duty`, `/api/duty/offline` | 81 / 11 | Duty sessions, violations, signatures/evidence, reports/rankings/adjustments, offline bootstrap and idempotent queued operations |
| `/api/bonus`, `/api/absence-evidences` | 20 / 9 | Bonus imports/reports and evidence review/exemptions, including spreadsheets and files |
| `/api/support` | 10 | Tickets, messages, notifications, and attachments |
| `/api/ai`, `/api/v1/gvcn/ai`, `/api/system-settings` | 6 / 1 / 7 | Google GenAI, GVCN reports, and system configuration |

These are `router.*` declarations in module source; dynamic period loops can
expose more concrete URLs. Generate the complete method/path/role table from the
route modules for any route-by-route migration instead of maintaining a second
handwritten routing registry.

The backend uses a shared `pg.Pool`, plus `backend/db.js` compatibility helpers
that adapt legacy query placeholders/results using AsyncLocalStorage. Route
modules contain substantial direct SQL; there is no consistent repository
layer. Manual transactions occur in duty/offline, schedule, absence-evidence,
and support workflows. `dutyAutoCreate` runs a startup repair and scheduled
creation job. Uploads use Multer and filesystem-backed `backend/assets` for duty
evidence/signatures and support files. Other integrations include Google GenAI,
SimpleWebAuthn, and ExcelJS/XLSX.

Recommended migration sequence:

1. Freeze route contracts and add PostgreSQL integration tests; keep the current
   schema, cookie/session semantics, and Node deployment available.
2. Move isolated read paths by namespace, then small rule/class/schedule writes,
   routing each path to one backend and keeping Node as rollback.
3. Migrate transactional duty/offline and absence-exemption workflows with
   idempotency and concurrency tests; never dual-write.
4. Move uploads/spreadsheets and external integrations with shared storage and
   explicit failure/retry behavior.
5. Migrate authentication/passkeys last, after proving cookie and PostgreSQL
   session compatibility. Ensure the duty scheduler has one active owner during
   every cutover.

## Verification

Run from the repository root:

```powershell
cargo fmt --all -- --check
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
cargo check --workspace --all-targets
cargo check -p edp-wasm --target wasm32-unknown-unknown
cd frontend
npm test
npm run build
npm run lint
cd ..
docker build -f frontend/Dockerfile -t edp-frontend-stabilization-audit .
```

The final checks passed: workspace tests (11 `edp-core` tests), 31 Vitest parity
tests, workspace Clippy/check, wasm32 check, frontend build, and Docker image
build. Lint exited 0 with 155 warnings. Development and Nginx-served production
WASM assets returned HTTP 200 with `application/wasm`; the service-worker
manifest contains the hashed WASM asset. The root Docker context is filtered by
`.dockerignore`; environment files are excluded. Interactive retry remains a
manual browser check because no browser test package is installed. No
authenticated live API request was made; route-shaped parity fixtures follow
the checked route implementation. Do not commit.

## Integration Follow-up (2026-12-27)

- Playwright was available in the environment. Against a fresh production Nginx
  image, a forced first WASM request failure showed the retry error view; clicking
  Retry made a second WASM request and mounted the app. The service worker then
  cached the hashed WASM asset and an offline reload mounted the app shell without
  page errors. This validates app-shell/WASM availability only, not offline duty
  operations or sync.
- A remaining admin add-violation score preview in TypeScript was routed through
  the WASM adapter. No other `score_delta * quantity` scoring expression remains
  in the React source after the follow-up scan.
- Same-major updates moved Axios to 1.23.0, PostCSS to 8.5.35, and React Router
  to 7.18.8. Vitest, lint, frontend build, and Docker build passed afterward.
  The current npm audit is 26 advisories (3 low, 15 moderate, 8 high, 0 critical);
  remaining package paths are listed in `docs/edp-integration-testing-report.md`.
- At the initial pass, public `/api/classes` and `/api/schedule/all` returned
  200 and unauthenticated
  `/api/auth/me` returned 401. `EDP_API_BASE_URL` was unset during workspace tests,
  so the optional live Rust API test returned early. Authenticated duty parity
  and role regression remain blocked; no credentials or database writes were
  used. `cargo audit` is not installed.

## Local Database Follow-up (2026-12-27)

- The worktree was checked before local testing. `.env` host settings and the
  running Compose backend identified local database `edp`; PostgreSQL was
  healthy. No account reset or schema change was made. Existing admin and class
  role password hashes were used through the official login routes.
- Auth success and `/auth/me` logs were changed to omit session IDs. The local
  backend image was rebuilt and its container was recreated. The frontend was
  later rebuilt and recreated separately. PostgreSQL and its volume were left in
  place.
- The live test exposed and fixed `edp-api` dropping an internally owned Tokio
  runtime inside the async caller. API methods now await reqwest on the caller's
  runtime and Tokio is test-only; workspace and live authenticated tests pass.
- The live `edp-api` test ran with process-only environment variables and passed
  admin plus `gvcn`, `ban_can_su`, and `co_do` login, `/auth/me`, and logout.
  Admin read 41 classes, four schedule weeks, and week 19. A real five-violation
  payload from session 1510 produced `-45` in backend aggregate and WASM.
- Role checks verified own-class week reads, 403 on admin/cross-role routes, and
  404 when cờ đỏ class `10A1` requested cờ đỏ session 1511 owned by `10A2`.
- A temporary `QAR*`/`QAD*` fixture exercised offline session create and
  violation add/update/delete with duplicate operation retries. Reload returned
  the updated quantity; WASM and backend aggregate both returned `-30`. The
  temporary classes and cascading data were deleted, and
  `offline_duty_enabled` returned to its original value `0`.
- A second temporary current-week fixture exercised the cờ đỏ React duty page
  offline. Its edit stayed local until reconnect, one sync returned 200, and
  reload showed quantity 2 and WASM score `-20`. The exact QA week, classes,
  account, session, and violation were removed afterward.
- Playwright checked the admin, GVCN, ban cán sự, and cờ đỏ pages. Admin login
  survived reload; the scoring preview showed `-30` for a `-10` rule at quantity
  three without submitting a write. The baseline and current PWA builds were
  served at the same local origin; the worker and JS bundle changed while the
  WASM binary remained identical, then offline reload succeeded.
- `cargo audit` scanned 731 locked dependencies with zero vulnerability
  advisories and three unmaintained warnings (`basic-toml`, `paste`, and
  `ttf-parser`). The npm audit remains at 26 advisories (3 low, 15 moderate,
  8 high, 0 critical); details are in the integration report.
