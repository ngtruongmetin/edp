use gpui::prelude::FluentBuilder;
use gpui::{AnyElement, Context, FontWeight, IntoElement, ParentElement, Styled, div, px, rgb};
use gpui_component::Disableable;
use gpui_component::button::{Button, ButtonVariants};
use gpui_component::scroll::ScrollableElement as _;

use crate::components::{empty_message, status_banner, surface_card};
use crate::{DesktopApp, ui};

pub(super) fn render(app: &mut DesktopApp, cx: &mut Context<DesktopApp>) -> AnyElement {
    let class_name = app
        .user
        .as_ref()
        .and_then(|user| user.class_name.as_deref())
        .unwrap_or("--")
        .to_owned();
    let latest_week = app.weeks.first();
    let viewed_week = app
        .weeks
        .iter()
        .find(|week| Some(week.id) == app.selected_week_id)
        .or(latest_week)
        .cloned();
    let duty_class = app
        .duty_week_data
        .as_ref()
        .and_then(|data| data.get("duty_class"))
        .and_then(serde_json::Value::as_str)
        .unwrap_or("--")
        .to_owned();
    let latest_week_label = latest_week.map_or_else(
        || "Đang tải".to_owned(),
        |week| format!("Tuần {}", week.week_number),
    );
    let no_week_data = app.duty_week_data.is_none();
    let no_duty_class = duty_class == "--";
    let (time, date) = vietnam_now();
    let week_controls = app
        .weeks
        .iter()
        .take(2)
        .map(|week| {
            let id = week.id;
            let active = app.selected_week_id == Some(id);
            let label = format!("Tuần {}", week.week_number);
            let entity = cx.entity();
            Button::new(format!("codo-week-{id}"))
                .label(label)
                .h(px(44.0))
                .px_4()
                .rounded_xl()
                .when(active, |button| button.primary())
                .when(!active, |button| button.secondary())
                .on_click(move |_, _, window| {
                    entity.update(window, |app, cx| {
                        app.selected_week_id = Some(id);
                        app.duty_week_data = None;
                        app.load_duty_data(cx);
                        cx.notify();
                    });
                })
                .into_any_element()
        })
        .collect::<Vec<_>>();

    div()
        .size_full()
        .flex()
        .flex_col()
        .bg(rgb(ui::tokens::PAGE))
        .child(app.render_header(cx))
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
                        .max_w(px(560.0))
                        .flex()
                        .flex_col()
                        .gap_4()
                        .when(!app.status.is_empty(), |body| {
                            body.child(status_banner(&app.status, app.busy))
                        })
                        .child(
                            div()
                                .w_full()
                                .flex()
                                .flex_col()
                                .gap_4()
                                .rounded(px(ui::tokens::CARD_RADIUS))
                                .bg(rgb(ui::tokens::PRIMARY))
                                .p_5()
                                .text_color(rgb(ui::tokens::SURFACE))
                                .child(
                                    div()
                                        .text_xs()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child("XIN CHÀO"),
                                )
                                .child(
                                    div()
                                        .text_2xl()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .child(format!("Cờ đỏ lớp {class_name}")),
                                )
                                .child(
                                    div()
                                        .flex()
                                        .items_end()
                                        .justify_between()
                                        .gap_3()
                                        .child(
                                            div()
                                                .flex()
                                                .flex_col()
                                                .gap_1()
                                                .child(
                                                    div()
                                                        .text_3xl()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .child(time),
                                                )
                                                .child(div().text_sm().child(date)),
                                        )
                                        .child(
                                            div()
                                                .rounded_xl()
                                                .bg(rgb(ui::tokens::PRIMARY_HOVER))
                                                .px_4()
                                                .py_3()
                                                .text_right()
                                                .child(
                                                    div()
                                                        .text_xs()
                                                        .child("PHIẾU TUẦN"),
                                                )
                                                .child(
                                                    div()
                                                        .mt_1()
                                                        .text_sm()
                                                        .font_weight(FontWeight::SEMIBOLD)
                                                        .child(latest_week_label),
                                                ),
                                        ),
                                ),
                        )
                        .child(
                            surface_card()
                                .w_full()
                                .p_5()
                                .gap_3()
                                .child(
                                    div()
                                        .text_sm()
                                        .text_color(rgb(ui::tokens::TEXT_MUTED))
                                        .child("Chọn tuần"),
                                )
                                .child(div().flex().gap_2().children(week_controls))
                                .when_some(viewed_week.clone(), |card, week| {
                                    card.child(
                                        div()
                                            .rounded_xl()
                                            .bg(rgb(ui::tokens::PAGE))
                                            .px_4()
                                            .py_3()
                                            .child(
                                                div()
                                                    .text_lg()
                                                    .font_weight(FontWeight::SEMIBOLD)
                                                    .text_color(rgb(ui::tokens::BLUE_TEXT))
                                                    .child(format!("Tuần {}", week.week_number)),
                                            )
                                            .child(
                                                div()
                                                    .mt_1()
                                                    .text_sm()
                                                    .text_color(rgb(ui::tokens::TEXT_MUTED))
                                                    .child(format!(
                                                        "{} - {}",
                                                        week.start_date, week.end_date
                                                    )),
                                            ),
                                    )
                                })
                                .when(viewed_week.is_none(), |card| {
                                    card.child(empty_message("Chưa có dữ liệu tuần."))
                                }),
                        )
                        .child(
                            surface_card()
                                .w_full()
                                .p_5()
                                .gap_2()
                                .child(
                                    div()
                                        .text_sm()
                                        .text_color(rgb(ui::tokens::TEXT_MUTED))
                                        .child("Lớp trực"),
                                )
                                .child(
                                    div()
                                        .text_3xl()
                                        .font_weight(FontWeight::SEMIBOLD)
                                        .text_color(rgb(ui::tokens::BLUE_TEXT))
                                        .child(duty_class.clone()),
                                )
                                .when(no_duty_class, |card| {
                                    card.child(
                                        div()
                                            .text_xs()
                                            .text_color(rgb(ui::tokens::TEXT_MUTED))
                                            .child("Chưa có lịch trực cho lớp bạn trong tuần đang xem."),
                                    )
                                }),
                        )
                        .child(
                            Button::new("codo-start-duty")
                                .label(if app.busy {
                                    "Đang tạo Phiếu trực..."
                                } else {
                                    "Bắt đầu trực"
                                })
                                .w_full()
                                .h(px(52.0))
                                .rounded_xl()
                                .primary()
                                .disabled(app.busy || no_duty_class)
                                .on_click({
                                    let entity = cx.entity();
                                    move |_, _, window| {
                                        entity.update(window, |app, cx| app.start_duty(cx));
                                    }
                                }),
                        )
                        .when(no_week_data, |body| {
                            body.child(empty_message("Đang tải Phiếu trực trong tuần..."))
                        })
                        .child(app.render_duty_dashboard(cx))
                ),
        )
        .into_any_element()
}

fn vietnam_now() -> (String, String) {
    let seconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs().saturating_add(7 * 60 * 60))
        .unwrap_or_default();
    let day_seconds = seconds % 86_400;
    let days = (seconds / 86_400) as i64;
    let (year, month, day) = civil_from_days(days);
    (
        format!(
            "{:02}:{:02}:{:02}",
            day_seconds / 3600,
            (day_seconds / 60) % 60,
            day_seconds % 60
        ),
        format!("{day:02}/{month:02}/{year}"),
    )
}

pub(super) fn today_iso() -> String {
    let (_, date) = vietnam_now();
    let mut parts = date.split('/');
    let day = parts.next().unwrap_or("01");
    let month = parts.next().unwrap_or("01");
    let year = parts.next().unwrap_or("1970");
    format!("{year}-{month}-{day}")
}

fn civil_from_days(days_since_epoch: i64) -> (i64, i64, i64) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let day_of_era = z - era * 146_097;
    let year_of_era =
        (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let month_prime = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * month_prime + 2) / 5 + 1;
    let month = month_prime + if month_prime < 10 { 3 } else { -9 };
    (year + i64::from(month <= 2), month, day)
}
