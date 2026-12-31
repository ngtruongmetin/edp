use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use edp_application::{
    DutyAttachmentError, DutyAttachmentStore, DutyGatewayReceipt, DutyOperationGateway,
    GatewayError, PortFuture,
};
use edp_core::{DutyOperation, DutyOperationKind, ScheduleWeek};
use reqwest::{Client, StatusCode, header};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum ApiError {
    #[error("invalid API base URL: {0}")]
    InvalidBaseUrl(String),
    #[error("network request failed: {0}")]
    Request(#[from] reqwest::Error),
    #[error("server returned {status}: {message}")]
    Server {
        status: StatusCode,
        code: Option<String>,
        message: String,
    },
    #[error("session store failed: {0}")]
    SessionStore(String),
    #[error("API runtime failed: {0}")]
    Runtime(String),
}

pub trait SessionStore: Send + Sync {
    fn load_cookie(&self) -> Result<Option<String>, String>;
    fn save_cookie(&self, cookie: &str) -> Result<(), String>;
    fn clear(&self) -> Result<(), String>;
}

#[derive(Default)]
pub struct MemorySessionStore {
    cookie: Mutex<Option<String>>,
}

impl SessionStore for MemorySessionStore {
    fn load_cookie(&self) -> Result<Option<String>, String> {
        self.cookie
            .lock()
            .map(|cookie| cookie.clone())
            .map_err(|error| error.to_string())
    }

    fn save_cookie(&self, cookie: &str) -> Result<(), String> {
        *self.cookie.lock().map_err(|error| error.to_string())? = Some(cookie.to_owned());
        Ok(())
    }

    fn clear(&self) -> Result<(), String> {
        *self.cookie.lock().map_err(|error| error.to_string())? = None;
        Ok(())
    }
}

#[derive(Clone)]
pub struct ApiClient {
    base_url: String,
    client: Client,
    runtime: Arc<tokio::runtime::Runtime>,
    sessions: Arc<dyn SessionStore>,
    attachments: Option<Arc<dyn DutyAttachmentStore>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ClassLoginRequest<'a> {
    pub role: &'a str,
    pub class_name: &'a str,
    pub password: &'a str,
}

#[derive(Clone, Debug, Serialize)]
pub struct AdminLoginRequest<'a> {
    pub username: &'a str,
    pub password: &'a str,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct LoginResponse {
    pub success: bool,
    pub role: String,
    #[serde(default)]
    pub password_changed: bool,
    #[serde(default)]
    pub needs_password_change: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct User {
    pub role: String,
    pub class_id: Option<i64>,
    pub class_name: Option<String>,
    pub username: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct ClassOption {
    pub id: i64,
    pub name: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct AccountProfile {
    pub role: String,
    pub password_changed: bool,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct DutyBootstrap {
    pub owner_class: String,
    pub school_year_id: u64,
    pub generation: u64,
    pub generation_capability: String,
    pub installation_id: String,
    #[serde(default)]
    pub committees: Vec<DutyCommittee>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct DutyCommittee {
    pub class_name: String,
    #[serde(default)]
    pub pin_hash: String,
}

#[derive(Serialize)]
struct OperationStatusRequest<'a> {
    operation_ids: Vec<String>,
    known_session_client_ids: &'a [String],
}

#[derive(Deserialize)]
struct OperationStatusResponse {
    completed: Vec<CompletedOperation>,
}

#[derive(Deserialize)]
struct CompletedOperation {
    operation_id: uuid::Uuid,
    operation_type: String,
    #[serde(default)]
    response: serde_json::Value,
}

#[derive(Deserialize)]
struct WeeksResponse {
    weeks: Vec<ScheduleWeek>,
}

impl ApiClient {
    pub fn new(base_url: &str, sessions: Arc<dyn SessionStore>) -> Result<Self, ApiError> {
        let base_url = base_url.trim_end_matches('/');
        if !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
            return Err(ApiError::InvalidBaseUrl(base_url.to_owned()));
        }
        let client = Client::builder()
            .timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(0)
            .build()?;
        let runtime = Arc::new(
            tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(|error| ApiError::Runtime(error.to_string()))?,
        );
        Ok(Self {
            base_url: base_url.to_owned(),
            client,
            runtime,
            sessions,
            attachments: None,
        })
    }

    pub fn with_duty_attachment_store(mut self, attachments: Arc<dyn DutyAttachmentStore>) -> Self {
        self.attachments = Some(attachments);
        self
    }

    pub async fn login_class(
        &self,
        role: &str,
        class_name: &str,
        password: &str,
    ) -> Result<LoginResponse, ApiError> {
        self.post(
            "/auth/login",
            &ClassLoginRequest {
                role,
                class_name,
                password,
            },
        )
        .await
    }

    pub async fn login_admin(
        &self,
        username: &str,
        password: &str,
    ) -> Result<LoginResponse, ApiError> {
        self.post(
            "/auth/admin/login",
            &AdminLoginRequest { username, password },
        )
        .await
    }

    pub async fn current_user(&self) -> Result<User, ApiError> {
        self.get("/auth/me").await
    }

    pub async fn classes(&self) -> Result<Vec<ClassOption>, ApiError> {
        self.get("/classes").await
    }

    pub async fn account_profile(&self) -> Result<AccountProfile, ApiError> {
        self.get("/account/profile").await
    }

    pub async fn change_password(
        &self,
        old_password: &str,
        new_password: &str,
        confirm_password: &str,
    ) -> Result<serde_json::Value, ApiError> {
        self.post(
            "/account/change-password",
            &serde_json::json!({
                "old_password": old_password,
                "new_password": new_password,
                "confirm_password": confirm_password,
            }),
        )
        .await
    }

    pub async fn change_pin(
        &self,
        old_pin: &str,
        new_pin: &str,
        confirm_pin: &str,
    ) -> Result<serde_json::Value, ApiError> {
        self.post(
            "/account/change-pin",
            &serde_json::json!({
                "old_pin": old_pin,
                "new_pin": new_pin,
                "confirm_pin": confirm_pin,
            }),
        )
        .await
    }

    pub async fn logout(&self) -> Result<(), ApiError> {
        let result: Result<serde_json::Value, ApiError> =
            self.post("/auth/logout", &serde_json::json!({})).await;
        self.sessions.clear().map_err(ApiError::SessionStore)?;
        result.map(|_| ())
    }

    pub async fn schedule(&self) -> Result<Vec<ScheduleWeek>, ApiError> {
        let response: WeeksResponse = self.get("/schedule/all").await?;
        Ok(response.weeks)
    }

    pub async fn duty_bootstrap(&self, installation_id: &str) -> Result<DutyBootstrap, ApiError> {
        let response = self
            .client
            .get(format!("{}/duty/offline/bootstrap", self.base_url))
            .header("x-installation-id", installation_id);
        self.send(response).await
    }

    pub async fn duty_week(&self, week_id: i64) -> Result<serde_json::Value, ApiError> {
        self.get(&format!("/duty/co_do/week/{week_id}")).await
    }

    pub async fn duty_session(&self, session_id: i64) -> Result<serde_json::Value, ApiError> {
        self.get(&format!("/duty/my/session/{session_id}")).await
    }

    pub async fn duty_evidence(&self, session_id: i64) -> Result<serde_json::Value, ApiError> {
        self.get(&format!("/duty/session/{session_id}/evidences"))
            .await
    }

    pub async fn duty_rules(&self) -> Result<Vec<serde_json::Value>, ApiError> {
        self.get("/rules").await
    }

    async fn submit_duty(
        &self,
        operation: &DutyOperation,
    ) -> Result<DutyGatewayReceipt, GatewayError> {
        let generation = operation.generation.as_ref().ok_or_else(|| {
            GatewayError::generation_closed("Duty operation has no verified generation.")
        })?;
        let (path, mut body) = duty_request(operation).map_err(GatewayError::permanent)?;
        let request = match operation.kind {
            DutyOperationKind::UploadEvidence | DutyOperationKind::Sign => {
                let form = self.duty_multipart(operation, &mut body).await?;
                self.client
                    .post(format!("{}{path}", self.base_url))
                    .multipart(form)
            }
            _ => {
                let object = body.as_object_mut().ok_or_else(|| {
                    GatewayError::permanent("Duty operation payload must be a JSON object.")
                })?;
                object.insert("operation_id".into(), operation.id.to_string().into());
                object.insert("client_id".into(), operation.client_id.to_string().into());
                self.client
                    .post(format!("{}{path}", self.base_url))
                    .json(&body)
            }
        };
        let mut request = request;
        if let Some(cookie) = self
            .sessions
            .load_cookie()
            .map_err(GatewayError::retryable)?
        {
            request = request.header(header::COOKIE, cookie);
        }
        request = request
            .header("x-school-year-id", generation.school_year_id.to_string())
            .header(
                "x-school-year-generation",
                generation.generation.to_string(),
            )
            .header("x-generation-capability", &generation.generation_capability)
            .header("x-installation-id", &generation.installation_id);
        let response = self
            .runtime
            .spawn(async move { request.send().await })
            .await
            .map_err(|error| GatewayError::retryable(error.to_string()))?
            .map_err(|error| GatewayError::retryable(error.to_string()))?;
        self.capture_cookie(&response)
            .map_err(|error| GatewayError::retryable(error.to_string()))?;
        if response.status().is_success() {
            let receipt = response
                .json::<serde_json::Value>()
                .await
                .unwrap_or_default();
            return Ok(DutyGatewayReceipt {
                operation_id: operation.id,
                response: receipt,
            });
        }
        let status = response.status();
        let value = response
            .json::<serde_json::Value>()
            .await
            .unwrap_or_default();
        let code = value
            .get("code")
            .and_then(|value| value.as_str())
            .unwrap_or_default();
        let message = value
            .get("error")
            .and_then(|value| value.as_str())
            .unwrap_or("Duty synchronization failed.")
            .to_owned();
        if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
            let _ = self.sessions.clear();
        }
        Err(gateway_error_for(status, code, message))
    }

    async fn duty_multipart(
        &self,
        operation: &DutyOperation,
        payload: &mut serde_json::Value,
    ) -> Result<reqwest::multipart::Form, GatewayError> {
        let mut form =
            reqwest::multipart::Form::new().text("operation_id", operation.id.to_string());
        let mut attachment_ids = operation.attachment_ids.iter();
        match operation.kind {
            DutyOperationKind::UploadEvidence => {
                let id = attachment_ids.next().ok_or_else(|| {
                    GatewayError::attachment_missing("Thiếu attachment cho ảnh minh chứng.")
                })?;
                if attachment_ids.next().is_some() {
                    return Err(GatewayError::attachment_corrupt(
                        "Operation upload phải tham chiếu đúng một attachment.",
                    ));
                }
                let attachment = self.load_duty_attachment(*id).await?;
                form = form.part(
                    "file",
                    multipart_part(attachment.file_name, attachment.mime_type, attachment.bytes)?,
                );
            }
            DutyOperationKind::Sign => {
                if let Some(id) = attachment_ids.next() {
                    if attachment_ids.next().is_some() {
                        return Err(GatewayError::attachment_corrupt(
                            "Operation ký chỉ được có tối đa một ảnh chữ ký.",
                        ));
                    }
                    let attachment = self.load_duty_attachment(*id).await?;
                    form = form.part(
                        "photo",
                        multipart_part(
                            attachment.file_name,
                            attachment.mime_type,
                            attachment.bytes,
                        )?,
                    );
                }
                let object = payload.as_object_mut().ok_or_else(|| {
                    GatewayError::permanent("Signature payload must be a JSON object.")
                })?;
                let svg = object
                    .get("signature_svg")
                    .and_then(serde_json::Value::as_str)
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                let has_photo = !operation.attachment_ids.is_empty();
                if svg.is_none() && !has_photo {
                    return Err(GatewayError::permanent(
                        "Cần chữ ký SVG hoặc ảnh chữ ký trước khi gửi.",
                    ));
                }
                if let Some(svg) = svg {
                    form = form
                        .text("signature_svg", svg.to_owned())
                        .text(
                            "signature_width",
                            positive_dimension(object.get("signature_width"), 600).to_string(),
                        )
                        .text(
                            "signature_height",
                            positive_dimension(object.get("signature_height"), 240).to_string(),
                        );
                }
            }
            _ => return Err(GatewayError::permanent("Operation is not multipart.")),
        }
        Ok(form)
    }

    async fn load_duty_attachment(
        &self,
        id: uuid::Uuid,
    ) -> Result<edp_application::DutyAttachment, GatewayError> {
        let store = self.attachments.as_ref().ok_or_else(|| {
            GatewayError::attachment_missing("Kho attachment chưa được cấu hình.")
        })?;
        store
            .load_attachment(id)
            .await
            .map_err(|error| match error {
                DutyAttachmentError::Missing => {
                    GatewayError::attachment_missing(format!("Không tìm thấy attachment {id}."))
                }
                DutyAttachmentError::Corrupt(_) => GatewayError::attachment_corrupt(
                    "Tệp đính kèm bị hỏng hoặc metadata không khớp; operation đã được cách ly.",
                ),
                DutyAttachmentError::Storage(message) => {
                    GatewayError::retryable(format!("Không đọc được tệp đính kèm: {message}"))
                }
            })
    }

    async fn reconcile_duty_operations(
        &self,
        operations: &[DutyOperation],
    ) -> Result<Vec<DutyGatewayReceipt>, GatewayError> {
        let candidates = operations
            .iter()
            .filter(|operation| {
                operation.kind != DutyOperationKind::CreateSession
                    && !matches!(
                        operation.status,
                        edp_core::DutyQueueStatus::Completed | edp_core::DutyQueueStatus::Cancelled
                    )
            })
            .collect::<Vec<_>>();
        let mut completed = Vec::new();
        for chunk in candidates.chunks(100) {
            let operation_ids = chunk
                .iter()
                .map(|operation| operation.id.to_string())
                .collect();
            let known_session_client_ids = chunk
                .iter()
                .map(|operation| operation.client_id.to_string())
                .collect::<Vec<_>>();
            let request = OperationStatusRequest {
                operation_ids,
                known_session_client_ids: &known_session_client_ids,
            };
            let result: Result<OperationStatusResponse, ApiError> =
                self.post("/duty/offline/operations/status", &request).await;
            let response = result.map_err(gateway_error_for_api)?;
            for item in response.completed {
                let Some(operation) = chunk
                    .iter()
                    .find(|operation| operation.id == item.operation_id)
                else {
                    continue;
                };
                if item.operation_type != duty_operation_type(operation.kind) {
                    continue;
                }
                completed.push(DutyGatewayReceipt {
                    operation_id: item.operation_id,
                    response: item.response,
                });
            }
        }
        Ok(completed)
    }

    async fn send<T: DeserializeOwned>(
        &self,
        request: reqwest::RequestBuilder,
    ) -> Result<T, ApiError> {
        let mut request = request;
        if let Some(cookie) = self
            .sessions
            .load_cookie()
            .map_err(ApiError::SessionStore)?
        {
            request = request.header(header::COOKIE, cookie);
        }
        let response = self
            .runtime
            .spawn(async move { request.send().await })
            .await
            .map_err(|error| ApiError::Runtime(error.to_string()))??;
        self.capture_cookie(&response)?;
        self.decode(response).await
    }

    async fn get<T: DeserializeOwned>(&self, path: &str) -> Result<T, ApiError> {
        self.get_inner(path).await
    }

    async fn get_inner<T: DeserializeOwned>(&self, path: &str) -> Result<T, ApiError> {
        self.send(self.client.get(format!("{}{path}", self.base_url)))
            .await
    }

    async fn post<T: DeserializeOwned, B: Serialize>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, ApiError> {
        let body =
            serde_json::to_value(body).map_err(|error| ApiError::Runtime(error.to_string()))?;
        self.post_inner(path, &body).await
    }

    async fn post_inner<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<T, ApiError> {
        let request = self
            .client
            .post(format!("{}{path}", self.base_url))
            .json(body);
        self.send(request).await
    }

    fn capture_cookie(&self, response: &reqwest::Response) -> Result<(), ApiError> {
        let Some(value) = response.headers().get(header::SET_COOKIE) else {
            return Ok(());
        };
        let raw = value
            .to_str()
            .map_err(|error| ApiError::SessionStore(error.to_string()))?;
        let cookie_pair = raw.split(';').next().unwrap_or_default();
        if cookie_pair.is_empty() {
            return self.sessions.clear().map_err(ApiError::SessionStore);
        }
        self.sessions
            .save_cookie(cookie_pair)
            .map_err(ApiError::SessionStore)
    }

    async fn decode<T: DeserializeOwned>(
        &self,
        response: reqwest::Response,
    ) -> Result<T, ApiError> {
        let status = response.status();
        if !status.is_success() {
            let value = response
                .json::<serde_json::Value>()
                .await
                .unwrap_or_default();
            let code = value
                .get("code")
                .and_then(|value| value.as_str())
                .map(str::to_owned);
            let message = value
                .get("error")
                .or_else(|| value.get("message"))
                .and_then(|value| value.as_str())
                .map(str::to_owned)
                .unwrap_or_else(|| status.to_string());
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                self.sessions.clear().map_err(ApiError::SessionStore)?;
            }
            return Err(ApiError::Server {
                status,
                code,
                message,
            });
        }
        Ok(response.json().await?)
    }
}

impl DutyOperationGateway for ApiClient {
    fn submit<'a>(
        &'a self,
        operation: &'a DutyOperation,
    ) -> PortFuture<'a, Result<DutyGatewayReceipt, GatewayError>> {
        Box::pin(self.submit_duty(operation))
    }

    fn reconcile_completed<'a>(
        &'a self,
        operations: &'a [DutyOperation],
    ) -> PortFuture<'a, Result<Vec<DutyGatewayReceipt>, GatewayError>> {
        Box::pin(self.reconcile_duty_operations(operations))
    }
}

