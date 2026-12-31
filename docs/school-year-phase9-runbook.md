# School-Year Phase 9 Rollout And Recovery Runbook

## Release State

**G1: BLOCKED. SY-15: UNVERIFIED. Production reset: NOT AUTHORIZED.**

This runbook records a non-production rehearsal boundary. The completed local
PostgreSQL checks used randomly named disposable schemas and dropped them after
each test. They did not migrate, purge, reset, or activate the shared Compose
schema or a production database. A local pass is not production evidence.

## Staged Rollout

| Stage | Work | Advance only when |
| --- | --- | --- |
| 1. Schema read-compatible | Apply ordered additive migrations to an isolated copy, compare catalog/FK/index state, then deploy schema before code. | Repeatable migration ledger, rollback rehearsal, deployed catalog comparison, ownership map and no destructive data change. Do not run migrations 002-004 on the shared or production DB as part of this runbook. |
| 2. Node lifecycle observation | Deploy lifecycle status, blocker reporting and generation observation with reset/seed mutations closed. Check every replica and background process. | Startup no longer creates a fixed year, all replicas agree on lifecycle state, direct writers/jobs are inventoried, and no client is required to dual-write old/new protocols. |
| 3. Browser contract | Enroll browser clients only after status, stale-generation rejection and explicit queue disposition work end to end. | Reachable clients drain or explicitly discard; syncing/unknown server work blocks cutoff; stale clients clear and rebootstrap. |
| 4. Rust contract | Enroll Rust clients only after the same server contract and queue disposition are implemented and tested for their actual gateway. | Missing/stale generation is terminal, queued items are not retagged, and Rust tests cover old-generation rejection and recovery. Current Phase 9 work did not change Rust. |
| 5. Non-production rehearsal | Restore encrypted backup into isolated recovery, verify DB and files, then run the complete reset/seed flow with worker restarts at every persisted phase. | All postconditions below pass, operation resume is repeatable, and independent reviewers accept the evidence. |
| 6. Production decision | Schedule the approved maintenance window and execute only the complete workflow after prior gates pass. | G1 is explicitly cleared with deployment evidence and SY-15 has a successful isolated restore proof. Otherwise stop before cutoff. |

No partial old/new dual-write window is allowed. Do not use a UI/API response,
local test result, or environment variable as proof that production gates pass.

## Writer Coverage Gate

“Generation middleware present” is not full writer coverage. Every row below
remains blocked for production cutover because deployed parity, transaction
ordering and direct-writer completeness have not been proven.

| Writer | Scope | Phase 9 result |
| --- | --- | --- |
| W01 | GET-triggered Duty materialization | BLOCKED: deletion tombstone and deployed caller coverage unverified. |
| W02 | Startup and scheduled Duty auto-create | BLOCKED: replica/job inventory and startup gating incomplete. |
| W03 | Duty backfill CLI | BLOCKED: direct maintenance writer has no complete generation protocol. |
| W04 | Online Duty session create | BLOCKED: legacy route/transaction contract incomplete. |
| W05 | Offline session create/claim | BLOCKED: no server lease and full lock order. |
| W06 | Offline violation mutation | BLOCKED: lease, session revision and payload binding incomplete. |
| W07 | Offline evidence upload/delete | BLOCKED: file writes cross SQL transaction; download/upload drain missing. |
| W08 | Offline sign | BLOCKED: session lock/revision and attachment reconciliation incomplete. |
| W09 | Online co_do violation mutation | BLOCKED: multi-statement writes can bypass queued lease/revision. |
| W10 | Admin violation mutation | BLOCKED: privileged writer lacks shared session revision protocol. |
| W11 | Online evidence upload/delete | BLOCKED: post-commit file/status effects are not one durable workflow. |
| W12 | co_do/admin sign | BLOCKED: callback writes and optional photo handling are not fully transactional. |
| W13 | Admin session delete | BLOCKED: cascade can erase ledger metadata; file cleanup is not fully proven. |
| W14 | Signed-state/hash/revision helpers | BLOCKED: helper writes are not consistently in caller transaction. |
| W15 | Week state middleware/scheduler | BLOCKED: derived writes do not share the complete lifecycle/week protocol. |
| W16 | Schedule week/assignment writers | BLOCKED: lock coordination has a local test, but all deployed schedule/materializer paths are not proven. |
| W17 | Year/semester/month hierarchy | BLOCKED: period ownership and scoring-key rewrite coverage unresolved. |
| W18 | Rules HTTP CRUD/import | BLOCKED: no serialized ruleset/scoring revision. |
| W19 | Startup repair/migration | BLOCKED: direct startup writer can run repairs outside the lifecycle gate. |
| W20 | Rules import CLI | BLOCKED: direct per-row DB writer remains outside the API cohort. |
| W21 | Gradebook ZIP batch | BLOCKED: affected session revisions and score versions are not atomic. |
| W22 | Daily bonus apply | BLOCKED: daily writes/reconciliation/logging are split. |
| W23 | Weekly bonus reconciliation/clear | BLOCKED: score input version and lock coverage incomplete. |
| W24 | Timetable upload/delete | BLOCKED: scoring-input version and deployed scope unverified. |
| W25 | Absence evidence/exemption | BLOCKED: affected session set and ordered locks are incomplete. |
| W26 | Score cache/period routes | BLOCKED: cache freshness and close/adjustment atomicity incomplete. |
| W27 | System settings | BLOCKED: replica policy versioning and cache agreement incomplete. |
| W28 | Support links/attachments | BLOCKED: external file roots and link ownership/drain are unverified. |
| W29 | Class lifecycle | BLOCKED: global `classes.name` identity and FK cascades remain unresolved. |

