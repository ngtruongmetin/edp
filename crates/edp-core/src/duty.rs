use serde::{Deserialize, Deserializer, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Clone, Debug, Default, PartialEq)]
pub enum DutyNumericValue {
    #[default]
    Missing,
    Null,
    Number(f64),
    Text(String),
    Boolean(bool),
}

impl<'de> Deserialize<'de> for DutyNumericValue {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        match serde_json::Value::deserialize(deserializer)? {
            serde_json::Value::Null => Ok(Self::Null),
            serde_json::Value::Number(value) => value
                .as_f64()
                .map(Self::Number)
                .ok_or_else(|| serde::de::Error::custom("numeric value is out of range")),
            serde_json::Value::String(value) => Ok(Self::Text(value)),
            serde_json::Value::Bool(value) => Ok(Self::Boolean(value)),
            serde_json::Value::Array(_) | serde_json::Value::Object(_) => Err(
                serde::de::Error::custom("expected a number, string, boolean, or null"),
            ),
        }
    }
}

impl DutyNumericValue {
    fn as_number(&self) -> f64 {
        match self {
            Self::Missing => f64::NAN,
            Self::Null => 0.0,
            Self::Number(value) => *value,
            Self::Text(value) if value.trim().is_empty() => 0.0,
            Self::Text(value) => javascript_number(value),
            Self::Boolean(value) => f64::from(u8::from(*value)),
        }
    }

    fn is_truthy(&self) -> bool {
        match self {
            Self::Missing | Self::Null => false,
            Self::Number(value) => *value != 0.0,
            Self::Text(value) => !value.is_empty(),
            Self::Boolean(value) => *value,
        }
    }
}

fn javascript_number(value: &str) -> f64 {
    let value =
        value.trim_matches(|character: char| character.is_whitespace() || character == '\u{FEFF}');
    if value.is_empty() {
        return 0.0;
    }

    for (prefix, radix) in [("0x", 16_u32), ("0b", 2), ("0o", 8)] {
        if value.starts_with(prefix) || value.starts_with(&prefix.to_uppercase()) {
            let digits = &value[2..];
            if digits.is_empty() {
                return f64::NAN;
            }
            if let Ok(number) = u128::from_str_radix(digits, radix) {
                return number as f64;
            }
            let mut number = 0.0;
            for character in digits.chars() {
                let Some(digit) = character.to_digit(radix) else {
                    return f64::NAN;
                };
                number = number * f64::from(radix) + f64::from(digit);
            }
            return number;
        }
    }

    if matches!(value, "Infinity" | "+Infinity") {
        return f64::INFINITY;
    }
    if value == "-Infinity" {
        return f64::NEG_INFINITY;
    }
    if !is_javascript_decimal(value) {
        return f64::NAN;
    }
    value.parse().unwrap_or(f64::NAN)
}

fn is_javascript_decimal(value: &str) -> bool {
    let bytes = value.as_bytes();
    let mut index = if matches!(bytes.first(), Some(b'+' | b'-')) {
        1
    } else {
        0
    };
    let mut digits = 0;

    while bytes.get(index).is_some_and(u8::is_ascii_digit) {
        digits += 1;
        index += 1;
    }
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            digits += 1;
            index += 1;
        }
    }
    if digits == 0 {
        return false;
    }

    if matches!(bytes.get(index), Some(b'e' | b'E')) {
        index += 1;
        if matches!(bytes.get(index), Some(b'+' | b'-')) {
            index += 1;
        }
        let exponent_start = index;
        while bytes.get(index).is_some_and(u8::is_ascii_digit) {
            index += 1;
        }
        if index == exponent_start {
            return false;
        }
    }

    index == bytes.len()
}

#[derive(Clone, Debug, Default, PartialEq, Deserialize)]
pub struct DutyViolationScoringInput {
    #[serde(default)]
    pub quantity: DutyNumericValue,
    #[serde(default)]
    pub exempted_quantity: DutyNumericValue,
    #[serde(default)]
    pub effective_quantity: DutyNumericValue,
    #[serde(default)]
    pub score_delta: DutyNumericValue,
}

pub fn effective_violation_quantity(input: &DutyViolationScoringInput) -> f64 {
    let effective = input.effective_quantity.as_number();
    if effective.is_finite() {
        return clamp_at_zero(effective);
    }

    let quantity = number_or_zero(&input.quantity);
    let exempted = number_or_zero(&input.exempted_quantity);
    clamp_at_zero(quantity - exempted)
}

pub fn exempted_violation_quantity(input: &DutyViolationScoringInput) -> f64 {
    clamp_at_zero(number_or_zero(&input.exempted_quantity))
}

pub fn effective_violation_score(input: &DutyViolationScoringInput) -> f64 {
    number_or_zero(&input.score_delta) * effective_violation_quantity(input)
}

