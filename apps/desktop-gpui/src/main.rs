use std::sync::Arc;

#[cfg(not(windows))]
use edp_api::MemorySessionStore;
use edp_api::{ApiClient, ApiError, ClassOption, SessionStore, User};
use edp_core::{Assignment, ScheduleWeek};
use gpui::{
    AnyElement, App, Bounds, Context, Focusable, FontWeight, Render, Subscription, Window,
    WindowBounds, WindowOptions, div, prelude::*, px, rgb, size,
};
use gpui_component::button::{Button, ButtonVariants};
use gpui_component::input::{Input, InputContentType, InputState};
use gpui_component::searchable_list::SearchableVec;
use gpui_component::select::{Select, SelectEvent, SelectState};
use gpui_component::spinner::Spinner;
use gpui_component::{Disableable, Sizable, Size, scroll::ScrollableElement as _};
use gpui_platform::application;

mod components;
mod ui;

use components::{
    brand_header, dialog_heading, empty_message, eyebrow, field, grade_column, heading,
    input_surface, modal_input_surface, modal_shell, pin_heading, status_banner, surface_card,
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
    Login,
    ChangePassword,
    ChangePin,
    Schedule,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ButtonAction {
    Login,
    RetryConnection,
    ChangePassword,
    ChangePin,
    ReloadSchedule,
    Logout,
}

struct DesktopApp {
    api: ApiClient,
    screen: Screen,
    role: LoginRole,
    user: Option<User>,
    classes: Vec<ClassOption>,
    selected_class: Option<i64>,
    class_select: gpui::Entity<SelectState<SearchableVec<String>>>,
    class_select_synced: bool,
    _class_select_subscription: Subscription,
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
    busy: bool,
}

enum BootResult {
    Anonymous(Vec<ClassOption>),
    Authenticated(User, bool),
    Error(String),
}

impl DesktopApp {
    fn new(api: ApiClient, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let class_select = cx.new(|cx| {
            SelectState::new(SearchableVec::new(Vec::<String>::new()), None, window, cx)
                .searchable(true)
        });
        let week_select = cx
            .new(|cx| SelectState::new(SearchableVec::new(Vec::<String>::new()), None, window, cx));
        let class_select_subscription = cx.subscribe(&class_select, move |this, _, event, cx| {
            if let SelectEvent::Confirm(Some(class_name)) = event {
                this.selected_class = this
                    .classes
                    .iter()
                    .find(|class| class.name == *class_name)
                    .map(|class| class.id);
                this.status.clear();
                cx.notify();
            }
        });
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
            class_select,
            class_select_synced: false,
            _class_select_subscription: class_select_subscription,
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
                                    view.screen = Screen::Login;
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
                        view.class_select_synced = false;
                        view.screen = Screen::Login;
                        view.status = String::new();
                    }
                    BootResult::Authenticated(user, password_changed) => {
                        view.user = Some(user.clone());
                        if password_changed {
                            view.screen = Screen::Schedule;
                            view.load_schedule(cx);
                        } else {
                            view.screen = Screen::ChangePassword;
                            view.status = "Cần đổi mật khẩu trước khi tiếp tục.".into();
                        }
                    }
                    BootResult::Error(message) => {
                        view.screen = Screen::Login;
                        view.status = message;
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn choose_role(&mut self, role: LoginRole, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || self.role == role {
            return;
        }
        self.role = role;
        self.selected_class = None;
        self.status.clear();
        self.password_visible = false;
        self.class_select
            .update(cx, |select, cx| select.set_selected_index(None, window, cx));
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
                        view.screen = Screen::Schedule;
                        view.status.clear();
                        view.load_schedule(cx);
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
                        view.screen = Screen::Schedule;
                        view.status.clear();
                        view.load_schedule(cx);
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
        cx.spawn(async move |this, cx| {
            let result = api.schedule().await;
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
                    }
                    Err(error) => view.status = error_message(error),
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
                view.class_select_synced = false;
                view.week_select_synced = false;
                match classes_result {
                    Ok(classes) => {
                        view.classes = classes;
                        view.class_select_synced = false;
                    }
                    Err(error) => view.status = format!("Không tải được danh sách lớp: {error}"),
                }
                if let Err(error) = result {
                    view.status = format!("Đã xóa phiên trên thiết bị; backend báo lỗi: {error}");
                } else if view.status.is_empty() || view.status == "Đang đăng xuất..." {
                    view.status.clear();
                }
                view.screen = Screen::Login;
                cx.notify();
            });
        })
        .detach();
    }

    fn render_login(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if !self.class_select_synced {
            let options = self
                .classes
                .iter()
                .map(|class| class.name.clone())
                .collect::<Vec<_>>();
            let selected = self
                .selected_class
                .and_then(|id| self.classes.iter().find(|class| class.id == id))
                .map(|class| class.name.clone());
            self.class_select.update(cx, |select, cx| {
                select.set_items(SearchableVec::new(options), window, cx);
                if let Some(selected) = selected {
                    select.set_selected_value(&selected, window, cx);
                }
            });
            self.class_select_synced = true;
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
            .child(brand_header(false, None))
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
                                    input_surface(
                                        Select::new(&self.class_select)
                                            .with_size(Size::Large)
                                            .w_full()
                                            .search_placeholder("Tìm lớp")
                                            .placeholder("Tìm hoặc chọn lớp")
                                            .menu_max_h(px(240.0))
                                            .highlight_matches(true)
                                            .appearance(false)
                                            .accessibility_label("Lớp"),
                                        self.class_select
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
        let identity = self
            .user
            .as_ref()
            .map(|user| {
                user.class_name
                    .clone()
                    .or(user.username.clone())
                    .unwrap_or_else(|| user.role.clone())
            })
            .unwrap_or_else(|| "EDP".into());
        let grade_10 = selected_week
            .map(|week| assignments_for_grade(week, 10))
            .unwrap_or_default();
        let grade_11 = selected_week
            .map(|week| assignments_for_grade(week, 11))
            .unwrap_or_default();
        let grade_12 = selected_week
            .map(|week| assignments_for_grade(week, 12))
            .unwrap_or_default();
        let user_nav = div()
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
            .into_any_element();

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(rgb(ui::tokens::PAGE))
            .child(brand_header(true, Some(user_nav)))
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
                                            .when(self.weeks.is_empty(), |panel| {
                                                panel.child(empty_message(
                                                    "Chưa có dữ liệu lịch trực.",
                                                ))
                                            })
                                            .when(!self.weeks.is_empty(), |panel| {
                                                panel.child(input_surface(
                                                    Select::new(&self.week_select)
                                                        .with_size(Size::Large)
                                                        .w_full()
                                                        .placeholder("Chọn tuần")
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
                .child(brand_header(false, None))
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
    week.assignments
        .iter()
        .filter(|assignment| grade_for_class(&assignment.red_class) == Some(grade))
        .cloned()
        .collect()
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
        })
        .disabled(disabled)
        .loading(disabled)
        .on_click(move |_, window, app| {
            entity.update(app, |this, cx| match action {
                ButtonAction::Login => this.login(window, cx),
                ButtonAction::RetryConnection => this.retry_connection(cx),
                ButtonAction::ChangePassword => this.change_password(cx),
                ButtonAction::ChangePin => this.change_pin(cx),
                ButtonAction::ReloadSchedule => this.load_schedule(cx),
                ButtonAction::Logout => this.logout(cx),
            });
        })
        .into_any_element()
}

fn error_message(error: ApiError) -> String {
    match error {
        ApiError::Server { message, .. } => message,
        other => format!("Không kết nối được EDP: {other}"),
    }
}

fn main() {
    let base_url =
        std::env::var("EDP_API_BASE_URL").unwrap_or_else(|_| "http://127.0.0.1:3000/api".into());
    #[cfg(windows)]
    let sessions: Arc<dyn SessionStore> = Arc::new(DesktopSessionStore);
    #[cfg(not(windows))]
    let sessions: Arc<dyn SessionStore> = Arc::new(MemorySessionStore::default());
    let api = ApiClient::new(&base_url, sessions).expect("EDP_API_BASE_URL must be an HTTP(S) URL");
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
                    let view = cx.new(|cx| DesktopApp::new(api, window, cx));
                    view.update(cx, |view, cx| view.restore_session(cx));
                    view
                },
            )
            .detach_and_log_err(cx);
            cx.activate(true);
        });
}
