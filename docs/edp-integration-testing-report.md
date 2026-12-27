# EDP Integration Testing Report

Date: 2026-12-27

## Git State And Changes

- Branch: `feat/rust-core`.
- Before milestone: 22 modified and 8 untracked files were present. The
  30-file baseline was committed as
  `76b3a1a` (`feat: integrate shared Rust duty core and WASM`). This includes
  earlier GPUI desktop/API work as well as shared duty core, WASM, frontend,
  Docker, and prior audit changes. No `.env` or generated binding/build output
  was staged.
- Immediately after baseline commit: the worktree was clean. Final worktree
  state after this milestone: modified `CONTEXT.md`,
  `backend/modules/auth/routes.js`, `crates/edp-api/src/lib.rs`,
  `crates/edp-api/Cargo.toml`, `crates/edp-api/tests/live_backend.rs`,
  `crates/README.md`,
  `docs/rust-duty-stabilization-audit.md`, `frontend/package-lock.json`, and
  `frontend/src/pages/admin/AdminDutyManage.tsx`; untracked
  `docs/edp-integration-testing-report.md`. These milestone edits are not
  committed.
  Generated `frontend/dist`, generated WASM packages, and Cargo build output are
  ignored. The local backend and frontend service containers were rebuilt and
  recreated separately; the PostgreSQL container and its volume were not
  recreated.
- `git diff --check` passed before the baseline commit and after the tracked
  handoff edit. The new report was also checked for trailing whitespace.

## React And WASM Call-Site Audit

`frontend/src/main.tsx` awaits `initializeDutyCore()` before loading the app.
`frontend/src/dutyCore.ts` is the browser adapter; `scoringInputJson` preserves
supported JavaScript numeric coercion values across JSON serialization. No
production TypeScript scoring fallback was found. `violationQuantityLabel`
remains presentation formatting.

| React surface | Rust/WASM exports used | Input and use | Status |
| --- | --- | --- | --- |
| `AdminDutySessionModal` | `duty_total_score_json`, via `dutyTotalScore` | Existing violation detail fields and bonus; displayed total | PASS: opened through an authenticated linked support ticket; rendered total matched its one-violation backend payload |
| Admin duty management and weekly summary | `score_violation_json`, via `effectiveViolationScore` | `quantity`, exemptions/effective quantity and resolved score delta; displayed aggregate | PASS: admin detail/aggregate parity and `/admin/weekly-summary` UI loaded week 19 |
| Admin duty management add-violation preview | `score_violation_json`, via `effectiveViolationScore` | Selected rule score and draft quantity; displayed score preview | PASS in browser: `-10` at quantity 3 rendered `-30`; no write submitted |
| Legacy admin duty day/week pages | Effective/exempt quantity exports, via quantity label | Violation quantity and optional exemption fields | NOT TESTED: these modules are not routed/imported by `App.tsx` |
| GVCN dashboard | Score and effective/exempt quantity exports | Duty detail rows and class summary | PASS: authenticated page mounted; own-class API reads returned successfully |
| Ban cán sự dashboard | Score and effective/exempt quantity exports | Duty detail rows and class summary | PASS: authenticated page mounted; own-class API reads returned successfully |
| Cờ đỏ dashboard | `duty_total_score_json`, `score_violation_json` | Current week and historical detail fields | PASS: dashboard and historical week 19 mounted; current session endpoint returned its no-current-session response without page errors |
| Cờ đỏ duty page | `duty_total_score_json`, `score_violation_json` | Actual session violations and bonus; displayed per-item and total | PASS: authenticated detail mounted; API and score parity passed |
| Cờ đỏ assistant | `score_violation_json`, `duty_total_score_json` | Assistant confirmation items and resolved rule score | PASS: authenticated assistant route loaded historical session 1510 and its API calls returned 200 |

Rust/WASM parity tests cover zero, negative and positive values, exemption
clamping, explicit/missing/null effective quantity, numeric and radix strings,
invalid strings, NaN/Infinity, backend-shaped detail fields, bonus totals, and
invalid JSON. Vitest executes the generated Node WASM binding against an
independent TypeScript oracle (31 tests). No scoring mismatch reproduced.

Backend duty detail routes return `{ session, week, violations }`; violations
include `quantity`, SQL-derived `exempted_quantity` and `effective_quantity`,
and `COALESCE(score_delta_snapshot, current rule score_delta)` as
`score_delta`. Bonus is `session.bonus_points`. The authoritative backend
calculation in `backend/utils/absenceEvidenceScoring.js` uses approved stored
exemptions and snapshots. This milestone did not submit client score data or
change those routes.

