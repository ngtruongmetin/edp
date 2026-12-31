use std::{
    collections::HashMap,
    fs::{self, OpenOptions},
    io::Write,
    path::PathBuf,
    sync::Arc,
};

#[cfg(not(windows))]
use edp_api::MemorySessionStore;
use edp_api::{ApiClient, ApiError, ClassOption, SessionStore, User};
use edp_application::{
    DutyOperationStore, DutySyncCoordinator, FileDutyOperationStore, SystemDutySyncClock,
};
use edp_core::{
    Assignment, DutyFailureDisposition, DutyGenerationDisposition, DutyGenerationEnvelope,
    DutyOperation, DutyQueueStatus, ScheduleWeek,
};
use gpui::{
    AnyElement, App, Bounds, Context, Focusable, FontWeight, InteractiveElement, KeyDownEvent,
    MouseButton, Render, StatefulInteractiveElement, Subscription, Window, WindowBounds,
    WindowOptions, div, prelude::*, px, rgb, size, svg,
};
use gpui_component::button::{Button, ButtonVariants};
use gpui_component::input::{Input, InputContentType, InputEvent, InputState, MoveDown};
use gpui_component::list::{ListDelegate, ListEvent, ListItem, ListState};
use gpui_component::searchable_list::SearchableVec;
use gpui_component::select::{Select, SelectEvent, SelectState};
use gpui_component::spinner::Spinner;
use gpui_component::{Disableable, IndexPath, Sizable, Size, scroll::ScrollableElement as _};
use gpui_platform::application;

mod codo_dashboard;
mod components;
mod landing;
mod ui;

use components::{
    brand_header, dialog_heading, empty_message, eyebrow, field, grade_column, heading,
    input_surface, modal_input_surface, modal_shell, pin_heading, selector_surface, status_banner,
    surface_card,
};

#[cfg(windows)]
struct DesktopSessionStore;

