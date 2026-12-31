# Rust workspace

The Rust workspace lives at the repository root and is added alongside the existing web frontend and Node backend.

- `edp-core` contains platform-independent EDP domain types and queue transitions.
- `edp-application` coordinates use cases through platform-neutral ports. Its Duty slice reloads after each operation and coordinates offline queue state with a gateway; it does not own authorization or persistence implementations.
- `edp-api` adapts the existing `/api` REST contract and accepts a session-cookie storage adapter.
- `edp-sync` selects due operations while preserving per-session ordering.
- `edp-mobile-ffi` is the UniFFI boundary for future Kotlin and Swift clients.
- `apps/desktop-gpui` is the first native client. It supports the existing four login roles, session restore, first-login password/PIN updates, and the schedule view.

The backend remains authoritative for account permissions, scoring, schedule state, and writes. Local queue state is not an authorization boundary.

Dependency direction for the Duty use case is `edp-application -> edp-sync -> edp-core`, with `edp-application -> edp-core`. Adapters implement application ports; the application crate has no HTTP, database, browser, GPUI, runtime, or platform dependency. Its clock is fallible, and its result includes aggregate counts plus per-operation outcomes. The current browser IndexedDB sync engine remains active until a concrete Rust queue and gateway adapter is introduced.

`DutySyncCoordinator` is covered with deterministic fake ports. Its production adapter gaps and the TypeScript/Node contract comparison are tracked in `docs/duty-sync-production-adapter-design.md`; the Rust gateway and durable local queue are not yet implemented.

The queue ownership and backend replay guarantees are analyzed in `docs/offline-queue-consistency-architecture.md`. The recommended target is independent device queues with one local worker and server-coordinated synchronization per Duty session. Current Node idempotency protects retries of the same operation UUID, not equivalent intents created on different devices; do not enable concurrent Rust and TypeScript writers for one session.

The design-only lease/fencing, revision, payload-integrity, queue-head, evidence-reconciliation and compatibility proposal is in `docs/backend-sync-ownership-protocol.md`. No backend contract or Rust queue behavior described there is implemented yet.

The frozen technical contracts, Node route specifications, and PostgreSQL lock order are in `docs/sync-protocol-decision-register.md`, `docs/sync-route-contracts.md`, and `docs/sync-transaction-and-lock-order.md`. They remain design-only; current Node and TypeScript clients are unchanged, and lease enforcement must cover all direct Duty/admin writers before rollout.

## Windows development

```powershell
cargo test --workspace
cargo run -p edp-desktop-gpui
```

Set `EDP_API_BASE_URL` when the API is not available at `http://127.0.0.1:3000/api`.

The live API contract test returns early when `EDP_API_BASE_URL` is unset. To
exercise authenticated local sessions as well, set the following variables for
the test process only; the test logs out after each role:

```powershell
$env:EDP_API_BASE_URL = "http://127.0.0.1:3000/api"
$env:EDP_API_TEST_ADMIN_USERNAME = "<local admin username>"
$env:EDP_API_TEST_ADMIN_PASSWORD = "<local admin password>"
$env:EDP_API_TEST_CLASS_NAME = "<local class name>"
$env:EDP_API_TEST_CLASS_PASSWORD = "<local class-role password>"
cargo test -p edp-api --test live_backend -- --nocapture
```

The class test checks `gvcn`, `ban_can_su`, and `co_do` with the same class
account. Do not put these values in source or a committed environment file.

On Windows, the desktop shell stores the session cookie with the Windows Credential Manager through the OS keyring. Other desktop platforms use a process-only session store until their native secure-storage adapters are added. The current desktop shell is an initial feature slice, not a distributable replacement for the web application.

## Mobile bindings

`edp-mobile-ffi` is a UniFFI component, but Android and iOS app projects are not scaffolded yet. Generate bindings from a built library with UniFFI 0.33's `uniffi-bindgen` CLI; store generated files under the relevant platform app rather than in `edp-core`.

## Web duty core

`edp-wasm` exposes deterministic duty scoring through wasm-bindgen. The frontend owns the generated bindings and builds them as part of its npm lifecycle scripts:

```powershell
rustup target add wasm32-unknown-unknown
cd frontend
npm install
npm run dev
npm test
npm run build
```

`npm run build:wasm` generates the browser ES module package for Vite. `npm run build:wasm:test` generates a Node package from the same Rust crate for Vitest parity checks. Both outputs are ignored build artifacts. `npm run build` builds WASM and then the frontend; `npm run build:frontend` consumes an already generated browser package. React initializes the browser WASM module before mounting the application.

The Docker frontend image uses the repository root as its context. A Rust build stage generates the browser package, and the Node stage bundles the frontend before Nginx serves the static output. `docker compose build frontend` validates this path without changing the backend image or database.
