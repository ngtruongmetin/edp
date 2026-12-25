use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DutyOperationKind {
    CreateSession,
    AddViolation,
    UpdateViolation,
    DeleteViolation,
    UploadEvidence,
    DeleteEvidence,
    Sign,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DutyQueueStatus {
    Pending,
    Syncing,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DutyOperation {
    pub id: Uuid,
    pub client_id: Uuid,
    pub owner_class: String,
    pub kind: DutyOperationKind,
    #[serde(default)]
    pub sequence: Option<u64>,
    pub created_at: String,
    pub payload: serde_json::Value,
    pub attachment_ids: Vec<Uuid>,
    pub status: DutyQueueStatus,
    pub retry_count: u32,
    pub next_attempt_at_ms: u64,
    pub last_error: Option<String>,
    pub completed_at: Option<String>,
}

#[derive(Debug, Error, PartialEq, Eq)]
pub enum QueueError {
    #[error("only pending or syncing operations can start syncing")]
    CannotStart,
    #[error("only syncing operations can complete or fail")]
    NotSyncing,
    #[error("completed and cancelled operations are terminal")]
    Terminal,
}

impl DutyOperation {
    pub fn mark_syncing(&mut self) -> Result<(), QueueError> {
        match self.status {
            DutyQueueStatus::Pending | DutyQueueStatus::Syncing => {
                self.status = DutyQueueStatus::Syncing;
                self.last_error = None;
                Ok(())
            }
            DutyQueueStatus::Completed | DutyQueueStatus::Cancelled => Err(QueueError::Terminal),
            DutyQueueStatus::Failed => Err(QueueError::CannotStart),
        }
    }

    pub fn mark_completed(&mut self, completed_at: String) -> Result<(), QueueError> {
        if self.status != DutyQueueStatus::Syncing {
            return Err(QueueError::NotSyncing);
        }
        self.status = DutyQueueStatus::Completed;
        self.completed_at = Some(completed_at);
        self.last_error = None;
        Ok(())
    }

    pub fn mark_failed(
        &mut self,
        message: String,
        now_ms: u64,
        retryable: bool,
    ) -> Result<(), QueueError> {
        if self.status != DutyQueueStatus::Syncing {
            return Err(QueueError::NotSyncing);
        }
        self.retry_count = self.retry_count.saturating_add(1);
        self.last_error = Some(message);
        self.status = if retryable {
            DutyQueueStatus::Pending
        } else {
            DutyQueueStatus::Failed
        };
        self.next_attempt_at_ms = if retryable {
            now_ms.saturating_add(retry_delay(self.retry_count))
        } else {
            u64::MAX
        };
        Ok(())
    }
}

pub fn retry_delay(retry_count: u32) -> u64 {
    const BASE_MS: u64 = 1_000;
    const MAX_MS: u64 = 60_000;
    BASE_MS
        .saturating_mul(1_u64 << retry_count.saturating_sub(1).min(8))
        .min(MAX_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn operation() -> DutyOperation {
        DutyOperation {
            id: Uuid::new_v4(),
            client_id: Uuid::new_v4(),
            owner_class: "12A1".into(),
            kind: DutyOperationKind::CreateSession,
            sequence: Some(1),
            created_at: "2026-12-25T00:00:00Z".into(),
            payload: serde_json::json!({ "date": "2026-12-25" }),
            attachment_ids: Vec::new(),
            status: DutyQueueStatus::Pending,
            retry_count: 0,
            next_attempt_at_ms: 0,
            last_error: None,
            completed_at: None,
        }
    }

    #[test]
    fn retry_schedule_is_exponential_and_capped() {
        assert_eq!(retry_delay(0), 1_000);
        assert_eq!(retry_delay(1), 1_000);
        assert_eq!(retry_delay(2), 2_000);
        assert_eq!(retry_delay(20), 60_000);
    }

    #[test]
    fn retryable_failure_returns_operation_to_pending() {
        let mut item = operation();
        item.mark_syncing().unwrap();
        item.mark_failed("offline".into(), 5_000, true).unwrap();
        assert_eq!(item.status, DutyQueueStatus::Pending);
        assert_eq!(item.retry_count, 1);
        assert_eq!(item.next_attempt_at_ms, 6_000);
        assert_eq!(item.last_error.as_deref(), Some("offline"));
    }

    #[test]
    fn permanent_failure_does_not_retry() {
        let mut item = operation();
        item.mark_syncing().unwrap();
        item.mark_failed("forbidden".into(), 5_000, false).unwrap();
        assert_eq!(item.status, DutyQueueStatus::Failed);
        assert_eq!(item.next_attempt_at_ms, u64::MAX);
    }

    #[test]
    fn terminal_operation_cannot_restart() {
        let mut item = operation();
        item.status = DutyQueueStatus::Completed;
        assert_eq!(item.mark_syncing(), Err(QueueError::Terminal));
    }

    #[test]
    fn operation_json_uses_backend_status_names() {
        let mut item = operation();
        item.status = DutyQueueStatus::Pending;
        let json = serde_json::to_value(item).unwrap();
        assert_eq!(json["status"], "pending");
        assert_eq!(json["kind"], "create_session");
    }
}