#[cfg(windows)]
impl SessionStore for DesktopSessionStore {
    fn load_cookie(&self) -> Result<Option<String>, String> {
        match keyring::Entry::new("edp-desktop", "session-cookie")
            .map_err(|error| error.to_string())?
            .get_password()
        {
            Ok(cookie) => Ok(Some(cookie)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn save_cookie(&self, cookie: &str) -> Result<(), String> {
        keyring::Entry::new("edp-desktop", "session-cookie")
            .map_err(|error| error.to_string())?
            .set_password(cookie)
            .map_err(|error| error.to_string())
    }

    fn clear(&self) -> Result<(), String> {
        match keyring::Entry::new("edp-desktop", "session-cookie")
            .map_err(|error| error.to_string())?
            .delete_credential()
        {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LoginRole {
    Admin,
    Gvcn,
    BanCanSu,
    CoDo,
}

impl LoginRole {
    const ALL: [Self; 4] = [Self::Admin, Self::Gvcn, Self::BanCanSu, Self::CoDo];

    fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Gvcn => "gvcn",
            Self::BanCanSu => "ban_can_su",
            Self::CoDo => "co_do",
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Admin => "Quản trị",
            Self::Gvcn => "GVCN",
            Self::BanCanSu => "Ban cán sự",
            Self::CoDo => "Cờ đỏ",
        }
    }

    fn is_admin(self) -> bool {
        self == Self::Admin
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Screen {
    Loading,
    Landing,
    Login,
    ChangePassword,
    ChangePin,
    DutyDashboard,
    DutyDetail,
    Schedule,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ButtonAction {
    Landing,
    Dashboard,
    BackToDashboard,
    Schedule,
    LoginScreen,
    Login,
    RetryConnection,
    ChangePassword,
    ChangePin,
    ReloadSchedule,
    QueueViolation,
    UpdateViolation,
    QueueSign,
    ClearSignature,
    CancelViolationEdit,
    QueueEvidence,
    ReloadDutyDetail,
    CloseRuleSelector,
    OpenEvidenceModal,
    CloseEvidenceModal,
    BrowseEvidence,
    OpenSignModal,
    CloseSignModal,
    ConfirmDeleteEvidence,
    CancelDeleteEvidence,
    ReconcileDuty,
    SyncDutyQueue,
    ConfirmDiscardDuty,
    CancelDiscardDuty,
    Logout,
}

struct DesktopApp {
    api: ApiClient,
    screen: Screen,
    role: LoginRole,
    user: Option<User>,
    classes: Vec<ClassOption>,
    selected_class: Option<i64>,
    class_query: gpui::Entity<InputState>,
    class_list: gpui::Entity<ListState<ClassListDelegate>>,
    class_list_synced: bool,
    _class_list_subscription: Subscription,
    _class_query_subscription: Subscription,
    weeks: Vec<ScheduleWeek>,
    selected_week_id: Option<i64>,
    week_select: gpui::Entity<SelectState<SearchableVec<String>>>,
    week_select_synced: bool,
    _week_select_subscription: Subscription,
    username: gpui::Entity<InputState>,
    password: gpui::Entity<InputState>,
    password_visible: bool,
    old_password: gpui::Entity<InputState>,
    new_password: gpui::Entity<InputState>,
    confirm_password: gpui::Entity<InputState>,
    old_pin: gpui::Entity<InputState>,
    new_pin: gpui::Entity<InputState>,
    confirm_pin: gpui::Entity<InputState>,
    status: String,
    duty_sync_status: String,
    duty_feedback: Option<String>,
    duty_rule_selector_open: bool,
    duty_evidence_modal_open: bool,
    duty_sign_modal_open: bool,
    pending_evidence_delete: Option<i64>,
    installation_id: String,
    duty_store: FileDutyOperationStore,
    duty_operations: Vec<DutyOperation>,
    duty_generation: Option<DutyGenerationEnvelope>,
    duty_week_data: Option<serde_json::Value>,
    duty_detail: Option<serde_json::Value>,
    duty_detail_error: bool,
    duty_evidences: Vec<serde_json::Value>,
    duty_selected_session: Option<i64>,
    duty_selected_violation: Option<i64>,
    duty_rules: Vec<serde_json::Value>,
    duty_client_id: uuid::Uuid,
    duty_rule_id: gpui::Entity<InputState>,
    duty_rule_search: gpui::Entity<InputState>,
    duty_quantity: gpui::Entity<InputState>,
    duty_note: gpui::Entity<InputState>,
    duty_file_path: gpui::Entity<InputState>,
    duty_signature_pin: gpui::Entity<InputState>,
    duty_pin_hashes: HashMap<String, String>,
    signature_strokes: Vec<Vec<(f32, f32)>>,
    signature_drawing: bool,
    pin_state_path: PathBuf,
    pin_attempts: HashMap<String, (u8, u128)>,
    pending_discard: Option<uuid::Uuid>,
    busy: bool,
}

enum BootResult {
    Anonymous(Vec<ClassOption>),
    Authenticated(User, bool),
    Error(String),
}

struct ClassListDelegate {
    input: gpui::Entity<InputState>,
    classes: Vec<ClassOption>,
    visible: Vec<usize>,
    selected: Option<IndexPath>,
}

impl ClassListDelegate {
    fn new(input: gpui::Entity<InputState>) -> Self {
        Self {
            input,
            classes: Vec::new(),
            visible: Vec::new(),
            selected: None,
        }
    }

    fn set_classes(&mut self, classes: Vec<ClassOption>) {
        self.classes = classes;
        self.visible = (0..self.classes.len()).collect();
    }

    fn selected_class(&self, index: IndexPath) -> Option<&ClassOption> {
        self.visible
            .get(index.row)
            .and_then(|position| self.classes.get(*position))
    }
}

impl ListDelegate for ClassListDelegate {
    type Item = ListItem;

    fn perform_search(
        &mut self,
        query: &str,
        _: &mut Window,
        _: &mut Context<ListState<Self>>,
    ) -> gpui::Task<()> {
        let query = query.trim().to_lowercase();
        self.visible = self
            .classes
            .iter()
            .enumerate()
            .filter_map(|(index, class)| {
                class.name.to_lowercase().contains(&query).then_some(index)
            })
            .collect();
        gpui::Task::ready(())
    }

    fn items_count(&self, _: usize, _: &App) -> usize {
        self.visible.len()
    }

    fn render_item(
        &mut self,
        index: IndexPath,
        _: &mut Window,
        _: &mut Context<ListState<Self>>,
    ) -> Option<Self::Item> {
        let class = self.selected_class(index)?;
        Some(
            ListItem::new(index.row)
                .child(class.name.clone())
                .accessibility_label(class.name.clone()),
        )
    }

    fn set_selected_index(
        &mut self,
        index: Option<IndexPath>,
        _: &mut Window,
        _: &mut Context<ListState<Self>>,
    ) {
        self.selected = index;
    }

    fn confirm(&mut self, _: bool, window: &mut Window, cx: &mut Context<ListState<Self>>) {
        let Some(class_name) = self
            .selected
            .and_then(|index| self.selected_class(index))
            .map(|class| class.name.clone())
        else {
            return;
        };
        self.input
            .update(cx, |input, cx| input.set_value(class_name, window, cx));
    }
}

impl DesktopApp {
    fn new(
        api: ApiClient,
        installation_id: String,
        duty_store: FileDutyOperationStore,
        pin_state_path: PathBuf,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let class_query = cx.new(|cx| InputState::new(window, cx).placeholder("Chọn lớp"));
        let class_list =
            cx.new(|cx| ListState::new(ClassListDelegate::new(class_query.clone()), window, cx));
        let week_select = cx
            .new(|cx| SelectState::new(SearchableVec::new(Vec::<String>::new()), None, window, cx));
        let duty_rule_id = cx.new(|cx| InputState::new(window, cx).placeholder("Mã lỗi vi phạm"));
        let duty_rule_search =
            cx.new(|cx| InputState::new(window, cx).placeholder("Tìm theo tên lỗi hoặc nhóm lỗi"));
        let duty_quantity = cx.new(|cx| InputState::new(window, cx).placeholder("Số lượng"));
        let duty_note = cx.new(|cx| InputState::new(window, cx).placeholder("Ghi chú vi phạm"));
        let duty_file_path =
            cx.new(|cx| InputState::new(window, cx).placeholder("Đường dẫn tệp ảnh"));
        let duty_signature_pin = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Nhập PIN")
                .masked(true)
        });
        let class_list_subscription = cx.subscribe_in(
            &class_list,
            window,
            move |this, list, event: &ListEvent, _, cx| {
                if let ListEvent::Confirm(index) = event {
                    this.selected_class = list
                        .read(cx)
                        .delegate()
                        .selected_class(*index)
                        .map(|class| class.id);
                    this.class_list_synced = true;
                    this.status.clear();
                    cx.notify();
                }
            },
        );
        let class_query_subscription = cx.subscribe_in(
            &class_query,
            window,
            move |this, input, event: &InputEvent, window, cx| {
                if let InputEvent::Change = event {
                    let value = input.read(cx).value().to_string();
                    let normalized = value.to_uppercase();
                    if value != normalized {
                        input.update(cx, |input, cx| {
                            input.set_value(normalized.clone(), window, cx)
                        });
                    }
                    this.selected_class = this
                        .classes
                        .iter()
                        .find(|class| class.name == normalized.trim())
                        .map(|class| class.id);
                    this.status.clear();
                    cx.notify();
                }
            },
        );
        let week_select_subscription = cx.subscribe(&week_select, move |this, _, event, cx| {
            if let SelectEvent::Confirm(Some(label)) = event {
                this.selected_week_id = this
                    .weeks
                    .iter()
                    .find(|week| week_option_label(week) == *label)
                    .map(|week| week.id);
                this.duty_week_data = None;
                this.load_duty_data(cx);
                cx.notify();
            }
        });

        Self {
            api,
            screen: Screen::Loading,
            role: LoginRole::CoDo,
            user: None,
            classes: Vec::new(),
            selected_class: None,
            class_query,
            class_list,
            class_list_synced: false,
            _class_list_subscription: class_list_subscription,
            _class_query_subscription: class_query_subscription,
            weeks: Vec::new(),
            selected_week_id: None,
            week_select,
            week_select_synced: false,
            _week_select_subscription: week_select_subscription,
            username: cx.new(|cx| InputState::new(window, cx).placeholder("Tên người dùng")),
            password: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("Mật khẩu")
                    .masked(true)
            }),
            password_visible: false,
            old_password: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("Mật khẩu hiện tại")
                    .masked(true)
            }),
            new_password: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("Mật khẩu mới")
                    .masked(true)
            }),
            confirm_password: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("Nhập lại mật khẩu mới")
                    .masked(true)
            }),
            old_pin: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("●●●●●●")
                    .masked(true)
            }),
            new_pin: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("●●●●●●")
                    .masked(true)
            }),
            confirm_pin: cx.new(|cx| {
                InputState::new(window, cx)
                    .placeholder("●●●●●●")
                    .masked(true)
            }),
            status: "Đang kiểm tra phiên đăng nhập...".into(),
            duty_sync_status: String::new(),
            duty_feedback: None,
            duty_rule_selector_open: false,
            duty_evidence_modal_open: false,
            duty_sign_modal_open: false,
            pending_evidence_delete: None,
            installation_id,
            duty_store,
            duty_operations: Vec::new(),
            duty_generation: None,
            duty_week_data: None,
            duty_detail: None,
            duty_detail_error: false,
            duty_evidences: Vec::new(),
            duty_selected_session: None,
            duty_selected_violation: None,
            duty_rules: Vec::new(),
            duty_client_id: uuid::Uuid::new_v4(),
            duty_rule_id,
            duty_rule_search,
            duty_quantity,
            duty_note,
            duty_file_path,
            duty_signature_pin,
            duty_pin_hashes: HashMap::new(),
            signature_strokes: Vec::new(),
            signature_drawing: false,
            pin_attempts: load_pin_attempts(&pin_state_path),
            pin_state_path,
            pending_discard: None,
            busy: true,
        }
    }

    fn restore_session(&mut self, cx: &mut Context<Self>) {
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let result = match api.current_user().await {
                Ok(user) => {
                    let password_changed = if user.role == "admin" {
                        true
                    } else {
                        match api.account_profile().await {
                            Ok(profile) => profile.password_changed,
                            Err(error) => {
                                let _ = this.update(cx, |view, cx| {
                                    view.screen = Screen::Landing;
                                    view.busy = false;
                                    view.status = format!("Không kiểm tra được tài khoản: {error}");
                                    cx.notify();
                                });
                                return;
                            }
                        }
                    };
                    BootResult::Authenticated(user, password_changed)
                }
                Err(ApiError::Server { status, .. }) if status.as_u16() == 401 => {
                    match api.classes().await {
                        Ok(classes) => BootResult::Anonymous(classes),
                        Err(error) => {
                            BootResult::Error(format!("Không tải được danh sách lớp: {error}"))
                        }
                    }
                }
                Err(error) => BootResult::Error(format!("Không kết nối được EDP: {error}")),
            };

            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match result {
                    BootResult::Anonymous(classes) => {
                        view.classes = classes;
                        view.class_list_synced = false;
                        view.screen = Screen::Landing;
                        view.status = String::new();
                    }
                    BootResult::Authenticated(user, password_changed) => {
                        view.user = Some(user.clone());
                        if password_changed {
                            view.screen = if user.role == "co_do" {
                                Screen::DutyDashboard
                            } else {
                                Screen::Landing
                            };
                            view.status.clear();
                            if user.role == "co_do" {
                                view.load_schedule(cx);
                            }
                        } else {
                            view.screen = Screen::ChangePassword;
                            view.status = "Cần đổi mật khẩu trước khi tiếp tục.".into();
                        }
                    }
                    BootResult::Error(message) => {
                        view.screen = Screen::Landing;
                        view.status = message;
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn navigate(&mut self, destination: Screen, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(destination, Screen::Landing) {
            self.screen = Screen::Landing;
        } else if matches!(destination, Screen::DutyDashboard) {
            self.screen = Screen::DutyDashboard;
            if self.weeks.is_empty() && !self.busy {
                self.load_schedule(cx);
            }
        } else if matches!(destination, Screen::Schedule) {
            self.screen = Screen::Schedule;
            if self.weeks.is_empty() && !self.busy {
                self.load_schedule(cx);
            }
        } else if matches!(destination, Screen::Login) {
            self.screen = Screen::Login;
            self.status.clear();
            self.selected_class = None;
            self.class_query
                .update(cx, |input, cx| input.set_value("", window, cx));
            self.class_list.update(cx, |list, cx| {
                list.set_selected_index(None, window, cx);
            });
            self.class_list_synced = false;
        }
        cx.notify();
    }

    fn choose_role(&mut self, role: LoginRole, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.role == role {
            return;
        }
        self.role = role;
        self.selected_class = None;
        self.status.clear();
        self.password_visible = false;
        self.class_query
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.class_list.update(cx, |list, cx| {
            list.set_selected_index(None, window, cx);
        });
        self.class_list_synced = false;
        self.username
            .update(cx, |input, cx| input.set_value("", window, cx));
        self.password.update(cx, |input, cx| {
            input.set_value("", window, cx);
            input.set_masked(true, window, cx);
        });
        cx.notify();
    }

    fn toggle_password(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.password_visible = !self.password_visible;
        let masked = !self.password_visible;
        self.password
            .update(cx, |input, cx| input.set_masked(masked, window, cx));
        cx.notify();
    }

    fn retry_connection(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.screen = Screen::Loading;
        self.busy = true;
        self.status = "Đang kết nối lại...".into();
        cx.notify();
        self.restore_session(cx);
    }

    fn login(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let password = self.password.read(cx).value().to_string();
        let username = self.username.read(cx).value().to_string();
        let class_name = self
            .selected_class
            .and_then(|id| self.classes.iter().find(|class| class.id == id))
            .map(|class| class.name.clone());

        if password.trim().is_empty() {
            self.status = "Nhập mật khẩu để tiếp tục.".into();
            cx.notify();
            return;
        }
        if self.role.is_admin() && username.trim().is_empty() {
            self.status = "Nhập tên người dùng quản trị.".into();
            cx.notify();
            return;
        }
        if !self.role.is_admin() && class_name.is_none() {
            self.status = "Chọn lớp để tiếp tục.".into();
            cx.notify();
            return;
        }

        self.busy = true;
        self.status = "Đang đăng nhập...".into();
        self.password_visible = false;
        self.password.update(cx, |input, cx| {
            input.set_value("", window, cx);
            input.set_masked(true, window, cx);
        });
        cx.notify();

        let api = self.api.clone();
        let role = self.role;
        cx.spawn(async move |this, cx| {
            let result = if role.is_admin() {
                api.login_admin(&username, &password).await
            } else {
                api.login_class(
                    role.as_str(),
                    class_name.as_deref().unwrap_or_default(),
                    &password,
                )
                .await
            };

            let outcome = match result {
                Ok(login) => match api.current_user().await {
                    Ok(user) => Ok((user, login.needs_password_change)),
                    Err(error) => Err(format!(
                        "Đăng nhập thành công nhưng không tải được phiên: {error}"
                    )),
                },
                Err(error) => Err(match error {
                    ApiError::Server { message, .. } => message,
                    other => format!("Không kết nối được EDP: {other}"),
                }),
            };

            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match outcome {
                    Ok((user, needs_password_change)) => {
                        view.user = Some(user.clone());
                        if needs_password_change {
                            view.screen = Screen::ChangePassword;
                            view.status = "Cần đổi mật khẩu trước khi tiếp tục.".into();
                        } else {
                            view.screen = if user.role == "co_do" {
                                Screen::DutyDashboard
                            } else {
                                Screen::Schedule
                            };
                            view.status.clear();
                            view.load_schedule(cx);
                        }
                    }
                    Err(message) => view.status = message,
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn change_password(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let old = self.old_password.read(cx).value().to_string();
        let new = self.new_password.read(cx).value().to_string();
        let confirm = self.confirm_password.read(cx).value().to_string();
        if old.is_empty() || new.is_empty() || confirm.is_empty() {
            self.status = "Nhập đủ các trường mật khẩu.".into();
            cx.notify();
            return;
        }
        if new != confirm {
            self.status = "Mật khẩu mới không khớp.".into();
            cx.notify();
            return;
        }
        if new.chars().count() < 6 {
            self.status = "Mật khẩu mới phải có ít nhất 6 ký tự.".into();
            cx.notify();
            return;
        }

        self.busy = true;
        self.status = "Đang cập nhật mật khẩu...".into();
        cx.notify();
        let api = self.api.clone();
        let role = self.user.as_ref().map(|user| user.role.clone());
        cx.spawn(async move |this, cx| {
            let result = api.change_password(&old, &new, &confirm).await;
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match result {
                    Ok(_) if role.as_deref() == Some("ban_can_su") => {
                        view.screen = Screen::ChangePin;
                        view.status = "Ban cán sự cần đổi PIN để tiếp tục.".into();
                    }
                    Ok(_) => {
                        view.screen = Screen::Landing;
                        view.status.clear();
                    }
                    Err(error) => view.status = error_message(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn change_pin(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let old = self.old_pin.read(cx).value().to_string();
        let new = self.new_pin.read(cx).value().to_string();
        let confirm = self.confirm_pin.read(cx).value().to_string();
        if old.is_empty() || new.is_empty() || confirm.is_empty() {
            self.status = "Nhập đủ các trường PIN.".into();
            cx.notify();
            return;
        }
        if new != confirm {
            self.status = "PIN mới không khớp.".into();
            cx.notify();
            return;
        }
        if new.len() != 6 || !new.bytes().all(|byte| byte.is_ascii_digit()) {
            self.status = "PIN mới phải gồm đúng 6 chữ số.".into();
            cx.notify();
            return;
        }

        self.busy = true;
        self.status = "Đang cập nhật PIN...".into();
        cx.notify();
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let result = api.change_pin(&old, &new, &confirm).await;
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match result {
                    Ok(_) => {
                        view.screen = Screen::Landing;
                        view.status.clear();
                    }
                    Err(error) => view.status = error_message(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn load_schedule(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.status = "Đang tải lịch trực...".into();
        cx.notify();
        let api = self.api.clone();
        let duty_store = self.duty_store.clone();
        let check_duty = self.user.as_ref().is_some_and(|user| user.role == "co_do");
        let installation_id = self.installation_id.clone();
        cx.spawn(async move |this, cx| {
            let result = api.schedule().await;
            let duty_status = if check_duty {
                Some(async {
                    let bootstrap = api.duty_bootstrap(&installation_id).await?;
                    if bootstrap.installation_id != installation_id {
                        return Err(ApiError::Runtime(
                            "Bootstrap Phiếu trực trả về mã cài đặt khác thiết bị này.".into(),
                        ));
                    }
                    let coordinator = DutySyncCoordinator::new(
                        duty_store.clone(),
                        api,
                        SystemDutySyncClock,
                    );
                    let outcome = coordinator
                        .sync_due_operations()
                        .await
                        .map_err(|error| ApiError::Runtime(error.to_string()))?;
                    let operations = duty_store
                        .load_operations()
                        .await
                        .map_err(ApiError::Runtime)?;
                    let pin_hashes = bootstrap
                        .committees
                        .iter()
                        .map(|committee| (committee.class_name.clone(), committee.pin_hash.clone()))
                        .collect::<HashMap<_, _>>();
                    let generation = DutyGenerationEnvelope {
                        school_year_id: bootstrap.school_year_id,
                        generation: bootstrap.generation,
                        generation_capability: bootstrap.generation_capability,
                        installation_id: bootstrap.installation_id,
                    };
                    Ok::<_, ApiError>((generation, outcome, operations, pin_hashes))
                }
                .await)
            } else {
                None
            };
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match result {
                    Ok(weeks) => {
                        if !weeks
                            .iter()
                            .any(|week| Some(week.id) == view.selected_week_id)
                        {
                            view.selected_week_id = weeks.first().map(|week| week.id);
                        }
                        view.weeks = weeks;
                        view.week_select_synced = false;
                        view.status.clear();
                        view.load_duty_data(cx);
                        view.duty_sync_status = match duty_status {
                            Some(Ok((generation, outcome, operations, pin_hashes))) => {
                                view.duty_generation = Some(generation.clone());
                                view.duty_operations = operations;
                                view.duty_pin_hashes = pin_hashes;
                                format!(
                                "Đồng bộ Phiếu trực · năm học {} · generation {} · hoàn tất {} · cần xử lý {}",
                                generation.school_year_id,
                                generation.generation,
                                outcome.completed,
                                outcome.permanently_failed + outcome.quarantined + outcome.paused
                                )
                            }
                            Some(Err(ApiError::Server {
                                code: Some(code),
                                message,
                                ..
                            })) if code == "MAINTENANCE_MODE" => {
                                format!("Đồng bộ Phiếu trực tạm dừng do bảo trì · {message}")
                            }
                            Some(Err(error)) => {
                                format!(
                                    "Đồng bộ Phiếu trực chưa khả dụng: {}",
                                    error_message(error)
                                )
                            }
                            None => String::new(),
                        };
                    }
                    Err(error) => view.status = error_message(error),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn load_duty_data(&mut self, cx: &mut Context<Self>) {
        if !self.user.as_ref().is_some_and(|user| user.role == "co_do") {
            return;
        }
        let Some(week_id) = self.selected_week_id else {
            return;
        };
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let week = api.duty_week(week_id).await;
            let rules = api.duty_rules().await;
            let _ = this.update(cx, |view, cx| {
                if view.selected_week_id == Some(week_id) {
                    match week {
                        Ok(data) => view.duty_week_data = Some(data),
                        Err(error) => {
                            view.duty_sync_status = format!(
                                "Không tải được Phiếu trực trong tuần: {}",
                                error_message(error)
                            )
                        }
                    }
                }
                if let Ok(rules) = rules {
                    view.duty_rules = rules;
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn load_duty_detail(&mut self, session_id: i64, cx: &mut Context<Self>) {
        self.duty_selected_session = Some(session_id);
        self.duty_selected_violation = None;
        self.duty_detail_error = false;
        self.duty_feedback = None;
        self.duty_client_id = self
            .duty_operations
            .iter()
            .find(|operation| {
                operation.kind == edp_core::DutyOperationKind::CreateSession
                    && server_session_id(operation) == Some(session_id)
            })
            .map(|operation| operation.client_id)
            .unwrap_or_else(uuid::Uuid::new_v4);
        self.duty_detail = None;
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let result = api.duty_session(session_id).await;
            let evidence = api.duty_evidence(session_id).await;
            let _ = this.update(cx, |view, cx| {
                if view.duty_selected_session == Some(session_id) {
                    match result {
                        Ok(detail) => {
                            let session = detail.get("session").cloned().unwrap_or_default();
                            if let Some(client_id) = client_id_for_session(
                                &view.duty_operations,
                                session_id,
                                session
                                    .get("date")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default(),
                                session
                                    .get("duty_class")
                                    .and_then(serde_json::Value::as_str)
                                    .unwrap_or_default(),
                            ) {
                                view.duty_client_id = client_id;
                            }
                            view.duty_detail = Some(detail);
                        }
                        Err(error) => {
                            view.duty_sync_status =
                                format!("Không tải được Phiếu trực: {}", error_message(error));
                            view.duty_detail_error = true;
                            view.duty_feedback =
                                Some("Không tải được phiếu trực này. Hãy thử lại.".into());
                        }
                    }
                    if let Ok(data) = evidence {
                        view.duty_evidences = data
                            .get("images")
                            .and_then(serde_json::Value::as_array)
                            .cloned()
                            .unwrap_or_default();
                    }
                    cx.notify();
                }
            });
        })
        .detach();
    }

    fn queue_duty_operation(
        &mut self,
        kind: edp_core::DutyOperationKind,
        payload: serde_json::Value,
        attachment_ids: Vec<uuid::Uuid>,
        cx: &mut Context<Self>,
    ) {
        let (Some(generation), Some(detail), Some(user_class)) = (
            self.duty_generation.clone(),
            self.duty_detail.as_ref(),
            self.user
                .as_ref()
                .and_then(|user| user.class_name.as_deref()),
        ) else {
            self.duty_sync_status =
                "Cần tải Phiếu trực và bootstrap generation trước khi xếp thao tác.".into();
            self.duty_feedback =
                Some("Chưa thể lưu thay đổi. Hãy tải lại dữ liệu rồi thử lại.".into());
            cx.notify();
            return;
        };
        let Some(session) = detail.get("session") else {
            self.duty_sync_status = "Không có dữ liệu Phiếu trực đang chọn.".into();
            self.duty_feedback = Some("Không thể lưu thay đổi cho phiếu này.".into());
            cx.notify();
            return;
        };
        let Some(date) = session.get("date").and_then(serde_json::Value::as_str) else {
            self.duty_sync_status = "Phiếu trực thiếu ngày để tạo session cục bộ.".into();
            self.duty_feedback = Some("Không thể lưu thay đổi cho phiếu này.".into());
            cx.notify();
            return;
        };
        let duty_class = session
            .get("duty_class")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let week_id = session
            .get("week_id")
            .and_then(serde_json::Value::as_i64)
            .unwrap_or_default();
        let client_id = self.duty_client_id;
        let existing = self
            .duty_operations
            .iter()
            .filter(|operation| operation.client_id == client_id)
            .count();
        let now = chrono_free_timestamp();
        let mut operations = Vec::new();
        if existing == 0 {
            operations.push(new_duty_operation(NewDutyOperation {
                client_id,
                owner_class: user_class,
                generation: generation.clone(),
                kind: edp_core::DutyOperationKind::CreateSession,
                payload: serde_json::json!({
                    "date": date,
                    "week_id": week_id,
                    "red_class": user_class,
                    "duty_class": duty_class,
                }),
                attachment_ids: Vec::new(),
                sequence: 1,
                created_at: &now,
            }));
        }
        operations.push(new_duty_operation(NewDutyOperation {
            client_id,
            owner_class: user_class,
            generation,
            kind,
            payload,
            attachment_ids,
            sequence: existing as u64 + operations.len() as u64 + 1,
            created_at: &now,
        }));
        for operation in &operations {
            if let Err(error) = self.duty_store.insert_operation(operation.clone()) {
                self.duty_sync_status = format!("Không xếp được thao tác Phiếu trực: {error}");
                self.duty_feedback = Some("Không thể lưu thay đổi trên thiết bị.".into());
                cx.notify();
                return;
            }
        }
        self.duty_operations.extend(operations);
        self.duty_sync_status = "Đã xếp thao tác vào hàng đợi Phiếu trực.".into();
        self.duty_feedback = Some("Đã ghi lại thay đổi trên thiết bị.".into());
        cx.notify();
    }

    fn queue_violation_from_form(
        &mut self,
        kind: edp_core::DutyOperationKind,
        cx: &mut Context<Self>,
    ) {
        let rule_id = self
            .duty_rule_id
            .read(cx)
            .value()
            .to_string()
            .trim()
            .parse::<i64>()
            .unwrap_or_default();
        let quantity = self
            .duty_quantity
            .read(cx)
            .value()
            .to_string()
            .trim()
            .parse::<u32>()
            .unwrap_or(1);
        let note = self
            .duty_note
            .read(cx)
            .value()
            .to_string()
            .trim()
            .to_owned();
        if rule_id <= 0 || note.is_empty() {
            self.duty_sync_status = "Chọn mã lỗi hợp lệ và nhập ghi chú vi phạm.".into();
            self.duty_feedback = Some("Chọn lỗi vi phạm và nhập ghi chú trước khi lưu.".into());
            cx.notify();
            return;
        }
        let violation_client_id = uuid::Uuid::new_v4();
        let mut payload = serde_json::json!({
            "rule_id": rule_id,
            "quantity": quantity.max(1),
            "note": note,
            "violation_client_id": violation_client_id,
        });
        if kind != edp_core::DutyOperationKind::AddViolation {
            let Some(violation_id) = self.duty_selected_violation else {
                self.duty_sync_status = "Chọn vi phạm cần cập nhật trước.".into();
                self.duty_feedback = Some("Chọn một vi phạm trước khi cập nhật.".into());
                cx.notify();
                return;
            };
            payload["violation_id"] = serde_json::json!(violation_id);
        }
        self.queue_duty_operation(kind, payload, Vec::new(), cx);
    }

    fn queue_file_operation(&mut self, kind: edp_core::DutyOperationKind, cx: &mut Context<Self>) {
        use edp_application::DutyAttachmentError;
        let raw_path = self.duty_file_path.read(cx).value().to_string();
        let path = std::path::PathBuf::from(raw_path.trim());
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or_default();
        let mime_type = match path
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str()
        {
            "jpg" | "jpeg" => "image/jpeg",
            "png" => "image/png",
            "webp" => "image/webp",
            _ => {
                self.duty_sync_status = "Chỉ hỗ trợ tệp JPG, PNG hoặc WebP.".into();
                self.duty_feedback = Some("Chọn ảnh JPG, PNG hoặc WebP.".into());
                cx.notify();
                return;
            }
        };
        let attachment_id = uuid::Uuid::new_v4();
        match self
            .duty_store
            .store_attachment(attachment_id, &path, file_name, mime_type)
        {
            Ok(()) => {
                self.queue_duty_operation(kind, serde_json::json!({}), vec![attachment_id], cx)
            }
            Err(DutyAttachmentError::Missing) => {
                self.duty_sync_status = "Không tìm thấy tệp ảnh đã chọn.".into();
                self.duty_feedback = Some("Không tìm thấy ảnh đã chọn.".into());
            }
            Err(error) => {
                self.duty_sync_status = format!("Không đọc được ảnh minh chứng: {error}");
                self.duty_feedback = Some("Không đọc được ảnh minh chứng.".into());
            }
        }
        cx.notify();
    }

    fn queue_signature(&mut self, cx: &mut Context<Self>) -> bool {
        let pin = self.duty_signature_pin.read(cx).value().to_string();
        if pin.len() != 6 || !pin.bytes().all(|digit| digit.is_ascii_digit()) {
            self.duty_sync_status = "Nhập PIN gồm 6 chữ số.".into();
            self.duty_feedback = Some("PIN gồm 6 chữ số.".into());
            cx.notify();
            return false;
        }
        let Some(duty_class) = self
            .duty_detail
            .as_ref()
            .and_then(|detail| detail.get("session"))
            .and_then(|session| session.get("duty_class"))
            .and_then(serde_json::Value::as_str)
            .map(str::to_owned)
        else {
            self.duty_sync_status = "Không thể xác nhận phiếu này.".into();
            self.duty_feedback = Some("Không thể xác nhận phiếu này.".into());
            cx.notify();
            return false;
        };
        let Some(pin_hash) = self.duty_pin_hashes.get(&duty_class).cloned() else {
            self.duty_sync_status = "Tải lại dữ liệu lớp trực để xác nhận.".into();
            self.duty_feedback = Some("Tải lại dữ liệu lớp trực để xác nhận phiếu.".into());
            cx.notify();
            return false;
        };
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_millis())
            .unwrap_or_default();
        let (mut failed_attempts, mut locked_until) = self
            .pin_attempts
            .get(&duty_class)
            .copied()
            .unwrap_or_default();
        if locked_until > now {
            self.duty_sync_status = "PIN tạm khóa. Thử lại sau 5 phút.".into();
            self.duty_feedback = Some("PIN tạm khóa. Thử lại sau 5 phút.".into());
            cx.notify();
            return false;
        }
        let valid_pin = duty_pin_matches(&pin, &pin_hash);
        if !valid_pin {
            failed_attempts = failed_attempts.saturating_add(1).min(5);
            if failed_attempts >= 5 {
                locked_until = now + 5 * 60 * 1000;
                failed_attempts = 0;
            }
            self.pin_attempts
                .insert(duty_class.clone(), (failed_attempts, locked_until));
            let saved = save_pin_attempts(&self.pin_state_path, &self.pin_attempts).is_ok();
            self.duty_sync_status = "PIN không đúng.".into();
            self.duty_feedback = Some(if !saved {
                "Không lưu được trạng thái PIN trên thiết bị.".into()
            } else if locked_until > now {
                "PIN đã tạm khóa 5 phút.".into()
            } else {
                "PIN không đúng.".into()
            });
            cx.notify();
            return false;
        }
        let Some(signature_svg) = signature_svg(&self.signature_strokes) else {
            self.duty_sync_status = "Vui lòng ký xác nhận trước.".into();
            self.duty_feedback = Some("Vui lòng ký vào vùng chữ ký trước.".into());
            cx.notify();
            return false;
        };
        self.pin_attempts.insert(duty_class, (0, 0));
        let _ = save_pin_attempts(&self.pin_state_path, &self.pin_attempts);
        self.queue_duty_operation(
            edp_core::DutyOperationKind::Sign,
            serde_json::json!({
                "signature_svg": signature_svg,
                "signature_width": 600,
                "signature_height": 240,
            }),
            Vec::new(),
            cx,
        );
        true
    }

    fn start_duty(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        let Some(class_name) = self
            .user
            .as_ref()
            .and_then(|user| user.class_name.as_deref())
            .map(str::to_owned)
        else {
            self.duty_sync_status = "Không xác định được lớp cờ đỏ đang đăng nhập.".into();
            cx.notify();
            return;
        };
        let Some(week) = self.weeks.first().cloned() else {
            self.duty_sync_status = "Chưa tải được tuần trực hiện tại.".into();
            cx.notify();
            return;
        };
        let Some(assignment) = week
            .assignments
            .iter()
            .find(|assignment| assignment.red_class == class_name)
            .cloned()
        else {
            self.duty_sync_status = "Chưa có lịch trực cho lớp bạn trong tuần hiện tại.".into();
            cx.notify();
            return;
        };
        let Some(generation) = self.duty_generation.clone() else {
            self.duty_sync_status = "Chưa có generation an toàn để tạo Phiếu trực.".into();
            cx.notify();
            return;
        };
        let client_id = uuid::Uuid::new_v4();
        let now = chrono_free_timestamp();
        let operation = new_duty_operation(NewDutyOperation {
            client_id,
            owner_class: &class_name,
            generation,
            kind: edp_core::DutyOperationKind::CreateSession,
            payload: serde_json::json!({
                "date": codo_dashboard::today_iso(),
                "week_id": week.id,
                "duty_class": assignment.duty_class,
            }),
            attachment_ids: Vec::new(),
            sequence: 1,
            created_at: &now,
        });
        match self.duty_store.insert_operation(operation.clone()) {
            Ok(()) => {
                self.duty_client_id = client_id;
                self.duty_selected_session = None;
                self.duty_operations.push(operation);
                self.selected_week_id = Some(week.id);
                self.week_select_synced = false;
                self.duty_week_data = None;
                self.duty_sync_status = "Đã tạo Phiếu trực cục bộ. Đang đồng bộ...".into();
                self.sync_duty_queue(cx);
            }
            Err(error) => {
                self.duty_sync_status = format!("Không tạo được Phiếu trực: {error}");
                cx.notify();
            }
        }
    }

    fn render_duty_dashboard(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let sessions = self
            .duty_week_data
            .as_ref()
            .and_then(|data| data.get("sessions"))
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(|session| {
                session.get("red_class").and_then(serde_json::Value::as_str)
                    == self
                        .user
                        .as_ref()
                        .and_then(|user| user.class_name.as_deref())
            })
            .collect::<Vec<_>>();
        let session_rows = sessions
            .iter()
            .map(|session| {
                let id = session
                    .get("id")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or_default();
                let date = session
                    .get("date")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("--");
                let duty_class = session
                    .get("duty_class")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("--");
                let status = session
                    .get("status")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("draft");
                let total_score = session
                    .get("total_score")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or_default();
                let violation_score = session
                    .get("violation_score")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or_default();
                let bonus_points = session
                    .get("bonus_points")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or_default();
                let entity = cx.entity();
                let red_class = self
                    .user
                    .as_ref()
                    .and_then(|user| user.class_name.as_deref())
                    .unwrap_or("--");
                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .rounded(px(ui::tokens::CONTROL_RADIUS))
                    .border_1()
                    .border_color(rgb(ui::tokens::BLUE_SOFT))
                    .bg(rgb(ui::tokens::SURFACE))
                    .px_4()
                    .py_3()
                    .cursor_pointer()
                    .hover(|style| style.bg(rgb(ui::tokens::PAGE)))
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .items_start()
                            .justify_between()
                            .gap_3()
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_base()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(ui::tokens::TEXT))
                                            .child(format!(
                                                "{} {}",
                                                weekday_label(date),
                                                format_date_vn(date)
                                            )),
                                    )
                                    .child(
                                        div()
                                            .text_sm()
                                            .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                                            .child(format!(
                                                "Cờ đỏ {red_class} · trực {duty_class}"
                                            )),
                                    ),
                            )
                            .child(status_badge(
                                if status == "signed" {
                                    "Đã ký"
                                } else {
                                    "Nháp"
                                },
                                if status == "signed" {
                                    ui::tokens::GREEN_TEXT
                                } else {
                                    ui::tokens::BLUE_TEXT
                                },
                                if status == "signed" {
                                    ui::tokens::GREEN_SOFT
                                } else {
                                    ui::tokens::BLUE_SOFT
                                },
                            )),
                    )
                    .child(
                        div()
                            .w_full()
                            .flex()
                            .flex_wrap()
                            .gap_x_4()
                            .gap_y_1()
                            .child(score_metric(
                                "Tổng điểm",
                                total_score,
                                if total_score >= 0.0 {
                                    ui::tokens::GREEN_TEXT
                                } else {
                                    ui::tokens::ROSE_TEXT
                                },
                            ))
                            .child(score_metric(
                                "Vi phạm",
                                violation_score,
                                ui::tokens::TEXT_SECONDARY,
                            ))
                            .child(score_metric(
                                "Điểm cộng",
                                bonus_points,
                                ui::tokens::BLUE_TEXT,
                            )),
                    )
                    .on_mouse_down(MouseButton::Left, move |_, _, app| {
                        entity.update(app, |view, cx| {
                            view.screen = Screen::DutyDetail;
                            view.load_duty_detail(id, cx);
                            cx.notify();
                        })
                    })
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        surface_card()
            .p_5()
            .gap_3()
            .child(
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(ui::tokens::TEXT))
                            .child("Phiếu trực trong tuần"),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(ui::tokens::TEXT_MUTED))
                            .child(format!("{} phiếu", sessions.len())),
                    ),
            )
            .when(sessions.is_empty(), |panel| {
                panel.child(empty_message("Chưa có Phiếu trực trong tuần đang xem."))
            })
            .children(session_rows)
            .into_any_element()
    }

    fn render_duty_detail(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let detail = self.duty_detail.as_ref();
        let session = detail.and_then(|data| data.get("session"));
        let violations = detail
            .and_then(|data| data.get("violations"))
            .and_then(serde_json::Value::as_array)
            .cloned()
            .unwrap_or_default();
        let signed = session
            .and_then(|session| session.get("status"))
            .and_then(serde_json::Value::as_str)
            == Some("signed");
        let existing_signature = session
            .and_then(|session| session.get("signature_svg"))
            .and_then(serde_json::Value::as_str)
            .filter(|signature| !signature.trim().is_empty())
            .map(str::to_owned);
        let score = violations
            .iter()
            .map(|violation| {
                violation
                    .get("score_delta")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or_default()
                    * violation
                        .get("quantity")
                        .and_then(serde_json::Value::as_f64)
                        .unwrap_or(1.0)
            })
            .sum::<f64>();
        let bonus = session
            .and_then(|session| session.get("bonus_points"))
            .and_then(serde_json::Value::as_f64)
            .unwrap_or_default();
        let total = score + bonus;
        let session_title = session.map_or_else(
            || "Chi tiết phiếu trực".to_owned(),
            |session| {
                format!(
                    "Phiếu trực ngày {} · Cờ đỏ {} · trực {}",
                    format_date_vn(
                        session
                            .get("date")
                            .and_then(serde_json::Value::as_str)
                            .unwrap_or_default()
                    ),
                    session
                        .get("red_class")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("--"),
                    session
                        .get("duty_class")
                        .and_then(serde_json::Value::as_str)
                        .unwrap_or("--")
                )
            },
        );
        let violation_rows = violations
            .iter()
            .map(|violation| {
                let id = violation
                    .get("id")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or_default();
                let name = violation
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Vi phạm");
                let quantity = violation
                    .get("quantity")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or(1);
                let note = violation
                    .get("note")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let rule_id = violation
                    .get("rule_id")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or_default();
                let entity = cx.entity();
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .gap_2()
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::PAGE))
                    .p_3()
                    .child(
                        div()
                            .flex_1()
                            .text_sm()
                            .text_color(rgb(ui::tokens::TEXT))
                            .child(format!("{name} · x{quantity} · {note}")),
                    )
                    .child(
                        Button::new(format!("duty-violation-edit-{id}"))
                            .label("Sửa")
                            .xsmall()
                            .secondary()
                            .on_click(move |_, window, app| {
                                entity.update(app, |view, cx| {
                                    let note = note.clone();
                                    view.duty_selected_violation = Some(id);
                                    view.duty_rule_id.update(cx, |input, cx| {
                                        input.set_value(rule_id.to_string(), window, cx)
                                    });
                                    view.duty_quantity.update(cx, |input, cx| {
                                        input.set_value(quantity.to_string(), window, cx)
                                    });
                                    view.duty_note
                                        .update(cx, |input, cx| input.set_value(note, window, cx));
                                    cx.notify();
                                })
                            }),
                    )
                    .child(
                        Button::new(format!("duty-violation-delete-{id}"))
                            .label("Xóa")
                            .xsmall()
                            .danger()
                            .on_click({
                                let entity = cx.entity();
                                move |_, _, app| {
                                    entity.update(app, |view, cx| {
                                        view.duty_selected_violation = Some(id);
                                        view.queue_duty_operation(
                                            edp_core::DutyOperationKind::DeleteViolation,
                                            serde_json::json!({"violation_id": id}),
                                            Vec::new(),
                                            cx,
                                        );
                                    });
                                }
                            }),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let selected_rule_id = self
            .duty_rule_id
            .read(cx)
            .value()
            .to_string()
            .parse::<i64>()
            .ok();
        let selected_rule_label = self
            .duty_rules
            .iter()
            .find(|rule| rule.get("id").and_then(serde_json::Value::as_i64) == selected_rule_id)
            .and_then(|rule| rule.get("name"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or("Chọn lỗi vi phạm")
            .to_owned();
        let evidence_rows = self
            .duty_evidences
            .iter()
            .map(|image| {
                let id = image
                    .get("id")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or_default();
                let name = image
                    .get("file_name")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Ảnh minh chứng");
                let entity = cx.entity();
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::PAGE))
                    .px_3()
                    .py_2()
                    .text_sm()
                    .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                    .child(
                        div()
                            .min_w(px(0.0))
                            .flex_1()
                            .text_sm()
                            .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                            .child(name.to_owned()),
                    )
                    .child(
                        Button::new(format!("duty-evidence-delete-{id}"))
                            .label("Xóa")
                            .xsmall()
                            .danger()
                            .on_click(move |_, _, app| {
                                entity.update(app, |view, cx| {
                                    view.pending_evidence_delete = Some(id);
                                    cx.notify();
                                });
                            }),
                    )
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let content = if session.is_some() {
            div()
                .w_full()
                .flex()
                .flex_col()
                .gap_4()
                .when_some(self.duty_feedback.clone(), |panel, feedback| {
                    panel.child(status_banner(&feedback, false))
                })
                .child(
                    surface_card()
                        .p_5()
                        .gap_3()
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .justify_between()
                                .gap_3()
                                .child(section_heading("Phiếu trực"))
                                .child(status_badge(
                                    if signed { "Đã ký" } else { "Nháp" },
                                    if signed {
                                        ui::tokens::GREEN_TEXT
                                    } else {
                                        ui::tokens::BLUE_TEXT
                                    },
                                    if signed {
                                        ui::tokens::GREEN_SOFT
                                    } else {
                                        ui::tokens::BLUE_SOFT
                                    },
                                )),
                        )
                        .child(div().text_sm().child(session_title.clone()))
                        .child(div().grid().grid_cols(3).gap_2().children([
                            score_card("Vi phạm", score, ui::tokens::TEXT),
                            score_card("Cộng sổ đầu bài", bonus, ui::tokens::BLUE_TEXT),
                            score_card(
                                "Tổng điểm",
                                total,
                                if total >= 0.0 {
                                    ui::tokens::GREEN_TEXT
                                } else {
                                    ui::tokens::ROSE_TEXT
                                },
                            ),
                        ])),
                )
                .child(
                    surface_card()
                        .p_5()
                        .gap_3()
                        .child(section_heading("Vi phạm"))
                        .when(violations.is_empty(), |panel| {
                            panel.child(empty_message("Chưa có vi phạm nào được ghi nhận."))
                        })
                        .children(violation_rows)
                        .child(field(
                            "Lỗi vi phạm",
                            Button::new("duty-rule-selector")
                                .label(selected_rule_label)
                                .w_full()
                                .h(px(48.0))
                                .justify_start()
                                .secondary()
                                .on_click({
                                    let entity = cx.entity();
                                    move |_, window, app| {
                                        entity.update(app, |view, cx| {
                                            view.duty_rule_selector_open = true;
                                            view.duty_rule_search.update(cx, |input, cx| {
                                                input.set_value("", window, cx)
                                            });
                                            cx.notify();
                                        });
                                    }
                                }),
                        ))
                        .child(div().flex().child(field(
                            "Số lần",
                            input_surface(Input::new(&self.duty_quantity), false),
                        )))
                        .child(field(
                            "Ghi chú",
                            input_surface(Input::new(&self.duty_note), false),
                        ))
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(command_button(
                                    if self.duty_selected_violation.is_some() {
                                        "Lưu thay đổi"
                                    } else {
                                        "Thêm vi phạm"
                                    },
                                    self.busy,
                                    if self.duty_selected_violation.is_some() {
                                        ButtonAction::UpdateViolation
                                    } else {
                                        ButtonAction::QueueViolation
                                    },
                                    cx,
                                ))
                                .when(self.duty_selected_violation.is_some(), |row| {
                                    row.child(command_button(
                                        "Hủy sửa",
                                        self.busy,
                                        ButtonAction::CancelViolationEdit,
                                        cx,
                                    ))
                                }),
                        ),
                )
                .child(
                    surface_card()
                        .p_5()
                        .gap_3()
                        .child(section_heading("Minh chứng vi phạm"))
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(ui::tokens::TEXT_MUTED))
                                .child(format!("{}/10 ảnh", evidence_rows.len())),
                        )
                        .when(evidence_rows.is_empty(), |panel| {
                            panel.child(empty_message("Chưa có ảnh minh chứng."))
                        })
                        .children(evidence_rows)
                        .child(command_button(
                            "Thêm ảnh minh chứng",
                            self.busy,
                            ButtonAction::OpenEvidenceModal,
                            cx,
                        )),
                )
                .child(
                    surface_card()
                        .p_5()
                        .gap_3()
                        .child(section_heading("Ký xác nhận"))
                        .when_some(existing_signature, |panel, signature| {
                            panel.child(
                                div()
                                    .w_full()
                                    .h(px(150.0))
                                    .rounded_lg()
                                    .border_1()
                                    .border_color(rgb(ui::tokens::BORDER))
                                    .bg(rgb(ui::tokens::SURFACE))
                                    .child(svg().data(signature.as_bytes()).size_full()),
                            )
                        })
                        .child(command_button(
                            if signed {
                                "Ký lại"
                            } else {
                                "Ký xác nhận"
                            },
                            self.busy,
                            ButtonAction::OpenSignModal,
                            cx,
                        )),
                )
                .child(self.render_duty_status(cx))
                .into_any_element()
        } else {
            let mut loading = div()
                .w_full()
                .flex()
                .flex_col()
                .gap_3()
                .child(empty_message(if self.duty_detail_error {
                    "Không tải được phiếu trực này. Hãy thử lại."
                } else {
                    "Đang tải chi tiết phiếu trực..."
                }));
            if self.duty_detail_error {
                loading = loading.child(command_button(
                    "Thử lại",
                    self.busy,
                    ButtonAction::ReloadDutyDetail,
                    cx,
                ));
            }
            loading.into_any_element()
        };

        let rule_modal = if self.duty_rule_selector_open {
            Some(self.render_rule_selector_modal(cx))
        } else {
            None
        };
        let evidence_modal = if self.duty_evidence_modal_open {
            Some(self.render_evidence_modal(cx))
        } else {
            None
        };
        let sign_modal = if self.duty_sign_modal_open {
            Some(self.render_sign_modal(cx))
        } else {
            None
        };
        let evidence_delete_modal = if self.pending_evidence_delete.is_some() {
            Some(self.render_delete_evidence_modal(cx))
        } else {
            None
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .relative()
            .bg(rgb(ui::tokens::PAGE))
            .child(self.render_header(cx))
            .child(
                div()
                    .flex_1()
                    .w_full()
                    .flex()
                    .justify_center()
                    .overflow_y_scrollbar()
                    .px_6()
                    .py_5()
                    .child(
                        div()
                            .w_full()
                            .max_w(px(760.0))
                            .flex()
                            .flex_col()
                            .gap_4()
                            .child(command_button(
                                "Về Dashboard",
                                false,
                                ButtonAction::BackToDashboard,
                                cx,
                            ))
                            .child(content),
                    ),
            )
            .when_some(rule_modal, |root, modal| root.child(modal))
            .when_some(evidence_modal, |root, modal| root.child(modal))
            .when_some(sign_modal, |root, modal| root.child(modal))
            .when_some(evidence_delete_modal, |root, modal| root.child(modal))
            .into_any_element()
    }

    fn render_rule_selector_modal(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let query = self
            .duty_rule_search
            .read(cx)
            .value()
            .to_string()
            .trim()
            .to_lowercase();
        let rules = self
            .duty_rules
            .iter()
            .filter(|rule| {
                rule.get("is_active")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(true)
            })
            .filter(|rule| {
                if query.is_empty() {
                    return true;
                }
                let name = rule
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_lowercase();
                let category = rule
                    .get("category")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
                    .to_lowercase();
                name.contains(&query) || category.contains(&query)
            })
            .collect::<Vec<_>>();
        let rows = rules
            .into_iter()
            .map(|rule| {
                let id = rule
                    .get("id")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or_default();
                let name = rule
                    .get("name")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Lỗi vi phạm")
                    .to_owned();
                let category = rule
                    .get("category")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("Khác")
                    .to_owned();
                let score = rule
                    .get("score_delta")
                    .and_then(serde_json::Value::as_f64)
                    .unwrap_or_default();
                let entity = cx.entity();
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::SURFACE))
                    .px_3()
                    .py_3()
                    .cursor_pointer()
                    .hover(|style| style.bg(rgb(ui::tokens::PAGE)))
                    .child(
                        div()
                            .flex_1()
                            .min_w(px(0.0))
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_sm()
                                    .font_weight(FontWeight::MEDIUM)
                                    .text_color(rgb(ui::tokens::TEXT))
                                    .child(name),
                            )
                            .child(
                                div()
                                    .text_xs()
                                    .text_color(rgb(ui::tokens::TEXT_MUTED))
                                    .child(category),
                            ),
                    )
                    .child(status_badge(
                        format_score(score),
                        if score < 0.0 {
                            ui::tokens::ROSE_TEXT
                        } else {
                            ui::tokens::GREEN_TEXT
                        },
                        if score < 0.0 {
                            ui::tokens::ROSE_SOFT
                        } else {
                            ui::tokens::GREEN_SOFT
                        },
                    ))
                    .on_mouse_down(MouseButton::Left, move |_, window, app| {
                        entity.update(app, |view, cx| {
                            view.duty_rule_id.update(cx, |input, cx| {
                                input.set_value(id.to_string(), window, cx)
                            });
                            view.duty_rule_selector_open = false;
                            cx.notify();
                        });
                    })
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let mut panel = div()
            .w_full()
            .max_w(px(560.0))
            .max_h(px(640.0))
            .flex()
            .flex_col()
            .gap_3()
            .overflow_y_scrollbar()
            .rounded(px(ui::tokens::CARD_RADIUS))
            .border_1()
            .border_color(rgb(ui::tokens::BORDER))
            .bg(rgb(ui::tokens::SURFACE))
            .p_5()
            .shadow_lg()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(section_heading("Chọn lỗi vi phạm"))
                    .child(command_button(
                        "Đóng",
                        false,
                        ButtonAction::CloseRuleSelector,
                        cx,
                    )),
            )
            .child(field(
                "Tìm lỗi",
                input_surface(Input::new(&self.duty_rule_search), false),
            ));
        if rows.is_empty() {
            panel = panel.child(empty_message("Không tìm thấy lỗi phù hợp."));
        } else {
            panel = panel.children(rows);
        }
        div()
            .absolute()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgb(ui::tokens::TEXT).opacity(0.42))
            .p_6()
            .child(panel)
            .into_any_element()
    }

    fn render_evidence_modal(&mut self, cx: &mut Context<Self>) -> AnyElement {
        div()
            .absolute()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgb(ui::tokens::TEXT).opacity(0.42))
            .p_6()
            .child(
                div()
                    .w_full()
                    .max_w(px(480.0))
                    .flex()
                    .flex_col()
                    .gap_3()
                    .rounded(px(ui::tokens::CARD_RADIUS))
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::SURFACE))
                    .p_5()
                    .shadow_lg()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(section_heading("Thêm ảnh minh chứng"))
                            .child(command_button(
                                "Đóng",
                                false,
                                ButtonAction::CloseEvidenceModal,
                                cx,
                            )),
                    )
                    .child(empty_message("Chọn đường dẫn tới ảnh JPG, PNG hoặc WebP."))
                    .child(field(
                        "Đường dẫn ảnh",
                        input_surface(Input::new(&self.duty_file_path), false),
                    ))
                    .child(command_button(
                        "Chọn ảnh...",
                        false,
                        ButtonAction::BrowseEvidence,
                        cx,
                    ))
                    .child(command_button(
                        "Thêm ảnh",
                        self.busy,
                        ButtonAction::QueueEvidence,
                        cx,
                    )),
            )
            .into_any_element()
    }

    fn render_sign_modal(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let signature_svg = signature_svg_data(&self.signature_strokes);
        let signature_entity = cx.entity();
        let signature_pad = div()
            .w_full()
            .h(px(220.0))
            .relative()
            .overflow_hidden()
            .rounded_lg()
            .border_1()
            .border_color(rgb(ui::tokens::BORDER))
            .bg(rgb(ui::tokens::SURFACE))
            .child(svg().data(signature_svg.as_bytes()).size_full())
            .on_mouse_down(MouseButton::Left, move |event, _, app| {
                signature_entity.update(app, |view, cx| {
                    view.signature_drawing = true;
                    view.signature_strokes.push(vec![(
                        f32::from(event.position.x),
                        f32::from(event.position.y),
                    )]);
                    cx.notify();
                });
            })
            .on_mouse_move({
                let signature_entity = cx.entity();
                move |event, _, app| {
                    if event.pressed_button != Some(MouseButton::Left) {
                        return;
                    }
                    signature_entity.update(app, |view, cx| {
                        if view.signature_drawing {
                            if let Some(stroke) = view.signature_strokes.last_mut() {
                                stroke.push((
                                    f32::from(event.position.x),
                                    f32::from(event.position.y),
                                ));
                            }
                            cx.notify();
                        }
                    });
                }
            })
            .on_mouse_up(MouseButton::Left, {
                let signature_entity = cx.entity();
                move |_, _, app| {
                    signature_entity.update(app, |view, cx| {
                        view.signature_drawing = false;
                        cx.notify();
                    });
                }
            })
            .into_any_element();
        div()
            .absolute()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgb(ui::tokens::TEXT).opacity(0.42))
            .p_6()
            .child(
                div()
                    .w_full()
                    .max_w(px(560.0))
                    .flex()
                    .flex_col()
                    .gap_3()
                    .rounded(px(ui::tokens::CARD_RADIUS))
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::SURFACE))
                    .p_5()
                    .shadow_lg()
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .justify_between()
                            .child(section_heading("Ký xác nhận"))
                            .child(command_button(
                                "Đóng",
                                false,
                                ButtonAction::CloseSignModal,
                                cx,
                            )),
                    )
                    .child(field(
                        "PIN Ban cán sự lớp",
                        input_surface(Input::new(&self.duty_signature_pin), false),
                    ))
                    .child(signature_pad)
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(command_button(
                                "Xóa chữ ký",
                                false,
                                ButtonAction::ClearSignature,
                                cx,
                            ))
                            .child(command_button(
                                "Xác nhận ký",
                                self.busy,
                                ButtonAction::QueueSign,
                                cx,
                            )),
                    ),
            )
            .into_any_element()
    }

    fn render_delete_evidence_modal(&mut self, cx: &mut Context<Self>) -> AnyElement {
        div()
            .absolute()
            .size_full()
            .flex()
            .items_center()
            .justify_center()
            .bg(rgb(ui::tokens::TEXT).opacity(0.42))
            .p_6()
            .child(
                div()
                    .w_full()
                    .max_w(px(420.0))
                    .flex()
                    .flex_col()
                    .gap_3()
                    .rounded(px(ui::tokens::CARD_RADIUS))
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::SURFACE))
                    .p_5()
                    .shadow_lg()
                    .child(section_heading("Xóa ảnh minh chứng?"))
                    .child(
                        div()
                            .text_sm()
                            .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                            .child("Ảnh sẽ bị xóa khỏi phiếu trực."),
                    )
                    .child(
                        div()
                            .flex()
                            .justify_end()
                            .gap_2()
                            .child(command_button(
                                "Hủy",
                                false,
                                ButtonAction::CancelDeleteEvidence,
                                cx,
                            ))
                            .child(command_button(
                                "Xóa ảnh",
                                self.busy,
                                ButtonAction::ConfirmDeleteEvidence,
                                cx,
                            )),
                    ),
            )
            .into_any_element()
    }

    fn reconcile_duty(&mut self, cx: &mut Context<Self>) {
        if self.busy || !self.user.as_ref().is_some_and(|user| user.role == "co_do") {
            return;
        }
        self.busy = true;
        self.duty_sync_status = "Đang kiểm tra generation và capability hiện tại...".into();
        cx.notify();
        let api = self.api.clone();
        let installation_id = self.installation_id.clone();
        let store = self.duty_store.clone();
        cx.spawn(async move |this, cx| {
            let result = async {
                let bootstrap = api.duty_bootstrap(&installation_id).await?;
                if bootstrap.installation_id != installation_id {
                    return Err(ApiError::Runtime(
                        "Bootstrap Phiếu trực trả về mã cài đặt khác thiết bị này.".into(),
                    ));
                }
                let coordinator =
                    DutySyncCoordinator::new(store.clone(), api.clone(), SystemDutySyncClock);
                let outcome = coordinator
                    .sync_due_operations()
                    .await
                    .map_err(|error| ApiError::Runtime(error.to_string()))?;
                let operations = store.load_operations().await.map_err(ApiError::Runtime)?;
                let pin_hashes = bootstrap
                    .committees
                    .iter()
                    .map(|committee| (committee.class_name.clone(), committee.pin_hash.clone()))
                    .collect::<HashMap<_, _>>();
                let generation = DutyGenerationEnvelope {
                    school_year_id: bootstrap.school_year_id,
                    generation: bootstrap.generation,
                    generation_capability: bootstrap.generation_capability,
                    installation_id: bootstrap.installation_id,
                };
                Ok::<_, ApiError>((generation, outcome, operations, pin_hashes))
            }
            .await;
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match result {
                    Ok((generation, outcome, operations, pin_hashes)) => {
                        view.duty_generation = Some(generation.clone());
                        view.duty_operations = operations;
                        view.duty_pin_hashes = pin_hashes;
                        view.duty_sync_status = format!(
                            "Đã đối soát · năm học {} · generation {} · hoàn tất {} · cần xử lý {}",
                            generation.school_year_id,
                            generation.generation,
                            outcome.completed,
                            outcome.quarantined + outcome.permanently_failed + outcome.paused
                        );
                        view.load_duty_data(cx);
                        if let Some(session_id) = view.duty_selected_session {
                            view.load_duty_detail(session_id, cx);
                        }
                    }
                    Err(error) => {
                        view.duty_sync_status = format!(
                            "Không đối soát được queue Phiếu trực: {}",
                            error_message(error)
                        );
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn discard_quarantined_duty(&mut self, cx: &mut Context<Self>) {
        let Some(operation_id) = self.pending_discard else {
            return;
        };
        if self.busy {
            return;
        }
        self.busy = true;
        self.duty_sync_status = "Đang xóa operation đã được xác nhận...".into();
        cx.notify();
        let store = self.duty_store.clone();
        cx.spawn(async move |this, cx| {
            let result = match store.discard_quarantined_operation(operation_id) {
                Ok(()) => store.load_operations().await,
                Err(error) => Err(error),
            };
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                view.pending_discard = None;
                match result {
                    Ok(operations) => {
                        view.duty_operations = operations;
                        view.duty_sync_status = format!(
                            "Đã xóa operation cách ly {}. Các operation còn lại giữ nguyên ID và thứ tự.",
                            operation_id
                        );
                    }
                    Err(error) => {
                        view.duty_sync_status = format!("Không xóa được operation: {error}");
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn sync_duty_queue(&mut self, cx: &mut Context<Self>) {
        if self.busy || !self.user.as_ref().is_some_and(|user| user.role == "co_do") {
            return;
        }
        self.busy = true;
        self.duty_sync_status = "Đang đồng bộ queue Phiếu trực...".into();
        cx.notify();
        let store = self.duty_store.clone();
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let result = async {
                let coordinator =
                    DutySyncCoordinator::new(store.clone(), api, SystemDutySyncClock);
                let outcome = coordinator
                    .sync_due_operations()
                    .await
                    .map_err(|error| error.to_string())?;
                let operations = store.load_operations().await?;
                Ok::<_, String>((outcome, operations))
            }
            .await;
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match result {
                    Ok((outcome, operations)) => {
                        view.duty_operations = operations;
                        view.duty_feedback = None;
                        view.duty_sync_status = format!(
                            "Đồng bộ xong · hoàn tất {} · chờ thử lại {} · thất bại {} · cách ly {}",
                            outcome.completed,
                            outcome.retry_scheduled,
                            outcome.permanently_failed,
                            outcome.quarantined
                        );
                        view.load_duty_data(cx);
                        let created_session_id = view
                            .duty_operations
                            .iter()
                            .find(|operation| {
                                operation.client_id == view.duty_client_id
                                    && operation.kind
                                        == edp_core::DutyOperationKind::CreateSession
                            })
                            .and_then(server_session_id);
                        if let Some(session_id) = view.duty_selected_session.or(created_session_id) {
                            view.screen = Screen::DutyDetail;
                            view.load_duty_detail(session_id, cx);
                        }
                    }
                    Err(error) => {
                        view.duty_sync_status = format!("Không đồng bộ được queue: {error}");
                        view.duty_feedback =
                            Some("Chưa cập nhật được phiếu. Hãy thử lại.".into());
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn logout(&mut self, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.status = "Đang đăng xuất...".into();
        cx.notify();
        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let result = api.logout().await;
            let classes_result = api.classes().await;
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                view.user = None;
                view.weeks.clear();
                view.selected_class = None;
                view.class_list_synced = false;
                view.week_select_synced = false;
                match classes_result {
                    Ok(classes) => {
                        view.classes = classes;
                        view.class_list_synced = false;
                    }
                    Err(error) => view.status = format!("Không tải được danh sách lớp: {error}"),
                }
                if let Err(error) = result {
                    view.status = format!("Đã xóa phiên trên thiết bị; backend báo lỗi: {error}");
                } else if view.status.is_empty() || view.status == "Đang đăng xuất..." {
                    view.status.clear();
                }
                view.screen = Screen::Landing;
                cx.notify();
            });
        })
        .detach();
    }

    fn render_header(&self, cx: &mut Context<Self>) -> AnyElement {
        let landing_action = if self.user.as_ref().is_some_and(|user| user.role == "co_do") {
            nav_button(
                "Dashboard",
                self.screen == Screen::DutyDashboard,
                ButtonAction::Dashboard,
                cx,
            )
        } else {
            nav_button(
                "Trang chủ",
                self.screen == Screen::Landing,
                ButtonAction::Landing,
                cx,
            )
        };
        let schedule_action = nav_button(
            "Lịch trực",
            self.screen == Screen::Schedule,
            ButtonAction::Schedule,
            cx,
        );
        let right = if let Some(user) = &self.user {
            let identity = user
                .class_name
                .clone()
                .or(user.username.clone())
                .unwrap_or_else(|| user.role.clone());
            div()
                .flex()
                .items_center()
                .gap_3()
                .child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                        .child(identity),
                )
                .child(command_button(
                    "Đăng xuất",
                    self.busy,
                    ButtonAction::Logout,
                    cx,
                ))
                .into_any_element()
        } else {
            nav_button(
                "Đăng nhập",
                self.screen == Screen::Login,
                ButtonAction::LoginScreen,
                cx,
            )
        };
        brand_header(landing_action, schedule_action, Some(right))
    }

    fn render_landing(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let (primary_label, primary_action, secondary_action) = if self.user.is_some() {
            ("Mở lịch trực", ButtonAction::Schedule, None)
        } else {
            (
                "Đăng nhập",
                ButtonAction::LoginScreen,
                Some("Xem lịch trực"),
            )
        };
        let primary = command_button(primary_label, false, primary_action, cx);
        let secondary = secondary_action.map_or_else(
            || div().into_any_element(),
            |label| nav_button(label, false, ButtonAction::Schedule, cx),
        );
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(self.render_header(cx))
            .child(landing::render(
                primary,
                secondary,
                (!self.status.is_empty()).then_some(self.status.as_str()),
            ))
            .into_any_element()
    }

    fn render_login(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if !self.class_list_synced {
            let selected = self
                .selected_class
                .and_then(|id| self.classes.iter().find(|class| class.id == id))
                .map(|class| class.name.clone())
                .unwrap_or_default();
            self.class_list.update(cx, |list, _| {
                list.delegate_mut().set_classes(self.classes.clone());
            });
            self.class_query
                .update(cx, |input, cx| input.set_value(selected, window, cx));
            self.class_list_synced = true;
        }

        let roles = LoginRole::ALL
            .into_iter()
            .map(|role| role_button(role, self.role == role, cx))
            .collect::<Vec<_>>();
        let submit_label = if self.busy {
            "Đang đăng nhập..."
        } else {
            "Đăng nhập"
        };

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(ui::tokens::PAGE))
            .capture_key_down(cx.listener(|_, event: &KeyDownEvent, window, cx| {
                if event.keystroke.key == "tab" {
                    if event.keystroke.modifiers.shift {
                        window.focus_prev(cx);
                    } else {
                        window.focus_next(cx);
                    }
                    cx.stop_propagation();
                }
            }))
            .child(self.render_header(cx))
            .child(
                div()
                    .flex_1()
                    .flex()
                    .items_center()
                    .justify_center()
                    .overflow_y_scrollbar()
                    .px_6()
                    .py_8()
                    .child(
                        div()
                            .w(px(512.0))
                            .flex()
                            .flex_col()
                            .gap_5()
                            .rounded(px(ui::tokens::CARD_RADIUS))
                            .border_1()
                            .border_color(rgb(ui::tokens::BORDER))
                            .bg(rgb(ui::tokens::SURFACE))
                            .p_8()
                            .shadow_lg()
                            .child(
                                div()
                                    .flex()
                                    .flex_col()
                                    .gap_2()
                                    .child(eyebrow("Đăng nhập"))
                                    .child(
                                        div()
                                            .text_sm()
                                            .text_color(rgb(ui::tokens::TEXT_MUTED))
                                            .child("Chọn vai trò rồi nhập thông tin đăng nhập."),
                                    ),
                            )
                            .child(div().flex().flex_wrap().gap_2().children(roles))
                            .when(self.role.is_admin(), |panel| {
                                panel.child(field(
                                    "Tên người dùng",
                                    input_surface(
                                        Input::new(&self.username)
                                            .with_size(Size::Large)
                                            .content_type(InputContentType::Username)
                                            .appearance(false),
                                        self.username.read(cx).focus_handle(cx).is_focused(window),
                                    ),
                                ))
                            })
                            .when(!self.role.is_admin(), |panel| {
                                panel.child(field(
                                    "Lớp",
                                    selector_surface(
                                        div()
                                            .id("class-selector-input")
                                            .w_full()
                                            .h_full()
                                            .on_click(cx.listener(|_, _, window, cx| {
                                                window.dispatch_action(Box::new(MoveDown), cx);
                                            }))
                                            .child(
                                                Input::new(&self.class_query)
                                                    .with_size(Size::Large)
                                                    .w_full()
                                                    .list(&self.class_list)
                                                    .appearance(false)
                                                    .aria_label("Lớp"),
                                            ),
                                        self.class_query
                                            .read(cx)
                                            .focus_handle(cx)
                                            .is_focused(window),
                                    ),
                                ))
                            })
                            .child(field(
                                "Mật khẩu",
                                input_surface(
                                    Input::new(&self.password)
                                        .with_size(Size::Large)
                                        .content_type(InputContentType::Password)
                                        .suffix(password_visibility_button(
                                            self.password_visible,
                                            cx,
                                        ))
                                        .appearance(false),
                                    self.password.read(cx).focus_handle(cx).is_focused(window),
                                ),
                            ))
                            .when(!self.status.is_empty(), |panel| {
                                panel.child(status_banner(&self.status, self.busy))
                            })
                            .when(self.classes.is_empty(), |panel| {
                                panel.child(command_button(
                                    "Thử kết nối lại",
                                    self.busy,
                                    ButtonAction::RetryConnection,
                                    cx,
                                ))
                            })
                            .child(command_button(
                                submit_label,
                                self.busy,
                                ButtonAction::Login,
                                cx,
                            )),
                    ),
            )
            .into_any_element()
    }

    fn render_password_change(&mut self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        modal_shell(
            surface_card()
                .w(px(448.0))
                .gap_4()
                .rounded(px(30.0))
                .p_6()
                .shadow_lg()
                .child(dialog_heading("Đổi Mật Khẩu"))
                .child(
                    div()
                        .text_sm()
                        .text_color(rgb(ui::tokens::TEXT_MUTED))
                        .child("Cập nhật mật khẩu đăng nhập của bạn."),
                )
                .child(field(
                    "Mật khẩu cũ",
                    modal_input_surface(
                        Input::new(&self.old_password)
                            .with_size(Size::Large)
                            .content_type(InputContentType::Password)
                            .appearance(false),
                        self.old_password
                            .read(cx)
                            .focus_handle(cx)
                            .is_focused(window),
                        ui::tokens::PRIMARY,
                    ),
                ))
                .child(field(
                    "Mật khẩu mới",
                    modal_input_surface(
                        Input::new(&self.new_password)
                            .with_size(Size::Large)
                            .content_type(InputContentType::NewPassword)
                            .appearance(false),
                        self.new_password
                            .read(cx)
                            .focus_handle(cx)
                            .is_focused(window),
                        ui::tokens::PRIMARY,
                    ),
                ))
                .child(field(
                    "Xác nhận mật khẩu mới",
                    modal_input_surface(
                        Input::new(&self.confirm_password)
                            .with_size(Size::Large)
                            .content_type(InputContentType::NewPassword)
                            .appearance(false),
                        self.confirm_password
                            .read(cx)
                            .focus_handle(cx)
                            .is_focused(window),
                        ui::tokens::PRIMARY,
                    ),
                ))
                .when(!self.status.is_empty(), |panel| {
                    panel.child(status_banner(&self.status, self.busy))
                })
                .child(command_button(
                    if self.busy {
                        "Đang cập nhật..."
                    } else {
                        "Cập nhật"
                    },
                    self.busy,
                    ButtonAction::ChangePassword,
                    cx,
                )),
        )
    }

    fn render_pin_change(&mut self, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        modal_shell(
            surface_card()
                .w(px(448.0))
                .gap_4()
                .rounded(px(30.0))
                .p_6()
                .shadow_lg()
                .child(pin_heading())
                .child(
                    div()
                        .text_sm()
                        .text_color(rgb(ui::tokens::TEXT_MUTED))
                        .child("Mã PIN phải là 6 chữ số."),
                )
                .child(field(
                    "Mã PIN cũ (6 chữ số)",
                    modal_input_surface(
                        Input::new(&self.old_pin)
                            .with_size(Size::Large)
                            .content_type(InputContentType::Password)
                            .text_2xl()
                            .text_center()
                            .appearance(false),
                        self.old_pin.read(cx).focus_handle(cx).is_focused(window),
                        ui::tokens::PIN_PRIMARY,
                    ),
                ))
                .child(field(
                    "Mã PIN mới (6 chữ số)",
                    modal_input_surface(
                        Input::new(&self.new_pin)
                            .with_size(Size::Large)
                            .content_type(InputContentType::NewPassword)
                            .text_2xl()
                            .text_center()
                            .appearance(false),
                        self.new_pin.read(cx).focus_handle(cx).is_focused(window),
                        ui::tokens::PIN_PRIMARY,
                    ),
                ))
                .child(field(
                    "Xác nhận mã PIN mới (6 chữ số)",
                    modal_input_surface(
                        Input::new(&self.confirm_pin)
                            .with_size(Size::Large)
                            .content_type(InputContentType::NewPassword)
                            .text_2xl()
                            .text_center()
                            .appearance(false),
                        self.confirm_pin
                            .read(cx)
                            .focus_handle(cx)
                            .is_focused(window),
                        ui::tokens::PIN_PRIMARY,
                    ),
                ))
                .when(!self.status.is_empty(), |panel| {
                    panel.child(status_banner(&self.status, self.busy))
                })
                .child(command_button(
                    if self.busy {
                        "Đang cập nhật..."
                    } else {
                        "Cập nhật"
                    },
                    self.busy,
                    ButtonAction::ChangePin,
                    cx,
                )),
        )
    }

    #[allow(dead_code)]
    fn render_duty_queue(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let attention = duty_attention_rows(&self.duty_operations, self.duty_generation.as_ref());
        let attention_empty = attention.is_empty();
        let active_generation = self.duty_generation.as_ref();
        let rows = attention
            .into_iter()
            .map(|(operation, blocked_by)| {
                let disposition = operation.generation_disposition(active_generation);
                let generation = operation
                    .generation
                    .as_ref()
                    .map(|generation| {
                        format!(
                            "Năm học {} · generation {} · capability {} · thiết bị {}",
                            generation.school_year_id,
                            generation.generation,
                            mask_capability(&generation.generation_capability),
                            generation.installation_id
                        )
                    })
                    .unwrap_or_else(|| "Chưa có generation/capability".into());
                let reason = operation.last_error.clone().unwrap_or_else(|| {
                    format!(
                        "{} · generation {}",
                        duty_status_label(operation.status),
                        generation_label(disposition)
                    )
                });
                let blocking = blocked_by
                    .map(|id| format!("Bị chặn bởi operation {id}"))
                    .unwrap_or_else(|| "Đang giữ hàng đợi của session này".into());
                let can_discard = matches!(
                    operation.status,
                    DutyQueueStatus::Unknown | DutyQueueStatus::Quarantined
                ) || matches!(
                    operation.failure_disposition,
                    Some(DutyFailureDisposition::Unknown | DutyFailureDisposition::Quarantined)
                );
                let discard = if can_discard {
                    let entity = cx.entity();
                    let operation_id = operation.id;
                    Button::new(format!("duty-discard-{operation_id}"))
                        .label("Đưa vào xác nhận xóa")
                        .warning()
                        .xsmall()
                        .on_click(move |_, _, app| {
                            entity.update(app, |view, cx| {
                                view.pending_discard = Some(operation_id);
                                cx.notify();
                            });
                        })
                        .into_any_element()
                } else {
                    div().into_any_element()
                };
                let state_color = if disposition == DutyGenerationDisposition::Current {
                    ui::tokens::AMBER_TEXT
                } else {
                    ui::tokens::ROSE_TEXT
                };

                div()
                    .w_full()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::PAGE))
                    .p_3()
                    .child(
                        div()
                            .flex()
                            .items_start()
                            .justify_between()
                            .gap_3()
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .flex()
                                    .flex_col()
                                    .gap_1()
                                    .child(
                                        div()
                                            .text_sm()
                                            .font_weight(FontWeight::SEMIBOLD)
                                            .text_color(rgb(ui::tokens::TEXT))
                                            .child(format!(
                                                "{} · {} · {}",
                                                duty_status_label(operation.status),
                                                duty_kind_label(operation.kind),
                                                operation.id
                                            )),
                                    )
                                    .child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                                            .child(format!(
                                                "Session {} · thứ tự {} · {}",
                                                operation.client_id,
                                                operation
                                                    .sequence
                                                    .map_or("không rõ".into(), |value| value
                                                        .to_string()),
                                                blocking
                                            )),
                                    ),
                            )
                            .child(
                                div()
                                    .rounded_md()
                                    .bg(if state_color == ui::tokens::AMBER_TEXT {
                                        rgb(ui::tokens::AMBER_SOFT)
                                    } else {
                                        rgb(ui::tokens::ROSE_SOFT)
                                    })
                                    .px_2()
                                    .py_1()
                                    .text_xs()
                                    .font_weight(FontWeight::SEMIBOLD)
                                    .text_color(rgb(state_color))
                                    .child(format!(
                                        "Generation: {}",
                                        generation_label(disposition)
                                    )),
                            ),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                            .child(format!("Lý do: {reason}")),
                    )
                    .when_some(server_receipt_label(&operation), |row, receipt| {
                        row.child(
                            div()
                                .text_xs()
                                .font_weight(FontWeight::MEDIUM)
                                .text_color(rgb(ui::tokens::GREEN_TEXT))
                                .child(format!("Receipt máy chủ: {receipt}")),
                        )
                    })
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(ui::tokens::TEXT_MUTED))
                            .child(generation),
                    )
                    .when(can_discard, |row| row.child(discard))
                    .into_any_element()
            })
            .collect::<Vec<_>>();

        div()
            .w_full()
            .flex()
            .flex_col()
            .gap_3()
            .border_t_1()
            .border_color(rgb(ui::tokens::BORDER))
            .pt_4()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_2()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(ui::tokens::TEXT))
                            .child("Queue Phiếu trực cần xử lý"),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(command_button(
                                if self.busy { "Đang kiểm tra..." } else { "Đối soát" },
                                self.busy,
                                ButtonAction::ReconcileDuty,
                                cx,
                            ))
                            .child(command_button(
                                "Đồng bộ",
                                self.busy,
                                ButtonAction::SyncDutyQueue,
                                cx,
                            )),
                    ),
            )
            .when_some(active_generation, |panel, generation| {
                panel.child(
                    div()
                        .text_xs()
                        .text_color(rgb(ui::tokens::TEXT_MUTED))
                        .child(format!(
                            "Bootstrap hiện tại: năm học {} · generation {}",
                            generation.school_year_id, generation.generation
                        )),
                )
            })
            .when(!self.duty_sync_status.is_empty(), |panel| {
                panel.child(status_banner(&self.duty_sync_status, self.busy))
            })
            .when_some(self.pending_discard, |panel, operation_id| {
                panel.child(
                    div()
                        .flex()
                        .flex_col()
                        .gap_2()
                        .rounded_lg()
                        .border_1()
                        .border_color(rgb(ui::tokens::ROSE_TEXT))
                        .bg(rgb(ui::tokens::ROSE_SOFT))
                        .p_3()
                        .child(
                            div()
                                .text_sm()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(ui::tokens::ROSE_TEXT))
                                .child(format!(
                                    "Xóa vĩnh viễn operation {operation_id}? Operation ID này sẽ không được dùng lại."
                                )),
                        )
                        .child(
                            div()
                                .text_xs()
                                .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                                .child("Các operation còn lại giữ nguyên ID và thứ tự trong session."),
                        )
                        .child(
                            div()
                                .flex()
                                .gap_2()
                                .child(command_button(
                                    "Xác nhận xóa",
                                    self.busy,
                                    ButtonAction::ConfirmDiscardDuty,
                                    cx,
                                ))
                                .child(command_button(
                                    "Hủy",
                                    self.busy,
                                    ButtonAction::CancelDiscardDuty,
                                    cx,
                                )),
                        ),
                )
            })
            .when(attention_empty, |panel| {
                panel.child(empty_message("Không có operation bị giữ hoặc bị chặn."))
            })
            .children(rows)
            .into_any_element()
    }

    fn render_duty_status(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let operations = self
            .duty_operations
            .iter()
            .filter(|operation| operation.client_id == self.duty_client_id)
            .collect::<Vec<_>>();
        let rows = operations
            .into_iter()
            .map(|operation| {
                let status = match operation.status {
                    DutyQueueStatus::Completed => "Đã cập nhật",
                    DutyQueueStatus::Pending | DutyQueueStatus::Syncing => "Đang chờ cập nhật",
                    DutyQueueStatus::Failed => "Cần kiểm tra",
                    DutyQueueStatus::Cancelled => "Đã hủy",
                    DutyQueueStatus::Quarantined | DutyQueueStatus::Unknown => "Không thể tiếp tục",
                };
                let needs_removal = matches!(
                    operation.status,
                    DutyQueueStatus::Quarantined | DutyQueueStatus::Unknown
                );
                let id = operation.id;
                let row_entity = cx.entity();
                div()
                    .w_full()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap_3()
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(ui::tokens::BORDER))
                    .bg(rgb(ui::tokens::PAGE))
                    .px_3()
                    .py_2()
                    .child(
                        div()
                            .flex_1()
                            .text_sm()
                            .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                            .child(format!("{} · {status}", duty_kind_label(operation.kind))),
                    )
                    .when(needs_removal, |row| {
                        row.child(
                            Button::new(format!("duty-detail-remove-{id}"))
                                .label("Bỏ thay đổi")
                                .xsmall()
                                .danger()
                                .on_click(move |_, _, app| {
                                    row_entity.update(app, |view, cx| {
                                        view.pending_discard = Some(id);
                                        cx.notify();
                                    });
                                }),
                        )
                    })
                    .into_any_element()
            })
            .collect::<Vec<_>>();
        let mut panel = surface_card()
            .p_5()
            .gap_3()
            .child(section_heading("Tình trạng phiếu"));
        if rows.is_empty() {
            panel = panel.child(empty_message("Phiếu chưa có thay đổi cần cập nhật."));
        } else {
            panel = panel.children(rows);
        }
        panel = panel.child(command_button(
            if self.busy {
                "Đang cập nhật..."
            } else {
                "Thử cập nhật phiếu"
            },
            self.busy,
            ButtonAction::SyncDutyQueue,
            cx,
        ));
        panel = panel.child(command_button(
            "Kiểm tra trạng thái phiếu",
            self.busy,
            ButtonAction::ReconcileDuty,
            cx,
        ));
        if self.pending_discard.is_some() {
            panel = panel.child(
                div()
                    .flex()
                    .flex_col()
                    .gap_2()
                    .rounded_lg()
                    .border_1()
                    .border_color(rgb(ui::tokens::ROSE_TEXT))
                    .bg(rgb(ui::tokens::ROSE_SOFT))
                    .p_3()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(ui::tokens::ROSE_TEXT))
                            .child("Bỏ thay đổi chưa gửi?"),
                    )
                    .child(
                        div()
                            .flex()
                            .gap_2()
                            .child(command_button(
                                "Xác nhận",
                                self.busy,
                                ButtonAction::ConfirmDiscardDuty,
                                cx,
                            ))
                            .child(command_button(
                                "Hủy",
                                self.busy,
                                ButtonAction::CancelDiscardDuty,
                                cx,
                            )),
                    ),
            );
        }
        panel.into_any_element()
    }

    fn render_schedule(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let selected_week = self
            .weeks
            .iter()
            .find(|week| Some(week.id) == self.selected_week_id)
            .or_else(|| self.weeks.first());
        if !self.week_select_synced {
            let options = self.weeks.iter().map(week_option_label).collect::<Vec<_>>();
            let selected = self
                .selected_week_id
                .and_then(|id| self.weeks.iter().find(|week| week.id == id))
                .map(week_option_label);
            self.week_select.update(cx, |select, cx| {
                select.set_items(SearchableVec::new(options), window, cx);
                if let Some(selected) = selected {
                    select.set_selected_value(&selected, window, cx);
                }
            });
            self.week_select_synced = true;
        }
        let grade_10 = selected_week
            .map(|week| assignments_for_grade(week, 10))
            .unwrap_or_default();
        let grade_11 = selected_week
            .map(|week| assignments_for_grade(week, 11))
            .unwrap_or_default();
        let grade_12 = selected_week
            .map(|week| assignments_for_grade(week, 12))
            .unwrap_or_default();
        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(ui::tokens::PAGE))
            .child(self.render_header(cx))
            .child(
                div()
                    .flex_1()
                    .flex()
                    .justify_center()
                    .overflow_y_scrollbar()
                    .px_8()
                    .py_8()
                    .child(
                        div()
                            .w(px(1152.0))
                            .flex()
                            .items_start()
                            .gap_6()
                            .child(
                                div()
                                    .w(px(300.0))
                                    .flex()
                                    .flex_col()
                                    .gap_4()
                                    .child(
                                        surface_card()
                                            .p_5()
                                            .gap_3()
                                            .child(eyebrow("Lịch trực"))
                                            .child(heading("Phân công theo tuần"))
                                            .child(
                                                div()
                                                    .text_sm()
                                                    .text_color(rgb(ui::tokens::TEXT_MUTED))
                                                    .child(
                                                        "Chọn tuần để xem phân công của từng khối.",
                                                    ),
                                            ),
                                    )
                                    .child(
                                        surface_card()
                                            .p_5()
                                            .gap_3()
                                            .child(
                                                div()
                                                    .flex()
                                                    .items_center()
                                                    .justify_between()
                                                    .text_sm()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(rgb(ui::tokens::TEXT))
                                                    .child("Chọn tuần")
                                                    .child(command_button(
                                                        if self.busy {
                                                            "Đang tải..."
                                                        } else {
                                                            "Tải lại"
                                                        },
                                                        self.busy,
                                                        ButtonAction::ReloadSchedule,
                                                        cx,
                                                    )),
                                            )
                                            .when(!self.status.is_empty() && !self.busy, |panel| {
                                                panel.child(status_banner(&self.status, false))
                                            })
                                            .when(self.weeks.is_empty(), |panel| {
                                                panel.child(empty_message(
                                                    "Chưa có dữ liệu lịch trực.",
                                                ))
                                            })
                                            .when(!self.weeks.is_empty(), |panel| {
                                                panel.child(selector_surface(
                                                    Select::new(&self.week_select)
                                                        .with_size(Size::Large)
                                                        .w_full()
                                                        .placeholder("Chọn tuần")
                                                        .menu_width(px(260.0))
                                                        .appearance(false)
                                                        .accessibility_label("Tuần trực"),
                                                    self.week_select
                                                        .read(cx)
                                                        .focus_handle(cx)
                                                        .is_focused(window),
                                                ))
                                            })
                                            .when_some(selected_week, |panel, week| {
                                                panel.child(
                                                    div()
                                                        .flex()
                                                        .flex_col()
                                                        .gap_1()
                                                        .rounded_xl()
                                                        .bg(rgb(ui::tokens::PAGE))
                                                        .px_4()
                                                        .py_3()
                                                        .child(
                                                            div()
                                                                .text_xs()
                                                                .font_weight(FontWeight::MEDIUM)
                                                                .text_color(rgb(
                                                                    ui::tokens::TEXT_MUTED,
                                                                ))
                                                                .child("Tuần hiện tại"),
                                                        )
                                                        .child(
                                                            div()
                                                                .text_sm()
                                                                .font_weight(FontWeight::SEMIBOLD)
                                                                .text_color(rgb(ui::tokens::TEXT))
                                                                .child(format!(
                                                                    "Tuần {}",
                                                                    week.week_number
                                                                )),
                                                        )
                                                        .child(
                                                            div()
                                                                .text_sm()
                                                                .text_color(rgb(
                                                                    ui::tokens::TEXT_MUTED,
                                                                ))
                                                                .child(format!(
                                                                    "{} đến {}",
                                                                    format_date_vn(
                                                                        &week.start_date
                                                                    ),
                                                                    format_date_vn(&week.end_date)
                                                                )),
                                                        ),
                                                )
                                            }),
                                    ),
                            )
                            .child(
                                div()
                                    .flex_1()
                                    .min_w(px(0.0))
                                    .flex()
                                    .flex_col()
                                    .gap_4()
                                    .when(!self.status.is_empty(), |panel| {
                                        panel.child(status_banner(&self.status, self.busy))
                                    })
                                    .when(selected_week.is_none(), |panel| {
                                        panel.child(empty_message("Chưa có dữ liệu lịch trực."))
                                    })
                                    .when(selected_week.is_some(), |panel| {
                                        panel.child(div().flex().gap_4().children([
                                            grade_column(
                                                "Khối 10",
                                                grade_10,
                                                rgb(ui::tokens::BLUE_SOFT),
                                                rgb(ui::tokens::BLUE_TEXT),
                                            ),
                                            grade_column(
                                                "Khối 11",
                                                grade_11,
                                                rgb(ui::tokens::GREEN_SOFT),
                                                rgb(ui::tokens::GREEN_TEXT),
                                            ),
                                            grade_column(
                                                "Khối 12",
                                                grade_12,
                                                rgb(ui::tokens::AMBER_SOFT),
                                                rgb(ui::tokens::AMBER_TEXT),
                                            ),
                                        ]))
                                    }),
                            ),
                    ),
            )
            .into_any_element()
    }
}

