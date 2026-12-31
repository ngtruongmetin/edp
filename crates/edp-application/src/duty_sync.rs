use std::time::{SystemTime, UNIX_EPOCH};
use std::{future::Future, pin::Pin};

use edp_core::{DutyFailureClass, DutyOperation, DutyQueueStatus, QueueError};
use thiserror::Error;

pub type PortFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

pub trait DutyOperationStore: Send + Sync {
    fn load_operations<'a>(&'a self) -> PortFuture<'a, Result<Vec<DutyOperation>, String>>;

    fn save_operation<'a>(
        &'a self,
        operation: &'a DutyOperation,
    ) -> PortFuture<'a, Result<(), String>>;
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DutyAttachment {
    pub id: uuid::Uuid,
    pub file_name: String,
    pub mime_type: String,
    pub byte_size: u64,
    pub sha256: String,
    pub bytes: Vec<u8>,
}

#[derive(Clone, Debug, Error, PartialEq, Eq)]
pub enum DutyAttachmentError {
    #[error("attachment source is missing")]
    Missing,
    #[error("attachment is corrupt: {0}")]
    Corrupt(String),
    #[error("attachment storage failed: {0}")]
    Storage(String),
}

pub trait DutyAttachmentStore: Send + Sync {
    fn load_attachment<'a>(
        &'a self,
        id: uuid::Uuid,
    ) -> PortFuture<'a, Result<DutyAttachment, DutyAttachmentError>>;
}

pub trait DutyOperationGateway: Send + Sync {
    fn submit<'a>(
        &'a self,
        operation: &'a DutyOperation,
    ) -> PortFuture<'a, Result<DutyGatewayReceipt, GatewayError>>;

    fn reconcile_completed<'a>(
        &'a self,
        _operations: &'a [DutyOperation],
    ) -> PortFuture<'a, Result<Vec<DutyGatewayReceipt>, GatewayError>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct DutyGatewayReceipt {
    pub operation_id: uuid::Uuid,
    pub response: serde_json::Value,
}

pub trait DutySyncClock: Send + Sync {
    fn now_ms(&self) -> Result<u64, String>;
    fn timestamp(&self) -> Result<String, String>;
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SystemDutySyncClock;

impl DutySyncClock for SystemDutySyncClock {
    fn now_ms(&self) -> Result<u64, String> {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_millis().try_into().unwrap_or(u64::MAX))
            .map_err(|error| error.to_string())
    }

    fn timestamp(&self) -> Result<String, String> {
        Ok(self.now_ms()?.to_string())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct GatewayError {
    pub message: String,
    pub retryable: bool,
    pub failure_class: DutyFailureClass,
}

impl GatewayError {
    pub fn retryable(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: true,
            failure_class: DutyFailureClass::Network,
        }
    }

    pub fn permanent(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            failure_class: DutyFailureClass::Validation,
        }
    }

