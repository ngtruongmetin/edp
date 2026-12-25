use std::sync::Arc;

#[cfg(not(windows))]
use edp_api::MemorySessionStore;
use edp_api::{ApiClient, SessionStore};
use edp_core::ScheduleWeek;
use gpui::{
    App, Bounds, Context, FontWeight, Render, Window, WindowBounds, WindowOptions, div, prelude::*,
    px, rgb, size,
};
use gpui_platform::application;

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

struct ScheduleView {
    api: ApiClient,
    weeks: Vec<ScheduleWeek>,
    status: String,
    loading: bool,
}

impl ScheduleView {
    fn load(&mut self, cx: &mut Context<Self>) {
        if self.loading {
            return;
        }
        self.loading = true;
        self.status = "Đang tải lịch trực...".into();
        cx.notify();

        let api = self.api.clone();
        cx.spawn(async move |this, cx| {
            let result = api.schedule().await;
            let _ = this.update(cx, |view, cx| {
                view.loading = false;
                match result {
                    Ok(weeks) => {
                        view.status = format!("Đã tải {} tuần", weeks.len());
                        view.weeks = weeks;
                    }
                    Err(error) => {
                        view.status = format!("Không tải được dữ liệu: {error}");
                    }
                }
                cx.notify();
            });
        })
        .detach();
    }
}

impl Render for ScheduleView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let weeks = self.weeks.iter().map(|week| {
            let assignments = week.assignments.iter().map(|assignment| {
                div()
                    .flex()
                    .justify_between()
                    .border_b_1()
                    .border_color(rgb(0xe2e8f0))
                    .py_2()
                    .child(
                        div()
                            .text_color(rgb(0x0f172a))
                            .child(assignment.red_class.clone()),
                    )
                    .child(
                        div()
                            .text_color(rgb(0x475569))
                            .child(format!("Trực lớp {}", assignment.duty_class)),
                    )
            });

            div()
                .w_full()
                .border_1()
                .border_color(rgb(0xdbe3ed))
                .rounded_md()
                .bg(rgb(0xffffff))
                .p_4()
                .child(
                    div()
                        .font_weight(FontWeight::BOLD)
                        .text_color(rgb(0x0f172a))
                        .child(format!(
                            "Tuần {}  ·  {} đến {}",
                            week.week_number, week.start_date, week.end_date
                        )),
                )
                .children(assignments)
        });

        div()
            .size_full()
            .flex()
            .flex_col()
            .gap_4()
            .bg(rgb(0xf1f5f9))
            .p_6()
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .child(
                        div()
                            .flex()
                            .flex_col()
                            .gap_1()
                            .child(
                                div()
                                    .text_2xl()
                                    .font_weight(FontWeight::BOLD)
                                    .text_color(rgb(0x0f172a))
                                    .child("EDP Desktop"),
                            )
                            .child(
                                div()
                                    .text_sm()
                                    .text_color(rgb(0x475569))
                                    .child("Lịch trực từ backend EDP"),
                            ),
                    )
                    .child(
                        div()
                            .id("refresh-schedule")
                            .px_4()
                            .py_2()
                            .rounded_md()
                            .bg(rgb(if self.loading { 0x94a3b8 } else { 0x1769aa }))
                            .text_color(rgb(0xffffff))
                            .cursor_pointer()
                            .on_click(cx.listener(|this, _, _, cx| this.load(cx)))
                            .child(if self.loading {
                                "Đang tải"
                            } else {
                                "Tải lại lịch"
                            }),
                    ),
            )
            .child(
                div()
                    .text_sm()
                    .text_color(rgb(0x475569))
                    .child(self.status.clone()),
            )
            .children(weeks)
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

    application().run(move |cx: &mut App| {
        let bounds = Bounds::centered(None, size(px(900.0), px(680.0)), cx);
        let api = api.clone();
        cx.open_window(
            WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(bounds)),
                titlebar: Some(gpui::TitlebarOptions {
                    title: Some("EDP Desktop".into()),
                    ..Default::default()
                }),
                ..Default::default()
            },
            |_, cx| {
                let view = cx.new(|_| ScheduleView {
                    api,
                    weeks: Vec::new(),
                    status: "Chưa tải dữ liệu".into(),
                    loading: false,
                });
                view.update(cx, |view, cx| view.load(cx));
                view
            },
        )
        .detach_and_log_err(cx);
        cx.activate(true);
    });
}