impl Render for DesktopApp {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        match self.screen {
            Screen::Loading => div()
                .size_full()
                .flex()
                .flex_col()
                .bg(rgb(ui::tokens::PAGE))
                .child(self.render_header(cx))
                .child(
                    div()
                        .flex_1()
                        .flex()
                        .flex_col()
                        .items_center()
                        .justify_center()
                        .gap_3()
                        .text_color(rgb(ui::tokens::TEXT_MUTED))
                        .child(
                            Spinner::new()
                                .with_size(Size::Large)
                                .color(rgb(ui::tokens::PRIMARY).into()),
                        )
                        .child(self.status.clone()),
                )
                .into_any_element(),
            Screen::Landing => self.render_landing(cx),
            Screen::Login => self.render_login(window, cx),
            Screen::ChangePassword => self.render_password_change(window, cx),
            Screen::ChangePin => self.render_pin_change(window, cx),
            Screen::DutyDashboard => codo_dashboard::render(self, cx),
            Screen::DutyDetail => self.render_duty_detail(cx),
            Screen::Schedule => self.render_schedule(window, cx),
        }
    }
}

fn role_button(role: LoginRole, selected: bool, cx: &mut Context<DesktopApp>) -> AnyElement {
    let entity = cx.entity();
    Button::new(format!("role-{}", role.as_str()))
        .label(role.label())
        .w(px(218.0))
        .h(px(ui::tokens::INPUT_HEIGHT))
        .rounded_xl()
        .border_1()
        .border_color(if selected {
            rgb(ui::tokens::PRIMARY)
        } else {
            rgb(ui::tokens::BORDER)
        })
        .bg(if selected {
            rgb(ui::tokens::PRIMARY_SOFT)
        } else {
            rgb(ui::tokens::SURFACE)
        })
        .text_base()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(if selected {
            rgb(ui::tokens::PRIMARY)
        } else {
            rgb(ui::tokens::TEXT_SECONDARY)
        })
        .toggled(selected)
        .on_click(move |_, window, app| {
            entity.update(app, |this, cx| this.choose_role(role, window, cx));
        })
        .into_any_element()
}

