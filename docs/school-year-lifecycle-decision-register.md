# School-Year Lifecycle Decision Register

## Status Vocabulary

`SOURCE_FACT` is verified in checked-in source. `TECHNICAL_DECISION` is a
selected engineering contract that does not change owner policy.
`EXTERNAL_CONFIGURATION_REQUIRED` is a required deployment value with an
explicit safe default/block condition. `SOURCE_GAP` names evidence unavailable
from the checked-in repository and an audit task. `OWNER_REQUIRED` is reserved
for a genuine unresolved policy choice. `BLOCKED_BY_SOURCE` means current
source/schema cannot represent or enforce the behavior. `APPROVED` records an
explicit owner confirmation. SY-03 and SY-09 purge policies are approved;
SY-02/10/12/13 choices are now closed as technical decisions.

The session materialization owner decisions in
[`session-materialization-decision-register.md`](session-materialization-decision-register.md)
remain in force. The owner confirmation resolves the annual purge boundary
referenced by SM-13/15; implementation details remain gated separately.

## Register

| ID | Topic | Status | Proposal / evidence |
| --- | --- | --- | --- |
| SY-01 | One active school year | `TECHNICAL_DECISION` | Enforce at most one active writer generation in durable DB lifecycle control; current global `system_settings.school_year` is not a sufficient fence. |
| SY-02 | Close cutoff and offline queue disposition | `TECHNICAL_DECISION` | Classify `pending/queued`, `syncing`, `retryable`, `permanent/failed`, `completed` and `unknown`. Before cutoff, reachable clients stop new local capture; pending/retryable sync or are explicitly discarded; syncing drains; permanent failures require explicit discard; completed means committed in the current generation. Server blocks cutoff while a transaction/lease/worker or server-visible outcome is syncing/unknown. Device-only queues cannot be enumerated and do not block reset indefinitely: old-generation requests fail before lookup and client quarantines/clears then reboots. Never retain old operation receipts for replay. |
| SY-03 | Database operational purge scope | `APPROVED` | Owner confirmed complete deletion from the active EDP database of old-year operational data: classes, assignments, Duty sessions, violations, scoring, attendance/absence, reports, caches, aliases, operation ledgers and all school-year-specific records. Do not retain a queryable in-app historical archive. Preserve only explicit platform-level data needed for the next year. Backup retention/location is separate under SY-15. |
| SY-04 | Reset operation/recovery | `TECHNICAL_DECISION` | Durable operation ID, phase ledger, idempotent chunks, exclusive DB claim, resumable recovery. No rollback after committed purge; recovery restores the mandatory external backup under configured SY-15 into an isolated environment. |
| SY-05 | Generation contract | `TECHNICAL_DECISION` | Server monotonic generation plus year ID and server-signed generation capability on every mutation; backend verifies capability and lifecycle state before operation/alias/session lookup and again within the mutation transaction. Keep only platform high-water; purge old-year receipts/ledgers. Capability supplements session auth and is signed with a domain-separated derivation of the server-managed session secret. |
| SY-06 | Class identity across years | `TECHNICAL_DECISION` | New class ID each year, unique normalized name within year, no sequence reuse. Migrate name-based FKs and logins to class ID before duplicate names are allowed. |
| SY-07 | Startup default hierarchy | `SOURCE_GAP` | Source fact: `initDb()` upserts 2026-2027/09-2026 on each startup. Implementation task: remove fixed hierarchy seeding and gate startup/scheduler on durable lifecycle state before reset rollout. |
| SY-08 | Legacy Node/Rust clients | `TECHNICAL_DECISION` | After enforcement, every mutation must carry server-issued year, generation and signed capability. Legacy clients missing them receive `GENERATION_REQUIRED`/rebootstrap-required and cannot write. Devices offline through reset are fenced by generation and must clear/quarantine old queue before downloading the new snapshot. |
| SY-09 | Old-year file purge and verification | `APPROVED` | Owner confirmed complete deletion of old-year evidence, signatures, absence evidence and other school-year-specific attachment bytes, plus their database metadata. Use committed, idempotent cleanup/reconciliation; reset cannot complete before required cleanup is verified. |
| SY-10 | Class/account rollover | `TECHNICAL_DECISION` | Preserve platform account identity/credentials; detach old `class_id` before class purge. Do not match old/new classes by name. Apply an explicit verified mapping from new-year roster to new class IDs after seed; teachers/GVCN use the approved assignment list, students use the new roster. Disable unused accounts through platform account lifecycle; never cascade-delete shared identities. |
| SY-11 | Lifecycle source inventory completeness | `SOURCE_GAP` | External cron/operator SQL, deployed FK drift and production backup tooling are not observable in the repo. Phase 0 implementation task: capture deployed catalog, storage roots, job inventory and operator runbook; reset stays blocked until this reconciles with source inventory. |
| SY-12 | Seed manifest and scoring snapshot | `TECHNICAL_DECISION` | Require versioned manifest + digest, immutable batch ID and target school-year ID covering calendar, class roster/grade/code, assignments, initial config and scoring snapshot. Never inherit scoring/rules silently; validate a confirmed snapshot before activation. |
| SY-13 | Reset downtime | `TECHNICAL_DECISION` | Use scheduled maintenance from cutoff through final database/filesystem/scoring/permissions verification. Set no fixed duration without benchmark. A timeout leaves maintenance enabled and the same operation resumable; do not reopen ACTIVE mid-reset. |
| SY-14 | Bootstrap/reset APIs | `TECHNICAL_DECISION` | Add admin lifecycle status/preflight/start/resume APIs with operation ID and stable report; preserve existing endpoints until cohort enforcement. |
| SY-15 | Backup location and retention | `EXTERNAL_CONFIGURATION_REQUIRED` | A consistent encrypted backup outside active EDP DB and managed filesystem is mandatory before purge; restore verification must pass. Deployment must provide an approved external location, ACL/authorized restore operators and configurable retention/secure-expiry policy. No purge when backup config or restore verification is missing. No backup is mounted/queryable as an in-app archive. Do not hard-code retention duration. |

## Owner Confirmation

Owner-confirmed: SY-03 complete active database purge and SY-09 complete
old-year managed-file purge with verified cleanup. SY-02, SY-08, SY-10,
SY-12 and SY-13 are closed as technical decisions above. SY-15 is an external
deployment configuration with a safe block condition, not a deferred design
decision. SY-07/SY-11 remain source/deployment audit tasks. Existing confirmed
SM-01/05/06/07/08/10/12/14 policies remain recorded in the session register;
SM-13/15 annual purge boundary is now confirmed by SY-03/SY-09. No production
work or G1 gate is authorized by this register. The concrete implementation
handoff is in
[`school-year-lifecycle-implementation-plan.md`](school-year-lifecycle-implementation-plan.md).
