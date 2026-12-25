use edp_core::{DutyOperation, DutyQueueStatus};

pub fn ready_operations(operations: &[DutyOperation], now_ms: u64) -> Vec<DutyOperation> {
    let mut ordered = operations
        .iter()
        .filter(|operation| {
            matches!(
                operation.status,
                DutyQueueStatus::Pending | DutyQueueStatus::Syncing
            )
        })
        .cloned()
        .collect::<Vec<_>>();
    ordered.sort_by(|left, right| {
        left.sequence
            .unwrap_or(u64::MAX)
            .cmp(&right.sequence.unwrap_or(u64::MAX))
            .then_with(|| left.created_at.cmp(&right.created_at))
    });

    let mut seen_sessions = std::collections::HashSet::new();
    ordered.retain(|operation| seen_sessions.insert(operation.client_id));
    ordered.retain(|operation| operation.next_attempt_at_ms <= now_ms);
    ordered
}

#[cfg(test)]
mod tests {
    use super::*;
    use edp_core::{DutyOperationKind, DutyQueueStatus};
    use uuid::Uuid;

    fn operation(client_id: Uuid, status: DutyQueueStatus, due_at: u64) -> DutyOperation {
        DutyOperation {
            id: Uuid::new_v4(),
            client_id,
            owner_class: "12A1".into(),
            kind: DutyOperationKind::CreateSession,
            sequence: Some(due_at),
            created_at: format!("{due_at:020}"),
            payload: serde_json::Value::Null,
            attachment_ids: Vec::new(),
            status,
            retry_count: 0,
            next_attempt_at_ms: due_at,
            last_error: None,
            completed_at: None,
        }
    }

    #[test]
    fn only_first_due_operation_per_session_is_ready() {
        let client_id = Uuid::new_v4();
        let items = vec![
            operation(client_id, DutyQueueStatus::Pending, 1),
            operation(client_id, DutyQueueStatus::Pending, 2),
            operation(Uuid::new_v4(), DutyQueueStatus::Pending, 3),
            operation(Uuid::new_v4(), DutyQueueStatus::Failed, 1),
            operation(Uuid::new_v4(), DutyQueueStatus::Pending, 20),
        ];
        let ready = ready_operations(&items, 10);
        assert_eq!(ready.len(), 2);
        assert_eq!(ready[0].client_id, client_id);
    }

    #[test]
    fn a_later_operation_cannot_pass_a_delayed_operation() {
        let client_id = Uuid::new_v4();
        let mut earlier = operation(client_id, DutyQueueStatus::Pending, 100);
        earlier.sequence = Some(1);
        let mut later = operation(client_id, DutyQueueStatus::Pending, 0);
        later.sequence = Some(2);

        assert!(ready_operations(&[later, earlier], 10).is_empty());
    }
}