## API And Business Data

- **PASS:** Public `/api/classes` and `/api/schedule/all` returned HTTP 200.
- **PASS:** `/api/auth/me` without a session returned HTTP 401.
- **PASS:** `crates/edp-api/tests/live_backend.rs` ran against the configured
  local API. It verified public classes/schedule, unauthenticated 401, admin
  login/session identity, and `gvcn`, `ban_can_su`, and `co_do` login/session
  identity through the official session endpoints, then logged out.
- **PASS:** Authenticated admin reads returned 41 classes, four schedule weeks,
  and 246 week 19 sessions. Actual session 1510 returned five violation rows;
  backend aggregate score and Rust/WASM score both equaled `-45`.
- **PASS:** GVCN and ban cán sự week 19 reads were restricted to their own
  `10A1` duty class even with a different class supplied as a query parameter.
  Cờ đỏ class `10A1` read its own session 1510 (200) and could not read class
  `10A2` session 1511 (404). All three class roles received 403 on an admin duty
  route; GVCN and ban cán sự also received 403 on each other's role route.
- **PASS:** A controlled offline-duty CRUD cycle used temporary `QAR*`/`QAD*`
  classes and a bcrypt-hashed QA account. Session create, violation add, update,
  and delete retries were idempotent; reload returned the updated quantity; the
  WASM total matched the backend aggregate at `-30`. The temporary classes and
  cascading duty records were deleted, and `offline_duty_enabled` was restored
  to its original value `0`. No existing class or duty record was changed.
- **PASS:** A separate temporary current-week QA fixture exercised the React
  cờ đỏ duty page while offline. Its violation stayed local before reconnect;
  reconnect sent one successful sync request, API reload returned quantity 2,
  and the UI/WASM score was `-20`. The QA week, classes, account, session, and
  violation were deleted, and the setting remained `0`.
- **PASS:** No account reset or permanent test account was needed. Credentials
  were sourced only for the test process and were not written to source or
  reports.

## Browser, Retry, And PWA

- **PASS:** Playwright opened the fresh production Nginx image. With service
  workers blocked, the first WASM request was intercepted and failed; the
  startup error view and Retry button appeared. Clicking Retry caused a second
  WASM request, removed the error view, and mounted the React tree. This tests
  the implemented reload retry. Duplicate instance/listener behavior was not
  separately instrumented.
- **PASS:** The service worker registered and controlled the page. Its precache
  contained the current hashed JS bundle and WASM asset. With the browser
  context offline, reloading mounted the app shell and WASM with no page errors.
- **PASS:** Cache headers: `index.html` no-cache/no-store, `sw.js` no-cache,
  hashed assets immutable. Service worker update fetches current worker/HTML;
  runtime cache behavior is limited to the public classes route and navigation.
- **LIMIT:** Offline app-shell/WASM and a QA cờ đỏ duty edit/sync cycle were
  tested. This does not establish offline authentication or offline operation
  of every EDP feature; sync-conflict recovery and interrupted uploads remain
  untested.
- **PASS:** A baseline build and current build were served sequentially at the
  same local origin. The worker and JS bundle changed; the WASM hash stayed the
  same because `edp-core` did not change. The existing tab remained mounted,
  update installed, reload loaded the new JS with the precached compatible WASM,
  and an offline reload mounted the app with no page errors.
- **PASS:** Browser login as admin, session restoration after reload, and the
  admin duty page worked. GVCN, ban cán sự, and cờ đỏ dashboards/detail routes
  mounted with no page errors or failed API requests after login, including the
  cờ đỏ dashboard and assistant detail route. The admin add-violation preview
  displayed `-30` for a `-10` rule at quantity three; no write was submitted.
- **PASS:** The linked support-ticket path opened `AdminDutySessionModal`; its
  one-violation total matched the authenticated backend detail payload. The
  admin duty list also rendered the real 10A1 row with score `-45`.

## Docker And Deployment

- **PASS:** Clean root-context build:
  `docker build --no-cache -f frontend/Dockerfile -t edp-frontend-integration .`
  completed. Rust/WASM, Node 22 frontend, and Nginx stages all built.
- **PASS:** After the admin scoring fix and scoped npm updates, the image was
  rebuilt and the latest image repeated the Retry, PWA offline, and asset smoke
  checks.
- **PASS:** The local backend image was rebuilt with auth session identifiers
  removed from logs; only `edp-backend` was recreated. PostgreSQL and its volume
  were not recreated. Auth success logs from the test contained no session ID
  or cookie value.
