use std::{
    collections::{HashMap, VecDeque},
    future::Future,
    sync::{Arc, Mutex},
    task::{Context, Poll, Waker},
};

use edp_core::{DutyGenerationEnvelope, DutyOperation, DutyOperationKind, DutyQueueStatus};
use uuid::Uuid;

use super::*;

#[derive(Clone)]
struct FakeStore {
    operations: Arc<Mutex<Vec<DutyOperation>>>,
    events: Arc<Mutex<Vec<String>>>,
    load_count: Arc<Mutex<usize>>,
    save_count: Arc<Mutex<usize>>,
    fail_load: Arc<Mutex<Option<String>>>,
    fail_save_at: Arc<Mutex<Option<usize>>>,
}

impl FakeStore {
    fn new(operations: Vec<DutyOperation>) -> Self {
        Self {
            operations: Arc::new(Mutex::new(operations)),
            events: Arc::new(Mutex::new(Vec::new())),
            load_count: Arc::new(Mutex::new(0)),
            save_count: Arc::new(Mutex::new(0)),
            fail_load: Arc::new(Mutex::new(None)),
            fail_save_at: Arc::new(Mutex::new(None)),
        }
    }

    fn snapshot(&self) -> Vec<DutyOperation> {
        self.operations.lock().unwrap().clone()
    }

    fn fail_next_load(&self, message: &str) {
        *self.fail_load.lock().unwrap() = Some(message.into());
    }

    fn fail_save_at(&self, call: usize) {
        *self.fail_save_at.lock().unwrap() = Some(call);
    }

    fn counts(&self) -> (usize, usize) {
        (
            *self.load_count.lock().unwrap(),
            *self.save_count.lock().unwrap(),
        )
    }
}

impl DutyOperationStore for FakeStore {
    fn load_operations<'a>(&'a self) -> PortFuture<'a, Result<Vec<DutyOperation>, String>> {
        Box::pin(async move {
            *self.load_count.lock().unwrap() += 1;
            if let Some(message) = self.fail_load.lock().unwrap().take() {
                return Err(message);
            }
            Ok(self.snapshot())
        })
    }

    fn save_operation<'a>(
        &'a self,
        operation: &'a DutyOperation,
    ) -> PortFuture<'a, Result<(), String>> {
        Box::pin(async move {
            let mut save_count = self.save_count.lock().unwrap();
            *save_count += 1;
            if *self.fail_save_at.lock().unwrap() == Some(*save_count) {
                *self.fail_save_at.lock().unwrap() = None;
                return Err("store write failed".into());
            }

            let mut operations = self.operations.lock().unwrap();
            let stored = operations
                .iter_mut()
                .find(|stored| stored.id == operation.id)
                .ok_or_else(|| "operation not found".to_owned())?;
            *stored = operation.clone();
            self.events
                .lock()
                .unwrap()
                .push(format!("save:{}:{:?}", operation.id, operation.status));
            Ok(())
        })
    }
}

#[derive(Clone)]
struct FakeGateway {
    operations: Arc<Mutex<Vec<DutyOperation>>>,
    events: Arc<Mutex<Vec<String>>>,
    calls: Arc<Mutex<Vec<Uuid>>>,
    status_at_submit: Arc<Mutex<Vec<DutyQueueStatus>>>,
    failures: Arc<Mutex<HashMap<Uuid, GatewayError>>>,
    cancel_on_submit: Arc<Mutex<Vec<(Uuid, Uuid)>>>,
}