fn duty_attention_rows(
    operations: &[DutyOperation],
    active_generation: Option<&DutyGenerationEnvelope>,
) -> Vec<(DutyOperation, Option<uuid::Uuid>)> {
    let mut ordered = operations.to_vec();
    ordered.sort_by(|left, right| {
        let sequence_order = match (left.sequence, right.sequence) {
            (Some(left_sequence), Some(right_sequence)) => left_sequence.cmp(&right_sequence),
            _ => std::cmp::Ordering::Equal,
        };
        sequence_order.then_with(|| left.created_at.cmp(&right.created_at))
    });

    let mut blockers = HashMap::new();
    let mut attention = Vec::new();
    for operation in ordered {
        if matches!(
            operation.status,
            DutyQueueStatus::Completed | DutyQueueStatus::Cancelled
        ) {
            continue;
        }
        if let Some(blocked_by) = blockers.get(&operation.client_id).copied() {
            attention.push((operation, Some(blocked_by)));
            continue;
        }
        let needs_attention = matches!(
            operation.status,
            DutyQueueStatus::Syncing
                | DutyQueueStatus::Failed
                | DutyQueueStatus::Unknown
                | DutyQueueStatus::Quarantined
        ) || matches!(
            operation.failure_disposition,
            Some(
                DutyFailureDisposition::Unknown
                    | DutyFailureDisposition::Quarantined
                    | DutyFailureDisposition::Paused
            )
        ) || matches!(
            operation.generation_disposition(active_generation),
            DutyGenerationDisposition::Stale
                | DutyGenerationDisposition::Unknown
                | DutyGenerationDisposition::Quarantined
        );
        blockers.insert(operation.client_id, operation.id);
        if needs_attention {
            attention.push((operation, None));
        }
    }
    attention
}

