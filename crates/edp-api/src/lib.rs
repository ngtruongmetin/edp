use std::sync::{Arc, Mutex};

use edp_core::ScheduleWeek;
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
    Server { status: StatusCode, message: String },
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
    sessions: Arc<dyn SessionStore>,
    runtime: Arc<tokio::runtime::Runtime>,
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
        let client = Client::builder().build()?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .map_err(|error| ApiError::Runtime(error.to_string()))?;
        Ok(Self {
            base_url: base_url.to_owned(),
            client,
            sessions,
            runtime: Arc::new(runtime),
        })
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

    async fn get<T: DeserializeOwned + Send + 'static>(&self, path: &str) -> Result<T, ApiError> {
        let api = self.clone();
        let path = path.to_owned();
        self.runtime
            .spawn(async move { api.get_inner(&path).await })
            .await
            .map_err(|error| ApiError::Runtime(error.to_string()))?
    }

    async fn get_inner<T: DeserializeOwned + Send + 'static>(
        &self,
        path: &str,
    ) -> Result<T, ApiError> {
        let mut request = self.client.get(format!("{}{path}", self.base_url));
        if let Some(cookie) = self
            .sessions
            .load_cookie()
            .map_err(ApiError::SessionStore)?
        {
            request = request.header(header::COOKIE, cookie);
        }
        let response = request.send().await?;
        self.capture_cookie(&response)?;
        self.decode(response).await
    }

    async fn post<T: DeserializeOwned + Send + 'static, B: Serialize>(
        &self,
        path: &str,
        body: &B,
    ) -> Result<T, ApiError> {
        let api = self.clone();
        let path = path.to_owned();
        let body =
            serde_json::to_value(body).map_err(|error| ApiError::Runtime(error.to_string()))?;
        self.runtime
            .spawn(async move { api.post_inner(&path, &body).await })
            .await
            .map_err(|error| ApiError::Runtime(error.to_string()))?
    }

    async fn post_inner<T: DeserializeOwned + Send + 'static>(
        &self,
        path: &str,
        body: &serde_json::Value,
    ) -> Result<T, ApiError> {
        let mut request = self
            .client
            .post(format!("{}{path}", self.base_url))
            .json(body);
        if let Some(cookie) = self
            .sessions
            .load_cookie()
            .map_err(ApiError::SessionStore)?
        {
            request = request.header(header::COOKIE, cookie);
        }
        let response = request.send().await?;
        self.capture_cookie(&response)?;
        self.decode(response).await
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
            let message = response
                .json::<serde_json::Value>()
                .await
                .ok()
                .and_then(|body| {
                    body.get("error")
                        .or_else(|| body.get("message"))
                        .and_then(|value| value.as_str())
                        .map(str::to_owned)
                })
                .unwrap_or_else(|| status.to_string());
            if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN {
                self.sessions.clear().map_err(ApiError::SessionStore)?;
            }
            return Err(ApiError::Server { status, message });
        }
        Ok(response.json().await?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