impl FakeGateway {
    fn new(store: &FakeStore) -> Self {
        Self {
            operations: store.operations.clone(),
            events: store.events.clone(),
            calls: Arc::new(Mutex::new(Vec::new())),
            status_at_submit: Arc::new(Mutex::new(Vec::new())),
            failures: Arc::new(Mutex::new(HashMap::new())),
            cancel_on_submit: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn fail(&self, id: Uuid, error: GatewayError) {
        self.failures.lock().unwrap().insert(id, error);
    }

    fn cancel_operation_after_submit(&self, trigger_id: Uuid, cancel_id: Uuid) {
        self.cancel_on_submit
            .lock()
            .unwrap()
            .push((trigger_id, cancel_id));
    }
}

impl DutyOperationGateway for FakeGateway {
    fn submit<'a>(
        &'a self,
        operation: &'a DutyOperation,
    ) -> PortFuture<'a, Result<super::DutyGatewayReceipt, GatewayError>> {
        Box::pin(async move {
            self.calls.lock().unwrap().push(operation.id);
            let status = self
                .operations
                .lock()
                .unwrap()
                .iter()
                .find(|item| item.id == operation.id)
                .map(|item| item.status)
                .ok_or_else(|| GatewayError::permanent("operation not found in store"))?;
            self.status_at_submit.lock().unwrap().push(status);
            self.events
                .lock()
                .unwrap()
                .push(format!("submit:{}", operation.id));

            let mutations = std::mem::take(&mut *self.cancel_on_submit.lock().unwrap());
            let mut operations = self.operations.lock().unwrap();
            for (trigger_id, cancel_id) in mutations {
                if trigger_id == operation.id {
                    if let Some(item) = operations.iter_mut().find(|item| item.id == cancel_id) {
                        item.status = DutyQueueStatus::Cancelled;
                    }
                } else {
                    self.cancel_on_submit
                        .lock()
                        .unwrap()
                        .push((trigger_id, cancel_id));
                }
            }
            drop(operations);

            match self.failures.lock().unwrap().remove(&operation.id) {
                Some(error) => Err(error),
                None => Ok(super::DutyGatewayReceipt {
                    operation_id: operation.id,
                    response: serde_json::json!({"success": true}),
                }),
            }
        })
    }
}

#[derive(Clone, Default)]
struct FakeClock {
    now_values: Arc<Mutex<VecDeque<Result<u64, String>>>>,
    timestamp_values: Arc<Mutex<VecDeque<Result<String, String>>>>,
}

impl FakeClock {
    fn with_now_result(result: Result<u64, String>) -> Self {
        let clock = Self::default();
        clock.now_values.lock().unwrap().push_back(result);
        clock
    }

    fn with_timestamp_result(result: Result<String, String>) -> Self {
        let clock = Self::default();
        clock.timestamp_values.lock().unwrap().push_back(result);
        clock
    }
}

impl DutySyncClock for FakeClock {
    fn now_ms(&self) -> Result<u64, String> {
        self.now_values
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok(10))
    }

    fn timestamp(&self) -> Result<String, String> {
        self.timestamp_values
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Ok("2026-12-27T00:00:00Z".into()))
    }
}

fn operation(client_id: Uuid, sequence: u64, due_at: u64) -> DutyOperation {
    DutyOperation {
        id: Uuid::new_v4(),
        client_id,
        owner_class: "12A1".into(),
        generation: Some(DutyGenerationEnvelope {
            school_year_id: 4,
            generation: 1,
            generation_capability: "cap".into(),
            installation_id: "install".into(),
        }),
        kind: DutyOperationKind::AddViolation,
        sequence: Some(sequence),
        created_at: format!("{sequence:020}"),
        payload: serde_json::json!({ "quantity": 1 }),
        attachment_ids: Vec::new(),
        status: DutyQueueStatus::Pending,
        retry_count: 0,
        next_attempt_at_ms: due_at,
        last_error: None,
        server_receipt: None,
        failure_class: None,
        failure_disposition: None,
        completed_at: None,
    }
}

fn coordinator(
    store: &FakeStore,
    clock: FakeClock,
) -> (
    DutySyncCoordinator<FakeStore, FakeGateway, FakeClock>,
    FakeGateway,
) {
    let gateway = FakeGateway::new(store);
    (
        DutySyncCoordinator::new(store.clone(), gateway.clone(), clock),
        gateway,
    )
}