fn duty_status_label(status: DutyQueueStatus) -> &'static str {
    match status {
        DutyQueueStatus::Pending => "Đang chờ",
        DutyQueueStatus::Syncing => "Đang đồng bộ",
        DutyQueueStatus::Completed => "Hoàn tất",
        DutyQueueStatus::Failed => "Thất bại",
        DutyQueueStatus::Cancelled => "Đã hủy",
        DutyQueueStatus::Unknown => "Chưa rõ kết quả",
        DutyQueueStatus::Quarantined => "Cách ly",
    }
}

fn status_badge(label: impl Into<String>, foreground: u32, background: u32) -> AnyElement {
    div()
        .rounded_full()
        .bg(rgb(background))
        .px_3()
        .py_1()
        .text_xs()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(foreground))
        .child(label.into())
        .into_any_element()
}

fn score_card(label: &'static str, score: f64, color: u32) -> AnyElement {
    div()
        .rounded_lg()
        .bg(rgb(ui::tokens::PAGE))
        .p_3()
        .child(
            div()
                .text_xs()
                .text_color(rgb(ui::tokens::TEXT_MUTED))
                .child(label),
        )
        .child(
            div()
                .mt_1()
                .text_sm()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(color))
                .child(format_score(score)),
        )
        .into_any_element()
}