fn duty_operation_type(kind: DutyOperationKind) -> &'static str {
    match kind {
        DutyOperationKind::CreateSession => "create_session",
        DutyOperationKind::AddViolation => "add_violation",
        DutyOperationKind::UpdateViolation => "update_violation",
        DutyOperationKind::DeleteViolation => "delete_violation",
        DutyOperationKind::UploadEvidence => "upload_evidence",
        DutyOperationKind::DeleteEvidence => "delete_evidence",
        DutyOperationKind::Sign => "sign",
    }
}

fn gateway_error_for(status: StatusCode, code: &str, message: String) -> GatewayError {
    match code {
        "GENERATION_CLOSED" => GatewayError::generation_closed(message),
        "GENERATION_REQUIRED" => GatewayError::generation_required(message),
        "GENERATION_CAPABILITY_INVALID" => GatewayError::generation_capability_invalid(message),
        "IDEMPOTENCY_CONFLICT" => GatewayError {
            message,
            retryable: false,
            failure_class: edp_core::DutyFailureClass::IdempotencyConflict,
        },
        "MAINTENANCE_MODE" => GatewayError::maintenance(message),
        _ if !status.is_client_error()
            || status == StatusCode::TOO_MANY_REQUESTS
            || status == StatusCode::REQUEST_TIMEOUT =>
        {
            GatewayError::retryable(message)
        }
        _ => GatewayError::permanent(message),
    }
}