fn run<F: Future>(future: F) -> F::Output {
    let waker = Waker::noop();
    let mut context = Context::from_waker(waker);
    let mut future = std::pin::pin!(future);
    match future.as_mut().poll(&mut context) {
        Poll::Ready(output) => output,
        Poll::Pending => panic!("fake port futures should complete immediately"),
    }
}

#[test]
fn empty_queue_returns_empty_summary_without_gateway_calls() {
    let store = FakeStore::new(Vec::new());
    let (coordinator, gateway) = coordinator(
        &store,
        FakeClock::with_now_result(Err("clock should not be queried".into())),
    );

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(outcome, DutySyncOutcome::default());
    assert!(gateway.calls.lock().unwrap().is_empty());
    assert_eq!(store.counts().0, 2);
}

#[test]
fn due_filter_blocks_not_due_first_operation_and_later_same_session_work() {
    let due = operation(Uuid::new_v4(), 1, 0);
    let not_due = operation(Uuid::new_v4(), 1, 11);
    let blocked_client = Uuid::new_v4();
    let delayed_first = operation(blocked_client, 1, 11);
    let blocked_later = operation(blocked_client, 2, 0);
    let delayed_id = delayed_first.id;
    let blocked_later_id = blocked_later.id;
    let due_id = due.id;
    let store = FakeStore::new(vec![due, not_due, delayed_first, blocked_later]);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(outcome.attempted, 1);
    assert_eq!(gateway.calls.lock().unwrap().as_slice(), &[due_id]);
    let rows = store.snapshot();
    assert_eq!(
        rows.iter()
            .find(|item| item.id == delayed_id)
            .unwrap()
            .status,
        DutyQueueStatus::Pending
    );
    assert_eq!(
        rows.iter()
            .find(|item| item.id == blocked_later_id)
            .unwrap()
            .status,
        DutyQueueStatus::Pending
    );
}

#[test]
fn failed_and_cancelled_operations_are_not_syncable_inputs() {
    let mut failed = operation(Uuid::new_v4(), 1, 0);
    failed.status = DutyQueueStatus::Failed;
    let mut cancelled = operation(Uuid::new_v4(), 1, 0);
    cancelled.status = DutyQueueStatus::Cancelled;
    let store = FakeStore::new(vec![failed, cancelled]);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(outcome, DutySyncOutcome::default());
    assert!(gateway.calls.lock().unwrap().is_empty());
}

#[test]
fn malformed_wire_operation_is_rejected_during_deserialization() {
    let raw = serde_json::json!({
        "id": "not-a-uuid",
        "client_id": Uuid::new_v4(),
        "owner_class": "12A1",
        "kind": "unknown_operation",
        "created_at": "2026-12-27T00:00:00Z",
        "payload": {},
        "attachment_ids": [],
        "status": "pending",
        "retry_count": 0,
        "next_attempt_at_ms": 0,
        "last_error": null,
        "completed_at": null
    });

    assert!(serde_json::from_value::<DutyOperation>(raw).is_err());
}

#[test]
fn queue_load_failure_is_reported_without_gateway_side_effect() {
    let store = FakeStore::new(vec![operation(Uuid::new_v4(), 1, 0)]);
    store.fail_next_load("disk read failed");
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());

    let error = run(coordinator.sync_due_operations()).unwrap_err();

    assert_eq!(error, ApplicationError::Store("disk read failed".into()));
    assert!(gateway.calls.lock().unwrap().is_empty());
}

#[test]
fn persistence_failure_before_gateway_call_stops_the_operation() {
    let store = FakeStore::new(vec![operation(Uuid::new_v4(), 1, 0)]);
    store.fail_save_at(1);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());

    let error = run(coordinator.sync_due_operations()).unwrap_err();

    assert_eq!(error, ApplicationError::Store("store write failed".into()));
    assert!(gateway.calls.lock().unwrap().is_empty());
}

#[test]
fn now_clock_failure_stops_before_syncing_or_sending() {
    let store = FakeStore::new(vec![operation(Uuid::new_v4(), 1, 0)]);
    let (coordinator, gateway) = coordinator(
        &store,
        FakeClock::with_now_result(Err("clock unavailable".into())),
    );

    let error = run(coordinator.sync_due_operations()).unwrap_err();

    assert_eq!(error, ApplicationError::Clock("clock unavailable".into()));
    assert!(gateway.calls.lock().unwrap().is_empty());
    assert_eq!(store.counts().1, 0);
}