- **PASS:** Fresh image in a temporary container returned SPA fallback HTTP 200,
  hashed JavaScript HTTP 200 with immutable caching, worker HTTP 200 with
  no-cache, and WASM HTTP 200 with `application/wasm`.
- **PASS:** Runtime image uses Nginx only; no Rust toolchain or Node process is
  present. Root `.dockerignore` excludes `.env*`, node_modules, target, dist,
  temporary output, and generated web bindings.
- **PASS:** The PostgreSQL container was confirmed on local Compose database
  `edp`; no schema or volume change was made. The backend service was rebuilt
  for the auth log fix, then the frontend service was rebuilt from the current
  worktree and is running on port 5173.
- **PASS:** Authenticated browser requests passed through the temporary Nginx
  container to the rebuilt local backend. The current Compose frontend also
  returned SPA 200, classes API 200, unauthenticated auth 401, and WASM 200 with
  `application/wasm` and a matching precache entry.
- **PASS:** The rebuilt current frontend is now running on the local Compose
  port 5173. The backend was separately rebuilt for the session-log fix; the
  PostgreSQL service and volume were not recreated.

## Regression And Security

- **PASS:** Rust workspace tests: 24 passed, 0 failed, including core, FFI,
  sync, WASM, and desktop sorting. The separately configured live API test
  passed public and authenticated session contracts.
- **PASS:** `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets
  -- -D warnings`, `cargo check --workspace --all-targets`, and
  `cargo check -p edp-wasm --target wasm32-unknown-unknown`.
- **PASS:** Vitest 31 passed; `npm run build` passed. `npm run lint` exited 0
  with 155 warnings and 0 errors.
- **PASS:** Role-specific read and negative authorization checks for admin,
  GVCN, ban cán sự, and cờ đỏ. Class roles got 403 from the admin violation
  write route, and a class login request claiming `admin` got 400. QA-only
  offline duty CRUD and idempotency also passed; no existing record was edited.
- **PASS:** Scoped same-major updates moved Axios to 1.23.0, PostCSS to 8.5.35,
  and React Router to 7.18.8; Vitest, frontend build/lint, and Docker build
  passed afterward.
- **FAIL:** `npm audit` exits 1 with 26 advisories (3 low, 15 moderate, 8 high,
  0 critical), down from 34 (3 low, 16 moderate, 15 high). The production build
  still emits a 557.35 kB `App` chunk warning and stale Browserslist data.
- **PASS:** `cargo audit` scanned 731 locked crate dependencies and found zero
  vulnerability advisories. It reported three unmaintained-crate warnings:
  `basic-toml` 0.1.10 via `askama_derive` in the lockfile (not present in the
  active cargo tree), `paste` 1.0.15 via `gpui-component`, and `ttf-parser`
  0.25.1 via `gpui`/the desktop renderer. RustSec reports no fixed upgrades;
  replacing the GPUI stack is a compatibility-sensitive follow-up.

| Rust crate | Dependency path | Audit result and disposition |
| --- | --- | --- |
| `basic-toml` 0.1.10 | `askama_derive` in `Cargo.lock`; no active `cargo tree` path on this host target | Unmaintained, no fixed version. Leave unchanged pending an active dependency path and compatible TOML replacement. |
| `paste` 1.0.15 | `gpui-component` -> desktop GPUI app | Unmaintained, no fixed version. A macro replacement needs GPUI compatibility tests. |
| `ttf-parser` 0.25.1 | `gpui` -> GPUI renderer/platform | Unmaintained, no fixed version. Defer replacement to an upstream-compatible GPUI update. |

The inventory below lists remaining npm advisories after the scoped updates.
Those updates cleared the audit entries for `axios`, `form-data`,
`follow-redirects`, `nanoid`, `postcss`, `react-router`, `react-router-dom`, and
`source-map-js`. `npm audit` still reports a fix as available for each listed
entry; that does not by itself establish compatibility. Remediation should
update the narrow dependency path, then rerun tests/build. `vite-plugin-pwa`'s
suggested fix is a major downgrade, so it needs separate compatibility review.

