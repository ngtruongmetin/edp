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
pub fn effective_violation_quantity_json(input_json: String) -> Result<f64, String> {
    scoring_input(&input_json).map(|input| edp_core::effective_violation_quantity(&input))
}

#[uniffi::export]
pub fn effective_violation_score_json(input_json: String) -> Result<f64, String> {
    scoring_input(&input_json).map(|input| edp_core::effective_violation_score(&input))
}

#[uniffi::export]
pub fn exempted_violation_quantity_json(input_json: String) -> Result<f64, String> {
    scoring_input(&input_json).map(|input| edp_core::exempted_violation_quantity(&input))
}

#[uniffi::export]
pub fn duty_total_score_json(violations_json: String, bonus_points: f64) -> Result<f64, String> {
    serde_json::from_str::<Vec<edp_core::DutyViolationScoringInput>>(&violations_json)
        .map(|violations| edp_core::duty_total_score(&violations, bonus_points))
        .map_err(|error| error.to_string())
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

fn scoring_input(input_json: &str) -> Result<edp_core::DutyViolationScoringInput, String> {
    serde_json::from_str(input_json).map_err(|error| error.to_string())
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
    fn mobile_scoring_bridge_uses_core_rules() {
        let input = r#"{"quantity":5,"exempted_quantity":2,"score_delta":-3}"#;
        assert_eq!(
            effective_violation_quantity_json(input.into()).unwrap(),
            3.0
        );
        assert_eq!(effective_violation_score_json(input.into()).unwrap(), -9.0);
        assert_eq!(exempted_violation_quantity_json(input.into()).unwrap(), 2.0);
        assert_eq!(
            duty_total_score_json(format!("[{input}]"), 4.0).unwrap(),
            -5.0
        );
    }

    #[test]
    fn mobile_boundary_uses_core_operation_transitions() {
        let operation = edp_core::DutyOperation {
            id: uuid::Uuid::new_v4(),
            client_id: uuid::Uuid::new_v4(),
            owner_class: "12A1".into(),
            generation: Some(edp_core::DutyGenerationEnvelope {
                school_year_id: 4,
                generation: 1,
                generation_capability: "test-capability".into(),
                installation_id: "test-installation".into(),
            }),
            kind: edp_core::DutyOperationKind::CreateSession,
            sequence: Some(1),
            created_at: "2026-12-25T00:00:00Z".into(),
            payload: serde_json::Value::Null,
            attachment_ids: Vec::new(),
            status: edp_core::DutyQueueStatus::Pending,
            retry_count: 0,
            next_attempt_at_ms: 0,
            last_error: None,
            server_receipt: None,
            failure_class: None,
            failure_disposition: None,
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