#[test]
fn timestamp_failure_after_backend_success_keeps_operation_syncing_for_idempotent_replay() {
    let item = operation(Uuid::new_v4(), 1, 0);
    let id = item.id;
    let store = FakeStore::new(vec![item]);
    let (coordinator, gateway) = coordinator(
        &store,
        FakeClock::with_timestamp_result(Err("timestamp unavailable".into())),
    );

    let error = run(coordinator.sync_due_operations()).unwrap_err();

    assert_eq!(
        error,
        ApplicationError::Clock("timestamp unavailable".into())
    );
    assert_eq!(gateway.calls.lock().unwrap().as_slice(), &[id]);
    assert_eq!(
        store.snapshot()[0].status,
        DutyQueueStatus::Syncing,
        "success is not persisted without a completion timestamp"
    );
}

#[test]
fn gateway_confirmation_is_required_before_completed_state_is_saved() {
    let item = operation(Uuid::new_v4(), 1, 0);
    let id = item.id;
    let store = FakeStore::new(vec![item]);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());
    gateway.fail(id, GatewayError::retryable("offline"));

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(
        gateway.status_at_submit.lock().unwrap().as_slice(),
        &[DutyQueueStatus::Syncing]
    );
    assert_eq!(outcome.completed, 0);
    assert_eq!(outcome.retry_scheduled, 1);
    assert_eq!(store.snapshot()[0].status, DutyQueueStatus::Pending);
    assert!(matches!(
        outcome.operations[0].result,
        DutyOperationSyncResult::RetryScheduled { .. }
    ));
}

#[test]
fn permanent_gateway_failure_is_terminal_and_reported_for_the_operation() {
    let item = operation(Uuid::new_v4(), 1, 0);
    let id = item.id;
    let store = FakeStore::new(vec![item]);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());
    gateway.fail(id, GatewayError::permanent("invalid payload"));

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(outcome.permanently_failed, 1);
    assert_eq!(
        outcome.operations,
        vec![DutyOperationOutcome {
            operation_id: id.to_string(),
            result: DutyOperationSyncResult::PermanentlyFailed {
                retry_count: 1,
                message: "invalid payload".into(),
            },
        }]
    );
    assert_eq!(store.snapshot()[0].status, DutyQueueStatus::Failed);
}

#[test]
fn delayed_first_operation_blocks_later_work_but_other_sessions_continue() {
    let blocked_client = Uuid::new_v4();
    let other_client = Uuid::new_v4();
    let first = operation(blocked_client, 1, 0);
    let later = operation(blocked_client, 2, 0);
    let independent = operation(other_client, 1, 0);
    let first_id = first.id;
    let later_id = later.id;
    let independent_id = independent.id;
    let store = FakeStore::new(vec![first, later, independent]);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());
    gateway.fail(first_id, GatewayError::retryable("temporary outage"));

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(outcome.attempted, 2);
    assert_eq!(outcome.retry_scheduled, 1);
    assert_eq!(outcome.completed, 1);
    assert_eq!(outcome.operations.len(), outcome.attempted);
    assert!(
        outcome
            .operations
            .iter()
            .any(|item| item.operation_id == first_id.to_string()
                && matches!(item.result, DutyOperationSyncResult::RetryScheduled { .. }))
    );
    assert!(
        outcome
            .operations
            .iter()
            .any(|item| item.operation_id == independent_id.to_string()
                && item.result == DutyOperationSyncResult::Completed)
    );
    assert!(!gateway.calls.lock().unwrap().contains(&later_id));
    assert!(gateway.calls.lock().unwrap().contains(&independent_id));
    let rows = store.snapshot();
    assert_eq!(
        rows.iter()
            .find(|item| item.id == first_id)
            .unwrap()
            .next_attempt_at_ms,
        1_010
    );
    assert_eq!(
        rows.iter().find(|item| item.id == later_id).unwrap().status,
        DutyQueueStatus::Pending
    );
}