There is no complete download reader lease/drain. W07/W11/W28 cannot establish
that a download stopped before byte deletion. Local W16 schedule-save versus
materializer locking is covered in an isolated test but does not prove all
deployed writers. W19 and W20 remain explicit bypasses.

## G1 And SY-15 Evidence

G1 stays blocked until all of the following are complete and reviewed:

- Identify production DB, exact deployed schema/catalog, all replicas, cron/jobs, workers, operator SQL and direct DB writers.
- Reconcile every production table/FK and mixed/text-key row to a year; resolve class-name references and JSON snapshots without guessing.
- Inventory every file root/volume/object store, symlink, orphan/shared file and DB-to-file owner; demonstrate complete outbox and zero-old-year scan.
- Prove all W01-W29 and non-HTTP writers use the required generation/lifecycle gate; test stale and missing generation before aliases/session/operation lookup and at transaction commit.
- Implement and test reset/seed state transitions, durable preflight result, operation recovery, worker drain and download reader leases.

SY-15 stays **UNVERIFIED** until deployment config identifies an encrypted
external backup target, access control and retention; a backup from the target
is restored into an isolated environment; database and file manifests are
validated; and a reviewable restore proof is recorded. A configured path or
boolean is not a restore proof. No purge starts without this evidence.

## Rollback And Recovery

| Failure point | Required response |
| --- | --- |
| Before cutoff/barrier | Maintenance may be cancelled only if no cutoff or mutation barrier committed. Confirm lifecycle revision and operation ID first. |
| After cutoff, before purge | Keep intake closed. Drain admitted work and resume the same operation. Reopening the old year requires a separate audited transition; do not reuse old queues under a new generation. |
| During DB batches | Do not restore a cursor backwards or lower generation. Restart worker and resume the persisted operation cursor; verify each committed batch before advancing. |
| After any purge batch or byte deletion | No transaction rollback can reconstruct committed deletes. Retry forward from cursor. If unrecoverable, restore the mandatory external backup into isolated recovery and make an explicit recovery decision. |
| After new generation activation | Never write restored old-generation data into the active year. Keep old queues fenced, preserve generation high-water, and do not deploy old writers. |

After recovery, require full DB and filesystem zero-old-year scans, no pending,
retry or dead-letter outbox item, manifest/account/permission/schedule/scoring
validation, and proof that maintenance stayed on until every check passed.

## Rehearsal Evidence

Current evidence is limited to disposable local schema/fixture tests:

- Migrations 001-004 apply in a uniquely named PostgreSQL schema which is dropped in teardown.
- Concurrent same-batch bootstrap produces one import and one replay; account credential fields remain unchanged through explicit roster mapping and detach.
- Schedule-save `FOR UPDATE` blocks materializer `FOR SHARE`; materializer sees the committed new assignment after release.
- Generation fence tests reject stale generation and missing generation before mutation; cutoff waits for admitted work and duplicate operation retries are serialized.
- Purge unit fixture simulates a worker restart by persisting cursor state and resuming through a new worker wrapper. This is not a production worker restart drill.
- PostgreSQL FK-action test exercises CASCADE, RESTRICT and SET NULL in an isolated schema.

These checks do not verify production inventory, backup restore, multi-replica
behavior, all W01-W29 deployed paths, reader drain, or a complete reset/seed.
