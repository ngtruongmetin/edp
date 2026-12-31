# EDP Application Architecture

## Current Architecture

The Rust workspace is additive beside the existing React application and
Express/PostgreSQL backend. Current clients and adapters depend on the core as
follows:

```mermaid
flowchart LR
  desktop[Desktop GPUI] --> api[edp-api HTTP client]
  desktop --> core[edp-core]
  sync[edp-sync] --> core
  wasm[edp-wasm] --> core
  ffi[edp-mobile-ffi / UniFFI] --> core
  web[React frontend] --> wasm
  web --> indexeddb[IndexedDB duty queue]
  indexeddb --> node[Node/Express API]
  api --> node
  node --> postgres[(PostgreSQL)]
```

`edp-api` is currently a client for existing REST endpoints, not the future
Axum server. Desktop uses it for authentication, account updates, and schedule
reads. WASM and UniFFI expose core scoring/queue functions directly. `edp-sync`
filters due operations and preserves first-operation-per-session ordering. The
production offline queue and request dispatch are TypeScript/IndexedDB and Node.

## Target Dependency Direction

```mermaid
flowchart LR
  desktop[Desktop GPUI / composition root] --> api[edp-api adapter]
  desktop --> app[edp-application]
  api -. implements application ports .-> app
  app --> sync[edp-sync]
  app --> core[edp-core]
  sync --> core
  wasm[edp-wasm] --> core
  ffi[edp-mobile-ffi / UniFFI] --> core
  axum[Future Axum adapter] -. implements application ports .-> app
  sqlx[Future SQLx adapter] -. implements application ports .-> app
  node[Current Node authority] --> postgres[(Existing PostgreSQL schema)]
```

Solid arrows mean compile-time dependencies; dotted arrows mean an adapter
implements a port owned by the application layer. The application crate has no
HTTP, database, browser, GPUI, runtime, or platform dependency. No target must
expose every use case through WASM or UniFFI, and no dependency cycle is allowed.

## Layer Responsibilities

| Layer | Responsibility | Examples in this repository |
| --- | --- | --- |
| Domain | Stable domain types, deterministic rules, valid state transitions | `edp-core`: scoring, retry delay, duty operation transitions |
| Application | Use cases, input/output models, orchestration, ports, application errors | `edp-application`: Duty queue synchronization coordinator |
| Adapter | Translate platform storage/transport to application ports and preserve contracts | `edp-api` currently calls auth/account/schedule endpoints; no Rust Duty gateway adapter exists yet |
| Platform | UI state, local storage, HTTP session storage, browser/native APIs | React IndexedDB sync and GPUI UI; Node remains backend authority |

Authentication and authorization are not decisions made by the application
layer. Client-supplied `owner_class`, role, or session data is not trusted by the
backend. The server continues to authenticate sessions and verify operation
ownership, week state, active rules, idempotency, and writes.

## Duty Sync Vertical Slice

`DutySyncCoordinator` uses three ports: `DutyOperationStore` loads and persists
operations, `DutyOperationGateway` submits an operation, and `DutySyncClock`
provides timestamps. It uses `edp-sync` to select due work per session and
`edp-core` to transition pending/syncing/completed/failed state.

The coordinator persists `syncing` before gateway submission. A successful
submission is persisted as completed. Gateway errors carry an adapter-decided
retryability flag; core applies the existing retry schedule. The coordinator
reloads the queue after each processed operation, allowing a completed
operation to unlock the next one in its session and preventing stale selections
from being sent. A retry-delayed operation blocks later operations in that
session while independent sessions can continue. A store failure
aborts before sending if the pre-send state could not be saved.

If a remote write succeeds but saving completion fails, a later run may submit
the same operation ID again. The gateway must preserve the existing Node
idempotency contract so this retry cannot duplicate a write. Transport,
attachment hydration, and response reconciliation belong in gateway/storage
adapters, not in the use case.

The use case is verified with fake ports and has no PostgreSQL, HTTP, or browser
test dependency. No concrete Rust queue or gateway is wired to the current UI;
the TypeScript sync engine remains the active implementation.

## Business Rule Ownership

- `edp-core` owns deterministic numeric normalization, effective violation
  quantity/score, total score, retry delay, and duty queue state transitions.
- The backend owns persisted score snapshots, approved absence exemptions,
  rankings/bonuses, role and class authorization, current schedule assignment,
  week closure, and write validation. SQL scoring and current data resolution
  remain authoritative until a module is fully migrated.
- React uses the WASM adapter for duty score previews/calculations. UI form
  constraints are presentation feedback and do not authorize writes.
- Queue ordering is shared by Rust `edp-sync` and the TypeScript engine, but
  IndexedDB state, file payloads, network status, retries, and server
  reconciliation remain implemented in TypeScript.

## Platform Compatibility

The application crate uses standard Rust futures in its port contracts and has
no runtime dependency. It is workspace-compatible with the desktop target, but
GPUI does not yet depend on it because that client has no queue store or Duty
gateway. The coordinator is not exported through UniFFI or WASM because those
boundaries have no compatible queue/gateway adapters today. A later adapter can
expose a narrow serializable command/result surface if useful. Pure core
operations remain directly available to both existing boundaries.

The future Rust backend may invoke the same use cases through Axum and SQLx
adapters. Until a module is cut over, Node remains authoritative and each
workflow has one writer.