| Severity | Package and dependency path(s) | Suggested remediation / compatibility risk |
| --- | --- | --- |
| High | `brace-expansion` via `@typescript-eslint/typescript-estree`, `filelist`, `glob` | Update owning tooling dependencies; verify lint/build behavior. |
| High | `browserslist` | Update tooling lock path; low runtime risk, verify build metadata. |
| High | `fast-uri` | Update its parent dependency; identify consumer before changing. |
| High | `flatted` | Update parent dependency; verify affected build/tooling consumer. |
| High | `js-yaml` | Update lint/build parent; verify configuration parsing. |
| High | `picomatch` via `anymatch`, `micromatch`, `readdirp` | Update watch/build parents; verify Vite and test file watching. |
| High | `tar` via `wasm-pack` npm package/tooling path | Update parent tooling; verify wasm-pack install and generated package. |
| High | `zod` via tooling dependencies | Update parent path; validate build/lint consumers. |
| Moderate | `@humanfs/node` | Update parent tooling; verify lint operations. |
| Moderate | `@typescript-eslint/eslint-plugin`, `parser`, `type-utils`, `typescript-estree`, `utils`, `typescript-eslint` | Coordinate TypeScript ESLint upgrade; config/API compatibility risk. |
| Moderate | `baseline-browser-mapping` | Update Browserslist parent data; low behavior risk. |
| Moderate | `glob` | Update parent tooling; verify Workbox and lint build inputs. |
| Moderate | `minimatch` | Update parent tooling; verify file matching/config behavior. |
| Moderate | `postcss-selector-parser` | Update Tailwind/PostCSS parent; verify CSS build. |
| Moderate | `semver` | Update parent tooling; verify package resolution. |
| Moderate | `terser` | Update build parent; verify minification and source maps. |
| Moderate | `vite-plugin-pwa` (direct) | Audit suggests 1.1.0, a major downgrade from 1.3.0; high compatibility risk, do not apply without PWA regression testing. |
| Moderate | `workbox-build` via `vite-plugin-pwa` | The audit's suggested `vite-plugin-pwa` 1.1.0 is a major downgrade; high compatibility risk, do not apply without PWA regression testing. |
| Low | `@babel/core` | Update parent tooling; verify transpilation. |
| Low | `esbuild` | Update the compatible Vite/build-tool path; verify dev and production build. |
| Low | `serialize-javascript` | Update build parent; verify generated bundle. |

## Issues, Risks, And Follow-Up

- The first configured live Rust API test exposed a panic caused by dropping an
  internally owned Tokio runtime inside the async caller. `ApiClient` now awaits
  reqwest directly on the caller runtime, and Tokio is test-only for this crate.
  The authenticated live test and all workspace checks pass after the fix.
- The audit found one remaining TypeScript scoring multiplication in the admin
  add-violation preview. It now calls the WASM-backed `effectiveViolationScore`;
  Vitest, frontend build/lint, Docker rebuild, and browser retry/offline checks
  passed again afterward. No Rust/WASM parity mismatch or Docker integration
  failure was reproduced.
- Authenticated tests and two-build PWA update checks now pass on the local
  stack. Remaining operational risk is the eight high npm advisories and the
  three unmaintained Rust crates; no high Rust vulnerability was reported.
- Next milestone: triage remaining npm advisories by exposure and parent path,
  review maintained replacements for the three Rust warnings with GPUI
  compatibility tests, and keep a disposable local/test DB for future write QA.

## `edp-application` And Backend Inventory

Keep `edp-application` out of this stabilization implementation. Add it when a
real cross-adapter workflow needs orchestration beyond the pure rules in
`edp-core`. It should own use cases, application services/errors, and narrow
ports/interfaces; adapters should translate input/output models. `edp-core`
owns pure domain rules, `edp-application` owns workflow orchestration,
`edp-api` is currently an HTTP client for Rust clients (not the future Axum
server), and `edp-sync` owns ordered offline operation scheduling. Future Axum
handlers and SQLx/PostgreSQL adapters should preserve existing session, API and
schema contracts during gradual migration.

Node backend inventory from the existing stabilization audit:

| Area | Current responsibilities |
| --- | --- |
| Auth/account/passkeys | Session login/logout/profile, password/PIN and WebAuthn; PostgreSQL-backed Express sessions |
| Classes/rules/schedule | Configuration, calendars, assignment history and schedule reads/writes |
| Duty/offline duty | Sessions, violations, signatures/evidence, reports/rankings/adjustments, bootstrap and idempotent queued operations |
| Bonus/absence evidence | Imports/reports, evidence review, approved exemptions and file/spreadsheet handling |
| Support | Tickets, messages, notifications and attachments |
| AI/system settings | Google GenAI, GVCN reports and system configuration |

Migration should start with contract tests and isolated reads, continue through
small writes and transactional duty/offline flows, then files/integrations, and
move auth/passkeys last. Keep one active scheduler owner at cutover and never
dual-write transactional workflows.