fn gateway_error_for_api(error: ApiError) -> GatewayError {
    match error {
        ApiError::Server {
            status,
            code,
            message,
        } => gateway_error_for(status, code.as_deref().unwrap_or_default(), message),
        ApiError::Request(error) => GatewayError::retryable(error.to_string()),
        ApiError::SessionStore(message) | ApiError::Runtime(message) => {
            GatewayError::retryable(message)
        }
        ApiError::InvalidBaseUrl(message) => GatewayError::permanent(message),
    }
}

fn duty_request(operation: &DutyOperation) -> Result<(String, serde_json::Value), String> {
    let client = operation.client_id;
    let endpoint = match operation.kind {
        DutyOperationKind::CreateSession => "/duty/offline/sessions".into(),
        DutyOperationKind::AddViolation => format!("/duty/offline/sessions/{client}/violations"),
        DutyOperationKind::UpdateViolation => {
            format!("/duty/offline/sessions/{client}/violations/update")
        }
        DutyOperationKind::DeleteViolation => {
            format!("/duty/offline/sessions/{client}/violations/delete")
        }
        DutyOperationKind::DeleteEvidence => {
            format!("/duty/offline/sessions/{client}/evidences/delete")
        }
        DutyOperationKind::UploadEvidence => {
            format!("/duty/offline/sessions/{client}/evidences")
        }
        DutyOperationKind::Sign => format!("/duty/offline/sessions/{client}/sign"),
    };
    Ok((endpoint, operation.payload.clone()))
}

