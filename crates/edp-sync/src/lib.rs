use edp_core::{DutyOperation, DutyQueueStatus};

pub fn ready_operations(operations: &[DutyOperation], now_ms: u64) -> Vec<DutyOperation> {
    let mut ordered = operations
        .iter()
        .filter(|operation| {
            matches!(
                operation.status,
                DutyQueueStatus::Pending
                    | DutyQueueStatus::Syncing
                    | DutyQueueStatus::Failed
                    | DutyQueueStatus::Unknown
                    | DutyQueueStatus::Quarantined
            )
        })
        .cloned()
        .collect::<Vec<_>>();
    ordered.sort_by(|left, right| {
        let sequence_order = match (left.sequence, right.sequence) {
            (Some(left_sequence), Some(right_sequence)) => left_sequence.cmp(&right_sequence),
            _ => std::cmp::Ordering::Equal,
        };
        sequence_order.then_with(|| left.created_at.cmp(&right.created_at))
    });

    let mut seen_sessions = std::collections::HashSet::new();
    ordered.retain(|operation| seen_sessions.insert(operation.client_id));
    ordered.retain(|operation| {
        matches!(
            operation.status,
            DutyQueueStatus::Pending | DutyQueueStatus::Syncing
        ) && operation.next_attempt_at_ms <= now_ms
    });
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
            generation: None,
            kind: DutyOperationKind::CreateSession,
            sequence: Some(due_at),
            created_at: format!("{due_at:020}"),
            payload: serde_json::Value::Null,
            attachment_ids: Vec::new(),
            status,
            retry_count: 0,
            next_attempt_at_ms: due_at,
            last_error: None,
            server_receipt: None,
            failure_class: None,
            failure_disposition: None,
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

    #[test]
    fn failed_or_unknown_head_blocks_later_operations_for_the_session() {
        let client_id = Uuid::new_v4();
        let mut failed_head = operation(client_id, DutyQueueStatus::Failed, 0);
        failed_head.sequence = Some(1);
        failed_head.failure_disposition = Some(edp_core::DutyFailureDisposition::Unknown);
        let mut later = operation(client_id, DutyQueueStatus::Pending, 0);
        later.sequence = Some(2);
        let independent = operation(Uuid::new_v4(), DutyQueueStatus::Pending, 0);

        let ready = ready_operations(&[later, failed_head, independent.clone()], 10);

        assert_eq!(ready.len(), 1);
        assert_eq!(ready[0].id, independent.id);
    }

    #[test]
    fn quarantined_and_explicit_unknown_heads_block_later_operations() {
        let client_id = Uuid::new_v4();
        let mut quarantined = operation(client_id, DutyQueueStatus::Quarantined, 0);
        quarantined.sequence = Some(1);
        let mut later = operation(client_id, DutyQueueStatus::Pending, 0);
        later.sequence = Some(2);
        assert!(ready_operations(&[later.clone(), quarantined], 1).is_empty());

        let mut unknown = operation(client_id, DutyQueueStatus::Unknown, 0);
        unknown.sequence = Some(1);
        assert!(ready_operations(&[later, unknown], 1).is_empty());
    }

    #[test]
    fn legacy_failed_head_without_sequence_blocks_later_session_work() {
        let client_id = Uuid::new_v4();
        let mut failed_head = operation(client_id, DutyQueueStatus::Failed, 0);
        failed_head.sequence = None;
        failed_head.created_at = "2026-01-01T00:00:00Z".into();
        let mut later = operation(client_id, DutyQueueStatus::Pending, 0);
        later.sequence = Some(2);
        later.created_at = "2026-01-02T00:00:00Z".into();

        assert!(ready_operations(&[later, failed_head], 10).is_empty());
    }
}