fn section_heading(text: &'static str) -> AnyElement {
    div()
        .text_lg()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(ui::tokens::TEXT))
        .child(text)
        .into_any_element()
}

fn score_metric(label: &'static str, score: f64, color: u32) -> AnyElement {
    div()
        .flex()
        .items_center()
        .gap_1()
        .child(
            div()
                .text_xs()
                .text_color(rgb(ui::tokens::TEXT_MUTED))
                .child(format!("{label}:")),
        )
        .child(
            div()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(color))
                .child(format_score(score)),
        )
        .into_any_element()
}

fn format_score(score: f64) -> String {
    if (score - score.round()).abs() < 0.05 {
        format!("{score:+.0}")
    } else {
        format!("{score:+.1}")
    }
}

fn weekday_label(date: &str) -> &'static str {
    let mut parts = date.split('-').filter_map(|part| part.parse::<i64>().ok());
    let (Some(year), Some(month), Some(day)) = (parts.next(), parts.next(), parts.next()) else {
        return "";
    };
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return "";
    }
    let (year, month) = if month < 3 {
        (year - 1, month + 12)
    } else {
        (year, month)
    };
    let zeller = (day + 13 * (month + 1) / 5 + year + year / 4 - year / 100 + year / 400)
        .rem_euclid(7) as usize;
    [
        "Thứ 7",
        "Chủ nhật",
        "Thứ 2",
        "Thứ 3",
        "Thứ 4",
        "Thứ 5",
        "Thứ 6",
    ][zeller]
}