    pub fn generation_closed(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            failure_class: DutyFailureClass::GenerationClosed,
        }
    }

    pub fn generation_required(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            failure_class: DutyFailureClass::GenerationRequired,
        }
    }

    pub fn generation_capability_invalid(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            failure_class: DutyFailureClass::GenerationCapabilityInvalid,
        }
    }

    pub fn maintenance(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            failure_class: DutyFailureClass::MaintenanceMode,
        }
    }

    pub fn attachment_missing(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            failure_class: DutyFailureClass::AttachmentMissing,
        }
    }

    pub fn attachment_corrupt(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            retryable: false,
            failure_class: DutyFailureClass::AttachmentCorrupt,
        }
    }
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum ApplicationError {
    #[error("duty operation store failed: {0}")]
    Store(String),
    #[error("duty sync clock failed: {0}")]
    Clock(String),
    #[error("duty operation transition failed: {0}")]
    Domain(#[from] QueueError),
    #[error("duty operation gateway failed: {0}")]
    Gateway(String),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum DutyOperationSyncResult {
    Completed,
    RetryScheduled {
        retry_count: u32,
        next_attempt_at_ms: u64,
        message: String,
    },
    PermanentlyFailed {
        retry_count: u32,
        message: String,
    },
    Quarantined {
        message: String,
    },
    Paused {
        message: String,
    },
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DutyOperationOutcome {
    pub operation_id: String,
    pub result: DutyOperationSyncResult,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct DutySyncOutcome {
    pub attempted: usize,
    pub completed: usize,
    pub retry_scheduled: usize,
    pub permanently_failed: usize,
    pub quarantined: usize,
    pub paused: usize,
    pub operations: Vec<DutyOperationOutcome>,
}

pub struct DutySyncCoordinator<S, G, C> {
    store: S,
    gateway: G,
    clock: C,
}

impl<S, G, C> DutySyncCoordinator<S, G, C>
where
    S: DutyOperationStore,
    G: DutyOperationGateway,
    C: DutySyncClock,
{
    pub fn new(store: S, gateway: G, clock: C) -> Self {
        Self {
            store,
            gateway,
            clock,
        }
    }

    pub async fn sync_due_operations(&self) -> Result<DutySyncOutcome, ApplicationError> {
        let mut outcome = DutySyncOutcome::default();

        let operations = self
            .store
            .load_operations()
            .await
            .map_err(ApplicationError::Store)?;
        let reconciled = self
            .gateway
            .reconcile_completed(&operations)
            .await
            .map_err(|error| ApplicationError::Gateway(error.message))?;
        for receipt in reconciled {
            let Some(mut operation) = operations
                .iter()
                .find(|operation| operation.id == receipt.operation_id)
                .cloned()
            else {
                continue;
            };
            operation.mark_reconciled_completed(
                self.clock.timestamp().map_err(ApplicationError::Clock)?,
            )?;
            operation.server_receipt = Some(receipt.response);
            self.store
                .save_operation(&operation)
                .await
                .map_err(ApplicationError::Store)?;
            outcome.completed += 1;
            outcome.operations.push(DutyOperationOutcome {
                operation_id: operation.id.to_string(),
                result: DutyOperationSyncResult::Completed,
            });
        }

        loop {
            let operations = self
                .store
                .load_operations()
                .await
                .map_err(ApplicationError::Store)?;
            if !operations.iter().any(|operation| {
                matches!(
                    operation.status,
                    DutyQueueStatus::Pending | DutyQueueStatus::Syncing
                )
            }) {
                break;
            }
            let now_ms = self.clock.now_ms().map_err(ApplicationError::Clock)?;
            let Some(mut operation) = edp_sync::ready_operations(&operations, now_ms)
                .into_iter()
                .next()
            else {
                break;
            };

            if operation.generation.is_none() {
                let message =
                    "Legacy queue record has no verified school-year generation.".to_owned();
                operation.quarantine(message.clone(), DutyFailureClass::GenerationRequired);
                self.store
                    .save_operation(&operation)
                    .await
                    .map_err(ApplicationError::Store)?;
                outcome.quarantined += 1;
                outcome.operations.push(DutyOperationOutcome {
                    operation_id: operation.id.to_string(),
                    result: DutyOperationSyncResult::Quarantined { message },
                });
                continue;
            }

            operation.mark_syncing()?;
            self.store
                .save_operation(&operation)
                .await
                .map_err(ApplicationError::Store)?;
            outcome.attempted += 1;

            match self.gateway.submit(&operation).await {
                Ok(receipt) => {
                    operation.server_receipt = Some(receipt.response);
                    operation
                        .mark_completed(self.clock.timestamp().map_err(ApplicationError::Clock)?)?;
                    self.store
                        .save_operation(&operation)
                        .await
                        .map_err(ApplicationError::Store)?;
                    outcome.completed += 1;
                    outcome.operations.push(DutyOperationOutcome {
                        operation_id: operation.id.to_string(),
                        result: DutyOperationSyncResult::Completed,
                    });
                }
                Err(error) => {
                    let quarantined = matches!(
                        error.failure_class,
                        DutyFailureClass::GenerationClosed
                            | DutyFailureClass::GenerationRequired
                            | DutyFailureClass::GenerationCapabilityInvalid
                            | DutyFailureClass::IdempotencyConflict
                            | DutyFailureClass::AttachmentMissing
                            | DutyFailureClass::AttachmentCorrupt
                    );
                    let paused = error.failure_class == DutyFailureClass::MaintenanceMode;
                    if quarantined {
                        operation.quarantine(error.message.clone(), error.failure_class);
                        self.store
                            .save_operation(&operation)
                            .await
                            .map_err(ApplicationError::Store)?;
                        outcome.quarantined += 1;
                        outcome.operations.push(DutyOperationOutcome {
                            operation_id: operation.id.to_string(),
                            result: DutyOperationSyncResult::Quarantined {
                                message: error.message,
                            },
                        });
                        break;
                    }
                    operation.mark_failed(
                        error.message.clone(),
                        self.clock.now_ms().map_err(ApplicationError::Clock)?,
                        error.retryable,
                    )?;
                    operation.failure_class = Some(error.failure_class);
                    if paused {
                        operation.failure_disposition =
                            Some(edp_core::DutyFailureDisposition::Paused);
                    }
                    self.store
                        .save_operation(&operation)
                        .await
                        .map_err(ApplicationError::Store)?;
                    if error.retryable {
                        outcome.retry_scheduled += 1;
                        outcome.operations.push(DutyOperationOutcome {
                            operation_id: operation.id.to_string(),
                            result: DutyOperationSyncResult::RetryScheduled {
                                retry_count: operation.retry_count,
                                next_attempt_at_ms: operation.next_attempt_at_ms,
                                message: error.message,
                            },
                        });
                    } else if paused {
                        outcome.paused += 1;
                        outcome.operations.push(DutyOperationOutcome {
                            operation_id: operation.id.to_string(),
                            result: DutyOperationSyncResult::Paused {
                                message: error.message,
                            },
                        });
                        break;
                    } else {
                        outcome.permanently_failed += 1;
                        outcome.operations.push(DutyOperationOutcome {
                            operation_id: operation.id.to_string(),
                            result: DutyOperationSyncResult::PermanentlyFailed {
                                retry_count: operation.retry_count,
                                message: error.message,
                            },
                        });
                    }
                }
            }
        }

        Ok(outcome)
    }
}

#[cfg(test)]
mod audit_tests;

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use edp_core::{DutyGenerationEnvelope, DutyOperationKind, DutyQueueStatus};
    use uuid::Uuid;

    use super::*;

    #[derive(Clone)]
    struct FakeStore {
        operations: Arc<Mutex<Vec<DutyOperation>>>,
        events: Arc<Mutex<Vec<String>>>,
        fail_next_save: Arc<Mutex<bool>>,
    }

    impl FakeStore {
        fn new(operations: Vec<DutyOperation>) -> Self {
            Self {
                operations: Arc::new(Mutex::new(operations)),
                events: Arc::new(Mutex::new(Vec::new())),
                fail_next_save: Arc::new(Mutex::new(false)),
            }
        }

        fn snapshot(&self) -> Vec<DutyOperation> {
            self.operations.lock().unwrap().clone()
        }

        fn events(&self) -> Vec<String> {
            self.events.lock().unwrap().clone()
        }

        fn fail_next_save(&self) {
            *self.fail_next_save.lock().unwrap() = true;
        }
    }

    impl DutyOperationStore for FakeStore {
        fn load_operations<'a>(&'a self) -> PortFuture<'a, Result<Vec<DutyOperation>, String>> {
            Box::pin(async move { Ok(self.snapshot()) })
        }

        fn save_operation<'a>(
            &'a self,
            operation: &'a DutyOperation,
        ) -> PortFuture<'a, Result<(), String>> {
            Box::pin(async move {
                if std::mem::take(&mut *self.fail_next_save.lock().unwrap()) {
                    return Err("disk unavailable".into());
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
                    .push(format!("save:{:?}", operation.status));
                Ok(())
            })
        }
    }

    #[derive(Clone)]
    struct FakeGateway {
        failures: Arc<Mutex<Vec<(Uuid, GatewayError)>>>,
        server_completed: Arc<Mutex<Vec<Uuid>>>,
        events: Arc<Mutex<Vec<String>>>,
    }

    impl FakeGateway {
        fn new(events: Arc<Mutex<Vec<String>>>) -> Self {
            Self {
                failures: Arc::new(Mutex::new(Vec::new())),
                server_completed: Arc::new(Mutex::new(Vec::new())),
                events,
            }
        }

        fn fail(&self, id: Uuid, error: GatewayError) {
            self.failures.lock().unwrap().push((id, error));
        }

        fn complete_on_server(&self, id: Uuid) {
            self.server_completed.lock().unwrap().push(id);
        }
    }

    impl DutyOperationGateway for FakeGateway {
        fn submit<'a>(
            &'a self,
            operation: &'a DutyOperation,
        ) -> PortFuture<'a, Result<DutyGatewayReceipt, GatewayError>> {
            Box::pin(async move {
                self.events
                    .lock()
                    .unwrap()
                    .push(format!("submit:{}", operation.id));
                let mut failures = self.failures.lock().unwrap();
                let Some(position) = failures.iter().position(|(id, _)| *id == operation.id) else {
                    return Ok(DutyGatewayReceipt {
                        operation_id: operation.id,
                        response: serde_json::json!({"success": true}),
                    });
                };
                Err(failures.remove(position).1)
            })
        }

        fn reconcile_completed<'a>(
            &'a self,
            _: &'a [DutyOperation],
        ) -> PortFuture<'a, Result<Vec<DutyGatewayReceipt>, GatewayError>> {
            Box::pin(async move {
                Ok(self
                    .server_completed
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|id| DutyGatewayReceipt {
                        operation_id: *id,
                        response: serde_json::json!({"success": true, "id": 42}),
                    })
                    .collect())
            })
        }
    }

    struct FakeClock;

    impl DutySyncClock for FakeClock {
        fn now_ms(&self) -> Result<u64, String> {
            Ok(10)
        }

        fn timestamp(&self) -> Result<String, String> {
            Ok("2026-12-27T00:00:00Z".into())
        }
    }

    fn operation(client_id: Uuid, sequence: u64) -> DutyOperation {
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
            next_attempt_at_ms: 0,
            last_error: None,
            server_receipt: None,
            failure_class: None,
            failure_disposition: None,
            completed_at: None,
        }
    }

    fn coordinator(
        operations: Vec<DutyOperation>,
    ) -> (
        DutySyncCoordinator<FakeStore, FakeGateway, FakeClock>,
        FakeStore,
        FakeGateway,
    ) {
        let store = FakeStore::new(operations);
        let gateway = FakeGateway::new(store.events.clone());
        (
            DutySyncCoordinator::new(store.clone(), gateway.clone(), FakeClock),
            store,
            gateway,
        )
    }

    #[test]
    fn completes_operations_in_sequence_and_persists_syncing_before_submit() {
        let session = Uuid::new_v4();
        let first = operation(session, 1);
        let second = operation(session, 2);
        let first_id = first.id;
        let second_id = second.id;
        let (coordinator, store, _) = coordinator(vec![first, second]);

        let outcome = futures_lite(coordinator.sync_due_operations()).unwrap();

        assert_eq!(
            outcome,
            DutySyncOutcome {
                attempted: 2,
                completed: 2,
                retry_scheduled: 0,
                permanently_failed: 0,
                quarantined: 0,
                paused: 0,
                operations: vec![
                    DutyOperationOutcome {
                        operation_id: first_id.to_string(),
                        result: DutyOperationSyncResult::Completed,
                    },
                    DutyOperationOutcome {
                        operation_id: second_id.to_string(),
                        result: DutyOperationSyncResult::Completed,
                    },
                ],
            }
        );
        let events = store.events();
        assert_eq!(events[0], "save:Syncing");
        assert_eq!(events[1], format!("submit:{first_id}"));
        assert!(
            events
                .iter()
                .position(|e| e == &format!("submit:{first_id}"))
                < events
                    .iter()
                    .position(|e| e == &format!("submit:{second_id}"))
        );
        assert!(
            store
                .snapshot()
                .iter()
                .all(|item| item.status == DutyQueueStatus::Completed)
        );
        assert!(
            store
                .snapshot()
                .iter()
                .all(|item| item.server_receipt == Some(serde_json::json!({"success": true})))
        );
    }

    #[test]
    fn server_receipt_completes_unknown_operation_before_attachment_replay() {
        let mut item = operation(Uuid::new_v4(), 1);
        item.kind = DutyOperationKind::UploadEvidence;
        item.status = DutyQueueStatus::Unknown;
        item.failure_disposition = Some(edp_core::DutyFailureDisposition::Unknown);
        let id = item.id;
        let (coordinator, store, gateway) = coordinator(vec![item]);
        gateway.complete_on_server(id);

        let outcome = futures_lite(coordinator.sync_due_operations()).unwrap();

        assert_eq!(outcome.completed, 1);
        assert_eq!(outcome.attempted, 0);
        assert_eq!(store.snapshot()[0].status, DutyQueueStatus::Completed);
        assert_eq!(
            store.snapshot()[0].server_receipt,
            Some(serde_json::json!({"success": true, "id": 42}))
        );
        assert!(
            !store
                .events()
                .iter()
                .any(|event| event == &format!("submit:{id}"))
        );
    }

    #[test]
    fn retryable_failure_blocks_later_work_for_that_session_but_not_others() {
        let blocked_session = Uuid::new_v4();
        let other_session = Uuid::new_v4();
        let first = operation(blocked_session, 1);
        let later = operation(blocked_session, 2);
        let independent = operation(other_session, 1);
        let first_id = first.id;
        let later_id = later.id;
        let independent_id = independent.id;
        let (coordinator, store, gateway) = coordinator(vec![first, later, independent]);
        gateway.fail(first_id, GatewayError::retryable("temporary outage"));

        let outcome = futures_lite(coordinator.sync_due_operations());

        assert_eq!(outcome.unwrap().retry_scheduled, 1);
        let stored = store.snapshot();
        let retry = stored.iter().find(|item| item.id == first_id).unwrap();
        assert_eq!(retry.status, DutyQueueStatus::Pending);
        assert_eq!(retry.retry_count, 1);
        assert_eq!(retry.next_attempt_at_ms, 1_010);
        assert_eq!(
            stored
                .iter()
                .find(|item| item.id == later_id)
                .unwrap()
                .status,
            DutyQueueStatus::Pending
        );
        assert_eq!(
            stored
                .iter()
                .find(|item| item.id == independent_id)
                .unwrap()
                .status,
            DutyQueueStatus::Completed
        );
        assert!(
            !store
                .events()
                .iter()
                .any(|event| event == &format!("submit:{later_id}"))
        );
    }

    #[test]
    fn legacy_operation_without_generation_is_quarantined_and_blocks_its_session() {
        let session = Uuid::new_v4();
        let mut legacy = operation(session, 1);
        legacy.generation = None;
        let later = operation(session, 2);
        let later_id = later.id;
        let (coordinator, store, _) = coordinator(vec![legacy, later]);

        let outcome = futures_lite(coordinator.sync_due_operations()).unwrap();

        assert_eq!(outcome.quarantined, 1);
        let stored = store.snapshot();
        assert_eq!(stored[0].status, DutyQueueStatus::Quarantined);
        assert_eq!(
            stored[0].failure_disposition,
            Some(edp_core::DutyFailureDisposition::Quarantined)
        );
        assert_eq!(stored[1].id, later_id);
        assert_eq!(stored[1].status, DutyQueueStatus::Pending);
        assert!(
            !store
                .events()
                .iter()
                .any(|event| event == &format!("submit:{later_id}"))
        );
    }

    #[test]
    fn permanent_gateway_failure_uses_core_terminal_state() {
        let item = operation(Uuid::new_v4(), 1);
        let id = item.id;
        let (coordinator, store, gateway) = coordinator(vec![item]);
        gateway.fail(id, GatewayError::permanent("invalid operation"));

        let outcome = futures_lite(coordinator.sync_due_operations()).unwrap();

        assert_eq!(outcome.permanently_failed, 1);
        let item = store.snapshot().remove(0);
        assert_eq!(item.status, DutyQueueStatus::Failed);
        assert_eq!(item.next_attempt_at_ms, u64::MAX);
    }

    #[test]
    fn missing_attachment_is_quarantined_and_blocks_later_session_work() {
        let session = Uuid::new_v4();
        let mut first = operation(session, 1);
        first.kind = DutyOperationKind::UploadEvidence;
        first.attachment_ids.push(Uuid::new_v4());
        let first_id = first.id;
        let later = operation(session, 2);
        let later_id = later.id;
        let (coordinator, store, gateway) = coordinator(vec![first, later]);
        gateway.fail(
            first_id,
            GatewayError::attachment_missing("attachment missing"),
        );

        let outcome = futures_lite(coordinator.sync_due_operations()).unwrap();

        assert_eq!(outcome.quarantined, 1);
        let stored = store.snapshot();
        let quarantined = stored.iter().find(|item| item.id == first_id).unwrap();
        assert_eq!(quarantined.status, DutyQueueStatus::Quarantined);
        assert_eq!(
            quarantined.failure_class,
            Some(DutyFailureClass::AttachmentMissing)
        );
        assert_eq!(
            stored
                .iter()
                .find(|item| item.id == later_id)
                .unwrap()
                .status,
            DutyQueueStatus::Pending
        );
        assert!(
            !store
                .events()
                .iter()
                .any(|event| event == &format!("submit:{later_id}"))
        );
    }

    #[test]
    fn maintenance_pauses_and_blocks_later_work_for_the_session() {
        let session = Uuid::new_v4();
        let first = operation(session, 1);
        let first_id = first.id;
        let later = operation(session, 2);
        let later_id = later.id;
        let (coordinator, store, gateway) = coordinator(vec![first, later]);
        gateway.fail(first_id, GatewayError::maintenance("maintenance active"));

        let outcome = futures_lite(coordinator.sync_due_operations()).unwrap();

        assert_eq!(outcome.paused, 1);
        assert_eq!(outcome.permanently_failed, 0);
        let stored = store.snapshot();
        let paused = stored.iter().find(|item| item.id == first_id).unwrap();
        assert_eq!(
            paused.failure_class,
            Some(DutyFailureClass::MaintenanceMode)
        );
        assert_eq!(
            paused.failure_disposition,
            Some(edp_core::DutyFailureDisposition::Paused)
        );
        assert!(
            !store
                .events()
                .iter()
                .any(|event| event == &format!("submit:{later_id}"))
        );
    }

    #[test]
    fn storage_failure_before_send_prevents_gateway_side_effect() {
        let item = operation(Uuid::new_v4(), 1);
        let (coordinator, store, _) = coordinator(vec![item]);
        store.fail_next_save();

        let error = futures_lite(coordinator.sync_due_operations()).unwrap_err();

        assert_eq!(error, ApplicationError::Store("disk unavailable".into()));
        assert!(
            !store
                .events()
                .iter()
                .any(|event| event.starts_with("submit:"))
        );
    }

    fn futures_lite<F: Future>(future: F) -> F::Output {
        use std::task::{Context, Poll, Waker};

        let waker = Waker::noop();
        let mut context = Context::from_waker(waker);
        let mut future = std::pin::pin!(future);
        match future.as_mut().poll(&mut context) {
            Poll::Ready(output) => output,
            Poll::Pending => panic!("fake port futures should complete immediately"),
        }
    }
}
