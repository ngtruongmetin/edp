uniffi::setup_scaffolding!();

#[uniffi::export]
pub fn validate_class_name(value: String) -> String {
    let normalized = value.trim().to_uppercase();
    if normalized.len() >= 3
        && normalized
            .chars()
            .all(|character| character.is_ascii_alphanumeric())
    {
        normalized
    } else {
        String::new()
    }
}

#[uniffi::export]
pub fn retry_delay_ms(retry_count: u32) -> u64 {
    edp_core::retry_delay(retry_count)
}

#[uniffi::export]
pub fn mark_operation_syncing(operation_json: String) -> String {
    update_operation(operation_json, |operation| operation.mark_syncing())
}

#[uniffi::export]
pub fn mark_operation_completed(operation_json: String, completed_at: String) -> String {
    update_operation(operation_json, |operation| {
        operation.mark_completed(completed_at)
    })
}

#[uniffi::export]
pub fn mark_operation_failed(
    operation_json: String,
    message: String,
    now_ms: u64,
    retryable: bool,
) -> String {
    update_operation(operation_json, |operation| {
        operation.mark_failed(message, now_ms, retryable)
    })
}

fn update_operation(
    operation_json: String,
    update: impl FnOnce(&mut edp_core::DutyOperation) -> Result<(), edp_core::QueueError>,
) -> String {
    let result = serde_json::from_str::<edp_core::DutyOperation>(&operation_json)
        .map_err(|error| error.to_string())
        .and_then(|mut operation| {
            update(&mut operation).map_err(|error| error.to_string())?;
            serde_json::to_string(&operation).map_err(|error| error.to_string())
        });
    match result {
        Ok(value) => value,
        Err(error) => serde_json::json!({ "error": error }).to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn class_name_normalization_is_stable() {
        assert_eq!(validate_class_name(" 12a1 ".into()), "12A1");
        assert_eq!(validate_class_name("12 A1".into()), "");
    }

    #[test]
    fn retry_schedule_is_exposed_without_conversion_loss() {
        assert_eq!(retry_delay_ms(2), 2_000);
    }

    #[test]
    fn mobile_boundary_uses_core_operation_transitions() {
        let operation = edp_core::DutyOperation {
            id: uuid::Uuid::new_v4(),
            client_id: uuid::Uuid::new_v4(),
            owner_class: "12A1".into(),
            kind: edp_core::DutyOperationKind::CreateSession,
            sequence: Some(1),
            created_at: "2026-12-25T00:00:00Z".into(),
            payload: serde_json::Value::Null,
            attachment_ids: Vec::new(),
            status: edp_core::DutyQueueStatus::Pending,
            retry_count: 0,
            next_attempt_at_ms: 0,
            last_error: None,
            completed_at: None,
        };
        let json = serde_json::to_string(&operation).unwrap();
        let syncing =
            serde_json::from_str::<edp_core::DutyOperation>(&mark_operation_syncing(json)).unwrap();
        assert_eq!(syncing.status, edp_core::DutyQueueStatus::Syncing);

        let failed = mark_operation_failed(
            serde_json::to_string(&syncing).unwrap(),
            "offline".into(),
            10,
            true,
        );
        let failed = serde_json::from_str::<edp_core::DutyOperation>(&failed).unwrap();
        assert_eq!(failed.status, edp_core::DutyQueueStatus::Pending);
        assert_eq!(failed.next_attempt_at_ms, 1_010);
    }
}