fn signature_svg(strokes: &[Vec<(f32, f32)>]) -> Option<String> {
    strokes
        .iter()
        .any(|stroke| stroke.len() >= 2)
        .then(|| signature_svg_data(strokes))
}

fn duty_pin_matches(pin: &str, hash: &str) -> bool {
    bcrypt::verify(pin, hash).unwrap_or(false)
}

fn signature_svg_data(strokes: &[Vec<(f32, f32)>]) -> String {
    let points = strokes.iter().flatten().copied().collect::<Vec<_>>();
    if points.is_empty() {
        return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 600 240\"/>".into();
    }
    let min_x = points
        .iter()
        .map(|point| point.0)
        .fold(f32::INFINITY, f32::min);
    let max_x = points
        .iter()
        .map(|point| point.0)
        .fold(f32::NEG_INFINITY, f32::max);
    let min_y = points
        .iter()
        .map(|point| point.1)
        .fold(f32::INFINITY, f32::min);
    let max_y = points
        .iter()
        .map(|point| point.1)
        .fold(f32::NEG_INFINITY, f32::max);
    let width = (max_x - min_x).max(1.0);
    let height = (max_y - min_y).max(1.0);
    let scale = (560.0 / width).min(200.0 / height);
    let offset_x = (600.0 - width * scale) / 2.0;
    let offset_y = (240.0 - height * scale) / 2.0;
    let paths = strokes
        .iter()
        .filter(|stroke| !stroke.is_empty())
        .map(|stroke| {
            let points = stroke
                .iter()
                .enumerate()
                .map(|(index, (x, y))| {
                    let command = if index == 0 { "M" } else { "L" };
                    format!(
                        "{command} {:.1} {:.1}",
                        offset_x + (x - min_x) * scale,
                        offset_y + (y - min_y) * scale
                    )
                })
                .collect::<Vec<_>>()
                .join(" ");
            format!("<path d=\"{points}\"/>")
        })
        .collect::<String>();
    format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"600\" height=\"240\" viewBox=\"0 0 600 240\"><g fill=\"none\" stroke=\"#0f172a\" stroke-width=\"4\" stroke-linecap=\"round\" stroke-linejoin=\"round\">{paths}</g></svg>"
    )
}

fn server_receipt_label(operation: &DutyOperation) -> Option<String> {
    let receipt = operation.server_receipt.as_ref()?;
    ["session_id", "id", "signature_id"]
        .into_iter()
        .find_map(|key| {
            receipt
                .get(key)
                .and_then(serde_json::Value::as_i64)
                .map(|id| format!("{key} {id}"))
        })
}

fn server_session_id(operation: &DutyOperation) -> Option<i64> {
    let receipt = operation.server_receipt.as_ref()?;
    receipt
        .get("session_id")
        .or_else(|| receipt.get("id"))
        .and_then(serde_json::Value::as_i64)
}

fn client_id_for_session(
    operations: &[DutyOperation],
    session_id: i64,
    date: &str,
    duty_class: &str,
) -> Option<uuid::Uuid> {
    operations
        .iter()
        .find(|operation| {
            operation.kind == edp_core::DutyOperationKind::CreateSession
                && (server_session_id(operation) == Some(session_id)
                    || operation
                        .payload
                        .get("date")
                        .and_then(serde_json::Value::as_str)
                        == Some(date)
                        && operation
                            .payload
                            .get("duty_class")
                            .and_then(serde_json::Value::as_str)
                            == Some(duty_class))
        })
        .map(|operation| operation.client_id)
}

fn chrono_free_timestamp() -> String {
    let millis = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    format!("{millis:020}")
}

struct NewDutyOperation<'a> {
    client_id: uuid::Uuid,
    owner_class: &'a str,
    generation: DutyGenerationEnvelope,
    kind: edp_core::DutyOperationKind,
    payload: serde_json::Value,
    attachment_ids: Vec<uuid::Uuid>,
    sequence: u64,
    created_at: &'a str,
}

fn new_duty_operation(input: NewDutyOperation<'_>) -> DutyOperation {
    DutyOperation {
        id: uuid::Uuid::new_v4(),
        client_id: input.client_id,
        owner_class: input.owner_class.to_owned(),
        generation: Some(input.generation),
        kind: input.kind,
        sequence: Some(input.sequence),
        created_at: input.created_at.to_owned(),
        payload: input.payload,
        attachment_ids: input.attachment_ids,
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

fn duty_kind_label(kind: edp_core::DutyOperationKind) -> &'static str {
    match kind {
        edp_core::DutyOperationKind::CreateSession => "Tạo Phiếu trực",
        edp_core::DutyOperationKind::AddViolation => "Thêm vi phạm",
        edp_core::DutyOperationKind::UpdateViolation => "Sửa vi phạm",
        edp_core::DutyOperationKind::DeleteViolation => "Xóa vi phạm",
        edp_core::DutyOperationKind::UploadEvidence => "Thêm ảnh minh chứng",
        edp_core::DutyOperationKind::DeleteEvidence => "Xóa ảnh minh chứng",
        edp_core::DutyOperationKind::Sign => "Ký xác nhận",
    }
}

fn generation_label(disposition: DutyGenerationDisposition) -> &'static str {
    match disposition {
        DutyGenerationDisposition::Current => "đã đối chiếu",
        DutyGenerationDisposition::Stale => "cũ",
        DutyGenerationDisposition::Unknown => "chưa rõ",
        DutyGenerationDisposition::Quarantined => "cách ly",
    }
}

fn mask_capability(capability: &str) -> String {
    let prefix: String = capability.chars().take(8).collect();
    if capability.chars().count() <= 8 {
        "đã lưu".into()
    } else {
        format!("{prefix}…")
    }
}

fn nav_button(
    label: &'static str,
    active: bool,
    action: ButtonAction,
    cx: &mut Context<DesktopApp>,
) -> AnyElement {
    let entity = cx.entity();
    Button::new(format!("navigation-{label}"))
        .label(label)
        .h(px(36.0))
        .px_4()
        .rounded_full()
        .when(active, |button| {
            button
                .primary()
                .bg(rgb(ui::tokens::PRIMARY))
                .text_color(rgb(ui::tokens::SURFACE))
        })
        .when(!active, |button| {
            button.ghost().text_color(rgb(ui::tokens::TEXT_SECONDARY))
        })
        .on_click(move |_, window, app| {
            entity.update(app, |this, cx| handle_button(this, action, window, cx));
        })
        .into_any_element()
}

