use wasm_bindgen::prelude::*;

#[wasm_bindgen]
pub fn score_violation_json(input_json: &str) -> Result<f64, JsError> {
    parse_input(input_json)
        .map(|input| edp_core::effective_violation_score(&input))
        .map_err(|error| JsError::new(&error))
}

#[wasm_bindgen]
pub fn effective_violation_quantity_json(input_json: &str) -> Result<f64, JsError> {
    parse_input(input_json)
        .map(|input| edp_core::effective_violation_quantity(&input))
        .map_err(|error| JsError::new(&error))
}

#[wasm_bindgen]
pub fn exempted_violation_quantity_json(input_json: &str) -> Result<f64, JsError> {
    parse_input(input_json)
        .map(|input| edp_core::exempted_violation_quantity(&input))
        .map_err(|error| JsError::new(&error))
}

#[wasm_bindgen]
pub fn duty_total_score_json(input_json: &str, bonus_points: f64) -> Result<f64, JsError> {
    let violations = serde_json::from_str::<Vec<edp_core::DutyViolationScoringInput>>(input_json)
        .map_err(|error| JsError::new(&error.to_string()))?;
    Ok(edp_core::duty_total_score(&violations, bonus_points))
}

fn parse_input(input_json: &str) -> Result<edp_core::DutyViolationScoringInput, String> {
    serde_json::from_str(input_json).map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_boundary_uses_the_shared_scoring_rules() {
        let input = r#"{"quantity":5,"exempted_quantity":2,"score_delta":-3}"#;
        assert_eq!(
            parse_input(input)
                .map(|i| edp_core::effective_violation_quantity(&i))
                .unwrap(),
            3.0
        );
        assert_eq!(
            parse_input(input)
                .map(|i| edp_core::effective_violation_score(&i))
                .unwrap(),
            -9.0
        );
        assert_eq!(
            duty_total_score_json(&format!("[{input}]"), 4.0).unwrap(),
            -5.0
        );
    }

    #[test]
    fn wasm_boundary_reports_invalid_json() {
        assert!(parse_input("not-json").is_err());
    }
}