fn multipart_part(
    file_name: String,
    mime_type: String,
    bytes: Vec<u8>,
) -> Result<reqwest::multipart::Part, GatewayError> {
    reqwest::multipart::Part::bytes(bytes)
        .file_name(file_name)
        .mime_str(&mime_type)
        .map_err(|error| GatewayError::attachment_corrupt(error.to_string()))
}

fn positive_dimension(value: Option<&serde_json::Value>, default: u64) -> u64 {
    value
        .and_then(|value| {
            value
                .as_u64()
                .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
        })
        .filter(|value| *value > 0)
        .unwrap_or(default)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn operation(kind: DutyOperationKind) -> DutyOperation {
        DutyOperation {
            id: uuid::Uuid::new_v4(),
            client_id: uuid::Uuid::new_v4(),
            owner_class: "12A1".into(),
            generation: None,
            kind,
            sequence: Some(1),
            created_at: "2026-12-29T00:00:00Z".into(),
            payload: serde_json::json!({"signature_svg":"<svg/>"}),
            attachment_ids: Vec::new(),
            status: edp_core::DutyQueueStatus::Pending,
            retry_count: 0,
            next_attempt_at_ms: 0,
            last_error: None,
            server_receipt: None,
            failure_class: None,
            failure_disposition: None,
            completed_at: None,
        }
    }

    #[test]
    fn memory_session_store_round_trips_and_clears_cookie() {
        let store = MemorySessionStore::default();
        assert_eq!(store.load_cookie().unwrap(), None);
        store.save_cookie("connect.sid=session-value").unwrap();
        assert_eq!(
            store.load_cookie().unwrap().as_deref(),
            Some("connect.sid=session-value")
        );
        store.clear().unwrap();
        assert_eq!(store.load_cookie().unwrap(), None);
    }

    #[test]
    fn class_login_payload_matches_existing_backend_contract() {
        let payload = ClassLoginRequest {
            role: "co_do",
            class_name: "12A1",
            password: "secret",
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            serde_json::json!({ "role": "co_do", "class_name": "12A1", "password": "secret" })
        );
    }

    #[test]
    fn attachment_and_sign_routes_match_node_offline_contract() {
        let upload = operation(DutyOperationKind::UploadEvidence);
        let (upload_path, _) = duty_request(&upload).unwrap();
        assert_eq!(
            upload_path,
            format!("/duty/offline/sessions/{}/evidences", upload.client_id)
        );

        let sign = operation(DutyOperationKind::Sign);
        let (sign_path, _) = duty_request(&sign).unwrap();
        assert_eq!(
            sign_path,
            format!("/duty/offline/sessions/{}/sign", sign.client_id)
        );
        assert_eq!(duty_operation_type(DutyOperationKind::Sign), "sign");
        assert_eq!(
            duty_operation_type(DutyOperationKind::UploadEvidence),
            "upload_evidence"
        );
    }

    #[test]
    fn fence_codes_map_to_terminal_or_paused_gateway_classes() {
        let cases = [
            (
                "GENERATION_CLOSED",
                edp_core::DutyFailureClass::GenerationClosed,
            ),
            (
                "GENERATION_REQUIRED",
                edp_core::DutyFailureClass::GenerationRequired,
            ),
            (
                "GENERATION_CAPABILITY_INVALID",
                edp_core::DutyFailureClass::GenerationCapabilityInvalid,
            ),
            (
                "IDEMPOTENCY_CONFLICT",
                edp_core::DutyFailureClass::IdempotencyConflict,
            ),
            (
                "MAINTENANCE_MODE",
                edp_core::DutyFailureClass::MaintenanceMode,
            ),
        ];
        for (code, expected) in cases {
            assert_eq!(
                gateway_error_for(StatusCode::CONFLICT, code, "reason".into()).failure_class,
                expected
            );
        }
    }

    #[test]
    fn operation_status_receipt_response_is_preserved() {
        let operation_id = uuid::Uuid::new_v4();
        let response: OperationStatusResponse = serde_json::from_value(serde_json::json!({
            "completed": [{
                "operation_id": operation_id,
                "operation_type": "upload_evidence",
                "response": {"success": true, "id": 42, "url": "/api/duty/evidence/42/file"}
            }]
        }))
        .unwrap();

        assert_eq!(response.completed[0].operation_id, operation_id);
        assert_eq!(response.completed[0].response["id"], 42);
    }

    #[test]
    fn public_class_and_account_profile_payloads_deserialize() {
        let classes: Vec<ClassOption> = serde_json::from_value(serde_json::json!([
            { "id": 12, "name": "10A1" },
            { "id": 13, "name": "10A2" }
        ]))
        .unwrap();
        assert_eq!(classes[0].name, "10A1");
        assert_eq!(classes[1].id, 13);

        let profile: AccountProfile = serde_json::from_value(serde_json::json!({
            "id": 88,
            "class_id": 12,
            "role": "co_do",
            "password_changed": false,
            "created_at": "2026-12-25T00:00:00Z"
        }))
        .unwrap();
        assert_eq!(profile.role, "co_do");
        assert!(!profile.password_changed);
    }

    #[test]
    fn duty_bootstrap_preserves_committee_pin_hashes() {
        let bootstrap: DutyBootstrap = serde_json::from_value(serde_json::json!({
            "owner_class": "12A1",
            "school_year_id": 4,
            "generation": 8,
            "generation_capability": "capability",
            "installation_id": "installation",
            "committees": [{
                "account_id": 19,
                "class_id": 11,
                "class_name": "11A2",
                "pin_hash": "$2b$12$hash",
                "pin_version": 1
            }]
        }))
        .unwrap();

        assert_eq!(bootstrap.committees.len(), 1);
        assert_eq!(bootstrap.committees[0].class_name, "11A2");
        assert_eq!(bootstrap.committees[0].pin_hash, "$2b$12$hash");
    }

    #[test]
    fn duty_operation_adapter_preserves_operation_payload_and_route() {
        let operation = DutyOperation {
            id: uuid::Uuid::new_v4(),
            client_id: uuid::Uuid::new_v4(),
            owner_class: "12A1".into(),
            generation: None,
            kind: DutyOperationKind::AddViolation,
            sequence: Some(1),
            created_at: "2026-12-29T00:00:00Z".into(),
            payload: serde_json::json!({ "rule_id": 7, "quantity": 2, "note": "late" }),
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

        let (path, payload) = duty_request(&operation).unwrap();

        assert_eq!(
            path,
            format!("/duty/offline/sessions/{}/violations", operation.client_id)
        );
        assert_eq!(payload["rule_id"], 7);
        assert_eq!(payload["quantity"], 2);
    }
}