fn handle_button(
    this: &mut DesktopApp,
    action: ButtonAction,
    window: &mut Window,
    cx: &mut Context<DesktopApp>,
) {
    match action {
        ButtonAction::Landing => this.navigate(Screen::Landing, window, cx),
        ButtonAction::Dashboard => this.navigate(Screen::DutyDashboard, window, cx),
        ButtonAction::BackToDashboard => this.navigate(Screen::DutyDashboard, window, cx),
        ButtonAction::Schedule => this.navigate(Screen::Schedule, window, cx),
        ButtonAction::LoginScreen => this.navigate(Screen::Login, window, cx),
        ButtonAction::Login => this.login(window, cx),
        ButtonAction::RetryConnection => this.retry_connection(cx),
        ButtonAction::ChangePassword => this.change_password(cx),
        ButtonAction::ChangePin => this.change_pin(cx),
        ButtonAction::ReloadSchedule => this.load_schedule(cx),
        ButtonAction::QueueViolation => {
            this.queue_violation_from_form(edp_core::DutyOperationKind::AddViolation, cx)
        }
        ButtonAction::UpdateViolation => {
            this.queue_violation_from_form(edp_core::DutyOperationKind::UpdateViolation, cx)
        }
        ButtonAction::QueueSign => {
            if this.queue_signature(cx) {
                this.duty_sign_modal_open = false;
            }
        }
        ButtonAction::ClearSignature => {
            this.signature_strokes.clear();
            this.signature_drawing = false;
            this.duty_signature_pin
                .update(cx, |input, cx| input.set_value("", window, cx));
            cx.notify();
        }
        ButtonAction::CancelViolationEdit => {
            this.duty_selected_violation = None;
            this.duty_rule_id
                .update(cx, |input, cx| input.set_value("", window, cx));
            this.duty_quantity
                .update(cx, |input, cx| input.set_value("1", window, cx));
            this.duty_note
                .update(cx, |input, cx| input.set_value("", window, cx));
            cx.notify();
        }
        ButtonAction::QueueEvidence => {
            this.queue_file_operation(edp_core::DutyOperationKind::UploadEvidence, cx);
            this.duty_evidence_modal_open = false;
        }
        ButtonAction::ReloadDutyDetail => {
            if let Some(session_id) = this.duty_selected_session {
                this.load_duty_detail(session_id, cx);
            }
        }
        ButtonAction::CloseRuleSelector => {
            this.duty_rule_selector_open = false;
            cx.notify();
        }
        ButtonAction::OpenEvidenceModal => {
            this.duty_evidence_modal_open = true;
            cx.notify();
        }
        ButtonAction::CloseEvidenceModal => {
            this.duty_evidence_modal_open = false;
            cx.notify();
        }
        ButtonAction::BrowseEvidence => {
            if let Some(path) = rfd::FileDialog::new()
                .add_filter("Ảnh minh chứng", &["jpg", "jpeg", "png", "webp"])
                .pick_file()
            {
                this.duty_file_path.update(cx, |input, cx| {
                    input.set_value(path.to_string_lossy().into_owned(), window, cx)
                });
                cx.notify();
            }
        }
        ButtonAction::OpenSignModal => {
            this.duty_sign_modal_open = true;
            cx.notify();
        }
        ButtonAction::CloseSignModal => {
            this.duty_sign_modal_open = false;
            cx.notify();
        }
        ButtonAction::ConfirmDeleteEvidence => {
            if let Some(image_id) = this.pending_evidence_delete.take() {
                this.queue_duty_operation(
                    edp_core::DutyOperationKind::DeleteEvidence,
                    serde_json::json!({"image_id": image_id}),
                    Vec::new(),
                    cx,
                );
            }
        }
        ButtonAction::CancelDeleteEvidence => {
            this.pending_evidence_delete = None;
            cx.notify();
        }
        ButtonAction::ReconcileDuty => this.reconcile_duty(cx),
        ButtonAction::SyncDutyQueue => this.sync_duty_queue(cx),
        ButtonAction::ConfirmDiscardDuty => this.discard_quarantined_duty(cx),
        ButtonAction::CancelDiscardDuty => {
            this.pending_discard = None;
            cx.notify();
        }
        ButtonAction::Logout => this.logout(cx),
    }
}

fn password_visibility_button(visible: bool, cx: &mut Context<DesktopApp>) -> AnyElement {
    let entity = cx.entity();
    Button::new("password-visibility")
        .label(if visible { "Ẩn" } else { "Hiện" })
        .text()
        .xsmall()
        .text_color(rgb(ui::tokens::TEXT_MUTED))
        .on_click(move |_, window, app| {
            entity.update(app, |this, cx| this.toggle_password(window, cx));
        })
        .into_any_element()
}

fn assignments_for_grade(week: &ScheduleWeek, grade: u8) -> Vec<Assignment> {
    let mut assignments: Vec<_> = week
        .assignments
        .iter()
        .filter(|assignment| grade_for_class(&assignment.red_class) == Some(grade))
        .cloned()
        .collect();
    assignments.sort_by_key(|assignment| class_number(&assignment.red_class));
    assignments
}

fn class_number(name: &str) -> u16 {
    name.split_once('A')
        .and_then(|(_, number)| number.parse().ok())
        .unwrap_or(0)
}

fn grade_for_class(name: &str) -> Option<u8> {
    let digits: String = name.chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

fn format_date_vn(date: &str) -> String {
    let mut parts = date.split('-');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(year), Some(month), Some(day)) => format!("{day}/{month}/{year}"),
        _ => date.to_owned(),
    }
}

fn week_option_label(week: &ScheduleWeek) -> String {
    format!(
        "Tuần {} ({} - {})",
        week.week_number,
        format_date_vn(&week.start_date),
        format_date_vn(&week.end_date)
    )
}

fn command_button(
    label: &'static str,
    disabled: bool,
    action: ButtonAction,
    cx: &mut Context<DesktopApp>,
) -> AnyElement {
    let entity = cx.entity();
    let primary = !matches!(action, ButtonAction::Logout);
    let pin_action = matches!(action, ButtonAction::ChangePin);
    let full_width = action == ButtonAction::Login;
    let stretched = matches!(
        action,
        ButtonAction::Login
            | ButtonAction::RetryConnection
            | ButtonAction::ChangePassword
            | ButtonAction::ChangePin
    );
    Button::new(format!("button-{action:?}"))
        .label(label)
        .when(primary && !pin_action, |button| {
            button
                .primary()
                .when(stretched, |button| button.w_full())
                .h(px(if full_width {
                    ui::tokens::INPUT_HEIGHT
                } else {
                    44.0
                }))
                .rounded_xl()
                .bg(rgb(ui::tokens::PRIMARY))
                .text_color(rgb(ui::tokens::SURFACE))
        })
        .when(pin_action, |button| {
            button
                .warning()
                .w_full()
                .h(px(44.0))
                .rounded_xl()
                .bg(rgb(ui::tokens::PIN_PRIMARY))
                .text_color(rgb(ui::tokens::SURFACE))
        })
        .when(!primary, |button| {
            button
                .secondary()
                .h(px(44.0))
                .rounded_xl()
                .border_1()
                .border_color(rgb(ui::tokens::BORDER))
                .bg(rgb(ui::tokens::SURFACE))
                .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                .rounded_full()
        })
        .disabled(disabled)
        .loading(disabled)
        .on_click(move |_, window, app| {
            entity.update(app, |this, cx| handle_button(this, action, window, cx));
        })
        .into_any_element()
}

fn error_message(error: ApiError) -> String {
    match error {
        ApiError::Server { message, .. } => message,
        other => format!("Không kết nối được EDP: {other}"),
    }
}

fn desktop_config_dir() -> Result<PathBuf, String> {
    #[cfg(windows)]
    let root = std::env::var_os("APPDATA")
        .or_else(|| std::env::var_os("LOCALAPPDATA"))
        .map(PathBuf::from)
        .ok_or_else(|| "APPDATA and LOCALAPPDATA are not set".to_owned())?;

    #[cfg(not(windows))]
    let root = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .ok_or_else(|| "XDG_CONFIG_HOME and HOME are not set".to_owned())?;

    Ok(root.join("edp-desktop"))
}

fn load_or_create_installation_id(config_dir: &std::path::Path) -> Result<String, String> {
    let path = config_dir.join("installation-id");
    match fs::read_to_string(&path) {
        Ok(value) => {
            let value = value.trim();
            uuid::Uuid::parse_str(value).map_err(|error| error.to_string())?;
            return Ok(value.to_owned());
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.to_string()),
    }

    fs::create_dir_all(config_dir).map_err(|error| error.to_string())?;
    let installation_id = uuid::Uuid::new_v4().to_string();
    let temporary = config_dir.join(format!("installation-id.{}.tmp", uuid::Uuid::new_v4()));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|error| error.to_string())?;
    file.write_all(installation_id.as_bytes())
        .and_then(|()| file.sync_all())
        .map_err(|error| error.to_string())?;
    match fs::hard_link(&temporary, &path) {
        Ok(()) => {
            let _ = fs::remove_file(temporary);
            Ok(installation_id)
        }
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
            let _ = fs::remove_file(temporary);
            let value = fs::read_to_string(path).map_err(|error| error.to_string())?;
            let value = value.trim();
            uuid::Uuid::parse_str(value).map_err(|error| error.to_string())?;
            Ok(value.to_owned())
        }
        Err(error) => {
            let _ = fs::remove_file(temporary);
            Err(error.to_string())
        }
    }
}

fn load_pin_attempts(path: &std::path::Path) -> HashMap<String, (u8, u128)> {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_pin_attempts(
    path: &std::path::Path,
    attempts: &HashMap<String, (u8, u128)>,
) -> Result<(), String> {
    let bytes = serde_json::to_vec(attempts).map_err(|error| error.to_string())?;
    fs::write(path, bytes).map_err(|error| error.to_string())
}

fn main() {
    let base_url =
        std::env::var("EDP_API_BASE_URL").unwrap_or_else(|_| "http://127.0.0.1:3000/api".into());
    #[cfg(windows)]
    let sessions: Arc<dyn SessionStore> = Arc::new(DesktopSessionStore);
    #[cfg(not(windows))]
    let sessions: Arc<dyn SessionStore> = Arc::new(MemorySessionStore::default());
    let config_dir = desktop_config_dir().expect("desktop config directory is unavailable");
    let installation_id = load_or_create_installation_id(&config_dir)
        .expect("could not load or create desktop installation ID");
    let duty_store = FileDutyOperationStore::new(config_dir.join("duty-operations.json"));
    let pin_state_path = config_dir.join("duty-pin-attempts.json");
    let api = ApiClient::new(&base_url, sessions)
        .expect("EDP_API_BASE_URL must be an HTTP(S) URL")
        .with_duty_attachment_store(Arc::new(duty_store.clone()));
    application()
        .with_assets(ui::DesktopAssets)
        .run(move |cx: &mut App| {
            gpui_component::init(cx);
            ui::install_theme(cx);
            let bounds = Bounds::centered(
                None,
                size(px(ui::tokens::WINDOW_WIDTH), px(ui::tokens::WINDOW_HEIGHT)),
                cx,
            );
            let api = api.clone();
            let installation_id = installation_id.clone();
            let duty_store = duty_store.clone();
            let pin_state_path = pin_state_path.clone();
            cx.open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(bounds)),
                    titlebar: Some(gpui::TitlebarOptions {
                        title: Some("EduDiscipline Platform".into()),
                        ..Default::default()
                    }),
                    ..Default::default()
                },
                move |window, cx| {
                    let view = cx.new(|cx| {
                        DesktopApp::new(
                            api,
                            installation_id,
                            duty_store,
                            pin_state_path,
                            window,
                            cx,
                        )
                    });
                    view.update(cx, |view, cx| view.restore_session(cx));
                    view
                },
            )
            .detach_and_log_err(cx);
            cx.activate(true);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signature_svg_is_empty_without_a_drawn_stroke_and_preserves_points() {
        assert!(signature_svg(&[vec![(10.0, 12.0)]]).is_none());
        let svg = signature_svg(&[vec![(10.0, 12.0), (20.0, 22.0)]])
            .expect("two points should make a signature");
        assert!(svg.contains("viewBox=\"0 0 600 240\""));
        assert!(svg.contains("<path d=\"M 200.0 20.0 L 400.0 220.0\"/>"));
    }

    #[test]
    fn duty_pin_matches_bootstrap_bcrypt_hash() {
        let hash = bcrypt::hash("123456", 4).unwrap();
        assert!(duty_pin_matches("123456", &hash));
        assert!(!duty_pin_matches("123455", &hash));
    }

    #[test]
    fn pin_attempt_state_persists_per_duty_class() {
        let path =
            std::env::temp_dir().join(format!("edp-pin-state-{}.json", uuid::Uuid::new_v4()));
        let attempts = HashMap::from([("11A2".to_owned(), (3, 1234))]);

        save_pin_attempts(&path, &attempts).unwrap();

        assert_eq!(load_pin_attempts(&path), attempts);
        let _ = fs::remove_file(path);
    }

    #[test]
    fn assignments_follow_web_class_number_order_within_a_grade() {
        let week = ScheduleWeek {
            id: 1,
            week_number: 1,
            start_date: String::new(),
            end_date: String::new(),
            assignments: vec![
                Assignment {
                    red_class: "10A10".into(),
                    duty_class: "11A1".into(),
                },
                Assignment {
                    red_class: "11A2".into(),
                    duty_class: "12A1".into(),
                },
                Assignment {
                    red_class: "10A2".into(),
                    duty_class: "11A3".into(),
                },
            ],
        };

        let classes: Vec<_> = assignments_for_grade(&week, 10)
            .into_iter()
            .map(|assignment| assignment.red_class)
            .collect();
        assert_eq!(classes, ["10A2", "10A10"]);
    }

    #[test]
    fn installation_id_is_stable_across_loads() {
        let config_dir =
            std::env::temp_dir().join(format!("edp-installation-id-{}", uuid::Uuid::new_v4()));
        let first = load_or_create_installation_id(&config_dir).unwrap();
        let second = load_or_create_installation_id(&config_dir).unwrap();

        assert_eq!(first, second);
        assert!(uuid::Uuid::parse_str(&first).is_ok());
        let _ = fs::remove_dir_all(config_dir);
    }

    #[test]
    fn quarantined_head_is_shown_and_later_session_work_is_marked_blocked() {
        let session_id = uuid::Uuid::new_v4();
        let mut head = queue_operation(session_id, 1, DutyQueueStatus::Quarantined);
        head.generation = None;
        let head_id = head.id;
        let later = queue_operation(session_id, 2, DutyQueueStatus::Pending);

        let rows = duty_attention_rows(&[later.clone(), head.clone()], None);

        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0], (head, None));
        assert_eq!(rows[1], (later, Some(head_id)));
    }

    fn queue_operation(
        client_id: uuid::Uuid,
        sequence: u64,
        status: DutyQueueStatus,
    ) -> DutyOperation {
        DutyOperation {
            id: uuid::Uuid::new_v4(),
            client_id,
            owner_class: "12A1".into(),
            generation: None,
            kind: edp_core::DutyOperationKind::AddViolation,
            sequence: Some(sequence),
            created_at: format!("2026-12-29T00:00:{sequence:02}Z"),
            payload: serde_json::Value::Null,
            attachment_ids: Vec::new(),
            status,
            retry_count: 0,
            next_attempt_at_ms: 0,
            last_error: None,
            server_receipt: None,
            failure_class: None,
            failure_disposition: None,
            completed_at: None,
        }
    }
}
