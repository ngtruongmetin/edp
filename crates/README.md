# Rust workspace

The Rust workspace lives at the repository root and is added alongside the existing web frontend and Node backend.

- `edp-core` contains platform-independent EDP domain types and queue transitions.
- `edp-api` adapts the existing `/api` REST contract and accepts a session-cookie storage adapter.
- `edp-sync` selects due operations while preserving per-session ordering.
- `edp-mobile-ffi` is the UniFFI boundary for future Kotlin and Swift clients.
- `apps/desktop-gpui` is the first native client. It supports the existing four login roles, session restore, first-login password/PIN updates, and the schedule view.

The backend remains authoritative for account permissions, scoring, schedule state, and writes. Local queue state is not an authorization boundary.

## Windows development

```powershell
cargo test --workspace
cargo run -p edp-desktop-gpui
```

Set `EDP_API_BASE_URL` when the API is not available at `http://127.0.0.1:3000/api`.

On Windows, the desktop shell stores the session cookie with the Windows Credential Manager through the OS keyring. Other desktop platforms use a process-only session store until their native secure-storage adapters are added. The current desktop shell is an initial feature slice, not a distributable replacement for the web application.

## Mobile bindings

`edp-mobile-ffi` is a UniFFI component, but Android and iOS app projects are not scaffolded yet. Generate bindings from a built library with UniFFI 0.33's `uniffi-bindgen` CLI; store generated files under the relevant platform app rather than in `edp-core`.