pub fn duty_total_score(violations: &[DutyViolationScoringInput], bonus_points: f64) -> f64 {
    violations
        .iter()
        .map(effective_violation_score)
        .sum::<f64>()
        + bonus_points
}

fn number_or_zero(value: &DutyNumericValue) -> f64 {
    if value.is_truthy() {
        value.as_number()
    } else {
        0.0
    }
}

fn clamp_at_zero(value: f64) -> f64 {
    if value.is_nan() {
        value
    } else {
        value.max(0.0)
    }
}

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
    Unknown,
    Quarantined,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DutyGenerationEnvelope {
    pub school_year_id: u64,
    pub generation: u64,
    pub generation_capability: String,
    pub installation_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DutyFailureClass {
    Network,
    Server,
    MaintenanceMode,
    GenerationClosed,
    IdempotencyConflict,
    GenerationRequired,
    GenerationCapabilityInvalid,
    AttachmentMissing,
    AttachmentCorrupt,
    Validation,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DutyFailureDisposition {
    Retryable,
    Paused,
    Terminal,
    Unknown,
    Quarantined,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DutyGenerationDisposition {
    Current,
    Stale,
    Unknown,
    Quarantined,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DutyOperation {
    pub id: Uuid,
    pub client_id: Uuid,
    pub owner_class: String,
    #[serde(default)]
    pub generation: Option<DutyGenerationEnvelope>,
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
    #[serde(default)]
    pub server_receipt: Option<serde_json::Value>,
    #[serde(default)]
    pub failure_class: Option<DutyFailureClass>,
    #[serde(default)]
    pub failure_disposition: Option<DutyFailureDisposition>,
    pub completed_at: Option<String>,
}

impl DutyOperation {
    pub fn generation_disposition(
        &self,
        active: Option<&DutyGenerationEnvelope>,
    ) -> DutyGenerationDisposition {
        if self.status == DutyQueueStatus::Unknown
            || self.status == DutyQueueStatus::Failed && self.failure_disposition.is_none()
            || self.failure_disposition == Some(DutyFailureDisposition::Unknown)
        {
            return DutyGenerationDisposition::Unknown;
        }
        if self.status == DutyQueueStatus::Quarantined
            || self.status == DutyQueueStatus::Failed
                && self.failure_disposition == Some(DutyFailureDisposition::Quarantined)
            || self.failure_disposition == Some(DutyFailureDisposition::Quarantined)
        {
            return DutyGenerationDisposition::Quarantined;
        }
        let Some(generation) = self.generation.as_ref() else {
            return DutyGenerationDisposition::Unknown;
        };
        let Some(active) = active else {
            return DutyGenerationDisposition::Unknown;
        };
        if generation.school_year_id != active.school_year_id
            || generation.generation != active.generation
            || generation.installation_id != active.installation_id
        {
            return DutyGenerationDisposition::Stale;
        }
        DutyGenerationDisposition::Current
    }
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
                self.failure_class = None;
                self.failure_disposition = None;
                Ok(())
            }
            DutyQueueStatus::Completed
            | DutyQueueStatus::Cancelled
            | DutyQueueStatus::Unknown
            | DutyQueueStatus::Quarantined => Err(QueueError::Terminal),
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
        self.failure_class = None;
        self.failure_disposition = None;
        Ok(())
    }

    pub fn mark_reconciled_completed(&mut self, completed_at: String) -> Result<(), QueueError> {
        if matches!(self.status, DutyQueueStatus::Completed) {
            return Ok(());
        }
        if self.status == DutyQueueStatus::Cancelled {
            return Err(QueueError::Terminal);
        }
        self.status = DutyQueueStatus::Completed;
        self.completed_at = Some(completed_at);
        self.last_error = None;
        self.failure_class = None;
        self.failure_disposition = None;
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
        self.failure_class = Some(if retryable {
            DutyFailureClass::Network
        } else {
            DutyFailureClass::Validation
        });
        self.failure_disposition = Some(if retryable {
            DutyFailureDisposition::Retryable
        } else {
            DutyFailureDisposition::Terminal
        });
        self.next_attempt_at_ms = if retryable {
            now_ms.saturating_add(retry_delay(self.retry_count))
        } else {
            u64::MAX
        };
        Ok(())
    }

    pub fn quarantine(&mut self, message: String, failure_class: DutyFailureClass) {
        self.status = DutyQueueStatus::Quarantined;
        self.last_error = Some(message);
        self.next_attempt_at_ms = u64::MAX;
        self.failure_class = Some(failure_class);
        self.failure_disposition = Some(DutyFailureDisposition::Quarantined);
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
            generation: Some(DutyGenerationEnvelope {
                school_year_id: 4,
                generation: 1,
                generation_capability: "test-capability".into(),
                installation_id: "test-installation".into(),
            }),
            kind: DutyOperationKind::CreateSession,
            sequence: Some(1),
            created_at: "2026-12-25T00:00:00Z".into(),
            payload: serde_json::json!({ "date": "2026-12-25" }),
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

    fn scoring_input(value: serde_json::Value) -> DutyViolationScoringInput {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn effective_violation_scoring_matches_web_contract() {
        let input = scoring_input(serde_json::json!({
            "quantity": "5",
            "exempted_quantity": 2,
            "score_delta": "-3"
        }));
        assert_eq!(effective_violation_quantity(&input), 3.0);
        assert_eq!(effective_violation_score(&input), -9.0);

        let server_calculated = scoring_input(serde_json::json!({
            "quantity": 5,
            "exempted_quantity": 2,
            "effective_quantity": 1,
            "score_delta": -3
        }));
        assert_eq!(effective_violation_score(&server_calculated), -3.0);
    }

    #[test]
    fn effective_violation_scoring_preserves_zero_clamping_and_defaults() {
        let negative = scoring_input(serde_json::json!({
            "quantity": 1,
            "exempted_quantity": 3,
            "score_delta": 4
        }));
        assert_eq!(effective_violation_quantity(&negative), 0.0);
        assert_eq!(effective_violation_score(&negative), 0.0);

        let empty = scoring_input(serde_json::json!({}));
        assert_eq!(effective_violation_quantity(&empty), 0.0);
        assert_eq!(effective_violation_score(&empty), 0.0);
    }

    #[test]
    fn total_score_adds_bonus_to_effective_violation_scores() {
        let violations = vec![
            scoring_input(serde_json::json!({ "quantity": 2, "score_delta": -3 })),
            scoring_input(serde_json::json!({ "quantity": 1, "score_delta": -5 })),
        ];
        assert_eq!(duty_total_score(&violations, 4.0), -7.0);
    }

    #[test]
    fn exempted_quantity_is_clamped_and_numeric_strings_are_accepted() {
        let input = scoring_input(serde_json::json!({
            "quantity": "4",
            "exempted_quantity": "2",
            "score_delta": "-2"
        }));
        assert_eq!(exempted_violation_quantity(&input), 2.0);
        assert_eq!(effective_violation_score(&input), -4.0);

        let negative_exemption = scoring_input(serde_json::json!({
            "quantity": 4,
            "exempted_quantity": -3
        }));
        assert_eq!(exempted_violation_quantity(&negative_exemption), 0.0);
        assert_eq!(effective_violation_quantity(&negative_exemption), 7.0);
    }

    #[test]
    fn explicit_null_effective_quantity_matches_javascript_number_conversion() {
        let input = scoring_input(serde_json::json!({
            "quantity": 4,
            "exempted_quantity": 2,
            "effective_quantity": null,
            "score_delta": -3
        }));
        assert_eq!(effective_violation_quantity(&input), 0.0);
        assert_eq!(effective_violation_score(&input), 0.0);
    }

    #[test]
    fn numeric_strings_match_javascript_number_radix_and_invalid_forms() {
        for (score_delta, expected) in [
            ("0x10", 16.0),
            ("0B101", 5.0),
            ("0o17", 15.0),
            ("0xFFFFFFFFFFFFFFFF", 18_446_744_073_709_551_616.0),
            ("1.25e2", 125.0),
            ("1e309", f64::INFINITY),
        ] {
            let input = scoring_input(serde_json::json!({
                "quantity": 1,
                "score_delta": score_delta
            }));
            assert_eq!(effective_violation_score(&input), expected);
        }

        for score_delta in ["inf", "0x", "0b2", "1e+"] {
            let input = scoring_input(serde_json::json!({
                "quantity": 1,
                "score_delta": score_delta
            }));
            assert!(effective_violation_score(&input).is_nan());
        }

        let invalid_signed_radix = scoring_input(serde_json::json!({
            "quantity": 1,
            "score_delta": "-0x10"
        }));
        assert!(effective_violation_score(&invalid_signed_radix).is_nan());

        let infinity = scoring_input(serde_json::json!({
            "quantity": 1,
            "score_delta": "Infinity"
        }));
        assert_eq!(effective_violation_score(&infinity), f64::INFINITY);
    }

    #[test]
    fn retry_schedule_is_exponential_and_capped() {
        assert_eq!(retry_delay(0), 1_000);
        assert_eq!(retry_delay(1), 1_000);
        assert_eq!(retry_delay(2), 2_000);
        assert_eq!(retry_delay(20), 60_000);
    }

    #[test]
    fn legacy_duty_operation_deserializes_without_generation_or_failure_metadata() {
        let mut value = serde_json::to_value(operation()).unwrap();
        let object = value.as_object_mut().unwrap();
        object.remove("generation");
        object.remove("failure_class");
        object.remove("failure_disposition");
        object.remove("server_receipt");

        let legacy: DutyOperation = serde_json::from_value(value).unwrap();

        assert!(legacy.generation.is_none());
        assert!(legacy.failure_class.is_none());
        assert!(legacy.failure_disposition.is_none());
        assert!(legacy.server_receipt.is_none());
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
