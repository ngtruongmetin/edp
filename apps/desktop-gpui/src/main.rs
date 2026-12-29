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
    AnyElement, App, Bounds, Context, Focusable, FontWeight, KeyDownEvent, Render,
    StatefulInteractiveElement, Subscription, Window, WindowBounds, WindowOptions, div, prelude::*,
    px, rgb, size,
};
use gpui_component::button::{Button, ButtonVariants};
use gpui_component::input::{Input, InputContentType, InputEvent, InputState, MoveDown};
use gpui_component::list::{ListDelegate, ListEvent, ListItem, ListState};
use gpui_component::searchable_list::SearchableVec;
use gpui_component::select::{Select, SelectEvent, SelectState};
use gpui_component::spinner::Spinner;
use gpui_component::{Disableable, IndexPath, Sizable, Size, scroll::ScrollableElement as _};
use gpui_platform::application;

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
    Schedule,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ButtonAction {
    Landing,
    Schedule,
    LoginScreen,
    Login,
    RetryConnection,
    ChangePassword,
    ChangePin,
    ReloadSchedule,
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
    installation_id: String,
    duty_store: FileDutyOperationStore,
    duty_operations: Vec<DutyOperation>,
    duty_generation: Option<DutyGenerationEnvelope>,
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
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let class_query = cx.new(|cx| InputState::new(window, cx).placeholder("Chọn lớp"));
        let class_list =
            cx.new(|cx| ListState::new(ClassListDelegate::new(class_query.clone()), window, cx));
        let week_select = cx
            .new(|cx| SelectState::new(SearchableVec::new(Vec::<String>::new()), None, window, cx));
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
            installation_id,
            duty_store,
            duty_operations: Vec::new(),
            duty_generation: None,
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
                            view.screen = Screen::Landing;
                            view.status.clear();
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
                            view.screen = Screen::Schedule;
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
                    let generation = DutyGenerationEnvelope {
                        school_year_id: bootstrap.school_year_id,
                        generation: bootstrap.generation,
                        generation_capability: bootstrap.generation_capability,
                        installation_id: bootstrap.installation_id,
                    };
                    Ok::<_, ApiError>((generation, outcome, operations))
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
                        view.duty_sync_status = match duty_status {
                            Some(Ok((generation, outcome, operations))) => {
                                view.duty_generation = Some(generation.clone());
                                view.duty_operations = operations;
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
                let operations = store
                    .load_operations()
                    .await
                    .map_err(ApiError::Runtime)?;
                let generation = DutyGenerationEnvelope {
                    school_year_id: bootstrap.school_year_id,
                    generation: bootstrap.generation,
                    generation_capability: bootstrap.generation_capability,
                    installation_id: bootstrap.installation_id,
                };
                Ok::<_, ApiError>((generation, operations))
            }
            .await;
            let _ = this.update(cx, |view, cx| {
                view.busy = false;
                match result {
                    Ok((generation, operations)) => {
                        view.duty_generation = Some(generation.clone());
                        view.duty_operations = operations;
                        view.duty_sync_status = format!(
                            "Đã đối soát · năm học {} · generation {} · capability hiện tại đã được kiểm tra",
                            generation.school_year_id, generation.generation
                        );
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
                        view.duty_sync_status = format!(
                            "Đồng bộ xong · hoàn tất {} · chờ thử lại {} · thất bại {} · cách ly {}",
                            outcome.completed,
                            outcome.retry_scheduled,
                            outcome.permanently_failed,
                            outcome.quarantined
                        );
                    }
                    Err(error) => {
                        view.duty_sync_status = format!("Không đồng bộ được queue: {error}");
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
        let landing_action = nav_button(
            "Trang chủ",
            self.screen == Screen::Landing,
            ButtonAction::Landing,
            cx,
        );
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

    fn render_schedule(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let show_duty_queue = self.user.as_ref().is_some_and(|user| user.role == "co_do");
        let duty_queue_panel = show_duty_queue.then(|| self.render_duty_queue(cx));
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
                            .when_some(duty_queue_panel, |sidebar, queue| sidebar.child(queue))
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

fn duty_kind_label(kind: edp_core::DutyOperationKind) -> &'static str {
    match kind {
        edp_core::DutyOperationKind::CreateSession => "Tạo phiên",
        edp_core::DutyOperationKind::AddViolation => "Thêm vi phạm",
        edp_core::DutyOperationKind::UpdateViolation => "Sửa vi phạm",
        edp_core::DutyOperationKind::DeleteViolation => "Xóa vi phạm",
        edp_core::DutyOperationKind::UploadEvidence => "Tải ảnh minh chứng",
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
        ButtonAction::Schedule => this.navigate(Screen::Schedule, window, cx),
        ButtonAction::LoginScreen => this.navigate(Screen::Login, window, cx),
        ButtonAction::Login => this.login(window, cx),
        ButtonAction::RetryConnection => this.retry_connection(cx),
        ButtonAction::ChangePassword => this.change_password(cx),
        ButtonAction::ChangePin => this.change_pin(cx),
        ButtonAction::ReloadSchedule => this.load_schedule(cx),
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
                    let view =
                        cx.new(|cx| DesktopApp::new(api, installation_id, duty_store, window, cx));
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
            failure_class: None,
            failure_disposition: None,
            completed_at: None,
        }
    }
}