#[test]
fn reload_after_each_operation_observes_queue_changes_and_avoids_stale_batch_sends() {
    let first = operation(Uuid::new_v4(), 1, 0);
    let second = operation(Uuid::new_v4(), 1, 0);
    let first_id = first.id;
    let second_id = second.id;
    let store = FakeStore::new(vec![first, second]);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());
    gateway.cancel_operation_after_submit(first_id, second_id);

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(outcome.attempted, 1);
    assert_eq!(gateway.calls.lock().unwrap().as_slice(), &[first_id]);
    assert_eq!(
        store.counts().0,
        3,
        "reload sees the cancellation before a second send"
    );
    assert_eq!(
        store
            .snapshot()
            .iter()
            .find(|item| item.id == second_id)
            .unwrap()
            .status,
        DutyQueueStatus::Cancelled
    );
}

#[test]
fn success_persistence_failure_leaves_syncing_and_retries_with_same_id() {
    let item = operation(Uuid::new_v4(), 1, 0);
    let id = item.id;
    let store = FakeStore::new(vec![item]);
    store.fail_save_at(2);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());

    let error = run(coordinator.sync_due_operations()).unwrap_err();

    assert_eq!(error, ApplicationError::Store("store write failed".into()));
    assert_eq!(store.snapshot()[0].status, DutyQueueStatus::Syncing);
    assert_eq!(gateway.calls.lock().unwrap().as_slice(), &[id]);

    let replay = DutySyncCoordinator::new(store.clone(), gateway.clone(), FakeClock::default());
    let outcome = run(replay.sync_due_operations()).unwrap();

    assert_eq!(outcome.completed, 1);
    assert_eq!(gateway.calls.lock().unwrap().as_slice(), &[id, id]);
    assert_eq!(store.snapshot()[0].status, DutyQueueStatus::Completed);
}

#[test]
fn completed_operations_are_reloaded_before_next_operation_and_summary_matches_results() {
    let session = Uuid::new_v4();
    let first = operation(session, 1, 0);
    let second = operation(session, 2, 0);
    let first_id = first.id;
    let second_id = second.id;
    let store = FakeStore::new(vec![first, second]);
    let (coordinator, gateway) = coordinator(&store, FakeClock::default());

    let outcome = run(coordinator.sync_due_operations()).unwrap();

    assert_eq!(
        gateway.calls.lock().unwrap().as_slice(),
        &[first_id, second_id]
    );
    assert_eq!(store.counts().0, 4);
    assert_eq!(outcome.attempted, outcome.operations.len());
    assert_eq!(outcome.completed, 2);
    assert_eq!(outcome.retry_scheduled, 0);
    assert_eq!(outcome.permanently_failed, 0);
    assert!(
        outcome
            .operations
            .iter()
            .all(|item| item.result == DutyOperationSyncResult::Completed)
    );
}

#[test]
fn selected_operation_states_are_always_valid_for_mark_syncing() {
    let client = Uuid::new_v4();
    let statuses = [
        DutyQueueStatus::Pending,
        DutyQueueStatus::Syncing,
        DutyQueueStatus::Completed,
        DutyQueueStatus::Failed,
        DutyQueueStatus::Cancelled,
    ];
    let operations = statuses
        .into_iter()
        .enumerate()
        .map(|(index, status)| {
            let mut item = operation(client, index as u64, 0);
            item.status = status;
            item
        })
        .collect::<Vec<_>>();
    let selected = edp_sync::ready_operations(&operations, 10);

    assert!(selected.iter().all(|item| matches!(
        item.status,
        DutyQueueStatus::Pending | DutyQueueStatus::Syncing
    )));
    assert!(!selected.iter().any(|item| matches!(
        item.status,
        DutyQueueStatus::Completed | DutyQueueStatus::Failed | DutyQueueStatus::Cancelled
    )));
}
