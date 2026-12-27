use gpui::prelude::FluentBuilder;
use gpui::{AnyElement, FontWeight, IntoElement, ParentElement, Styled, div, img, px, rgb};
use gpui_component::scroll::ScrollableElement as _;

use crate::{Assignment, ui};

pub(super) fn brand_header(
    landing_action: AnyElement,
    schedule_action: AnyElement,
    right: Option<AnyElement>,
) -> AnyElement {
    div()
        .h(px(ui::tokens::NAV_HEIGHT))
        .w_full()
        .flex()
        .items_center()
        .justify_center()
        .border_b_1()
        .border_t_1()
        .border_color(rgb(ui::tokens::BORDER))
        .bg(rgb(ui::tokens::SURFACE))
        .child(
            div()
                .w_full()
                .max_w(px(1152.0))
                .px_6()
                .flex()
                .items_center()
                .gap_4()
                .child(
                    div()
                        .flex()
                        .items_center()
                        .gap_3()
                        .child(
                            div()
                                .w(px(40.0))
                                .h(px(40.0))
                                .flex()
                                .items_center()
                                .justify_center()
                                .rounded_xl()
                                .bg(rgb(ui::tokens::PRIMARY))
                                .shadow_sm()
                                .child(img("edp-logo-white.png").size(px(24.0))),
                        )
                        .child(
                            div()
                                .text_base()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(ui::tokens::TEXT))
                                .child("EduDiscipline Platform"),
                        ),
                )
                .child(landing_action)
                .child(schedule_action)
                .child(
                    div()
                        .ml_auto()
                        .when_some(right, |header, action| header.child(action)),
                ),
        )
        .into_any_element()
}

pub(super) fn surface_card() -> gpui::Div {
    div()
        .flex()
        .flex_col()
        .rounded(px(ui::tokens::CARD_RADIUS))
        .border_1()
        .border_color(rgb(ui::tokens::BORDER))
        .bg(rgb(ui::tokens::SURFACE))
        .shadow_sm()
}

pub(super) fn field(label: &'static str, input: impl IntoElement) -> AnyElement {
    div()
        .flex()
        .flex_col()
        .gap_1()
        .w_full()
        .child(
            div()
                .text_sm()
                .font_weight(FontWeight::MEDIUM)
                .text_color(rgb(ui::tokens::TEXT_SECONDARY))
                .child(label),
        )
        .child(input)
        .into_any_element()
}

pub(super) fn input_surface(input: impl IntoElement, focused: bool) -> AnyElement {
    input_surface_sized(
        input,
        focused,
        ui::tokens::PRIMARY,
        ui::tokens::INPUT_HEIGHT,
        ui::tokens::CONTROL_RADIUS,
    )
}

pub(super) fn selector_surface(input: impl IntoElement, focused: bool) -> AnyElement {
    div()
        .w_full()
        .h(px(ui::tokens::INPUT_HEIGHT))
        .flex()
        .items_center()
        .rounded(px(ui::tokens::CONTROL_RADIUS))
        .border_1()
        .border_color(if focused {
            rgb(ui::tokens::PRIMARY)
        } else {
            rgb(ui::tokens::BORDER)
        })
        .bg(rgb(ui::tokens::SURFACE))
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .h_full()
                .flex()
                .items_center()
                .child(input),
        )
        .into_any_element()
}

pub(super) fn modal_input_surface(
    input: impl IntoElement,
    focused: bool,
    focus_color: u32,
) -> AnyElement {
    input_surface_sized(input, focused, focus_color, 42.0, 12.0)
}

fn input_surface_sized(
    input: impl IntoElement,
    focused: bool,
    focus_color: u32,
    height: f32,
    radius: f32,
) -> AnyElement {
    div()
        .w_full()
        .h(px(height))
        .min_w(px(0.0))
        .flex()
        .flex_1()
        .items_center()
        .rounded(px(radius))
        .border_1()
        .border_color(if focused {
            rgb(focus_color)
        } else {
            rgb(ui::tokens::BORDER)
        })
        .bg(rgb(ui::tokens::SURFACE))
        .px_3()
        .child(
            div()
                .flex_1()
                .min_w(px(0.0))
                .h_full()
                .flex()
                .items_center()
                .child(input),
        )
        .into_any_element()
}

pub(super) fn heading(text: &'static str) -> AnyElement {
    div()
        .text_3xl()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(ui::tokens::TEXT))
        .child(text)
        .into_any_element()
}

pub(super) fn pin_heading() -> AnyElement {
    div()
        .flex()
        .flex_col()
        .gap_2()
        .child(
            div()
                .text_xs()
                .font_weight(FontWeight::SEMIBOLD)
                .text_color(rgb(ui::tokens::AMBER_TEXT))
                .child("BẢO MẬT"),
        )
        .child(dialog_heading("Đổi Mã PIN"))
        .into_any_element()
}

pub(super) fn dialog_heading(text: &'static str) -> AnyElement {
    div()
        .text_xl()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(ui::tokens::TEXT))
        .child(text)
        .into_any_element()
}

pub(super) fn eyebrow(text: &'static str) -> AnyElement {
    div()
        .text_xs()
        .font_weight(FontWeight::SEMIBOLD)
        .text_color(rgb(ui::tokens::BLUE_TEXT))
        .child(text)
        .into_any_element()
}

pub(super) fn empty_message(text: &'static str) -> AnyElement {
    div()
        .w_full()
        .rounded_lg()
        .border_1()
        .border_color(rgb(ui::tokens::BORDER))
        .bg(rgb(ui::tokens::PAGE))
        .px_4()
        .py_4()
        .text_sm()
        .text_color(rgb(ui::tokens::TEXT_MUTED))
        .child(text)
        .into_any_element()
}

pub(super) fn status_banner(text: &str, busy: bool) -> AnyElement {
    let lower = text.to_lowercase();
    let (background, foreground) = if busy {
        (ui::tokens::BLUE_SOFT, ui::tokens::BLUE_TEXT)
    } else if lower.contains("không") || lower.contains("lỗi") || lower.contains("sai") {
        (ui::tokens::ROSE_SOFT, ui::tokens::ROSE_TEXT)
    } else if lower.contains("đã") || lower.contains("thành công") {
        (ui::tokens::GREEN_SOFT, ui::tokens::GREEN_TEXT)
    } else {
        (ui::tokens::AMBER_SOFT, ui::tokens::AMBER_TEXT)
    };

    div()
        .w_full()
        .rounded_xl()
        .bg(rgb(background))
        .px_3()
        .py_2()
        .text_sm()
        .text_color(rgb(foreground))
        .child(text.to_owned())
        .into_any_element()
}

pub(super) fn grade_column(
    title: &'static str,
    assignments: Vec<Assignment>,
    accent_bg: gpui::Rgba,
    accent_text: gpui::Rgba,
) -> AnyElement {
    let count = assignments.len();
    let rows = assignments.into_iter().map(|assignment| {
        div()
            .w_full()
            .flex()
            .items_center()
            .justify_between()
            .gap_2()
            .rounded_lg()
            .border_1()
            .border_color(rgb(ui::tokens::BORDER))
            .bg(rgb(ui::tokens::PAGE))
            .px_3()
            .py_3()
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap_1()
                    .child(
                        div()
                            .text_sm()
                            .font_weight(FontWeight::SEMIBOLD)
                            .text_color(rgb(ui::tokens::TEXT))
                            .child(assignment.red_class),
                    )
                    .child(
                        div()
                            .text_xs()
                            .text_color(rgb(ui::tokens::TEXT_MUTED))
                            .child(format!("Trực lớp {}", assignment.duty_class)),
                    ),
            )
            .child(
                div()
                    .rounded_md()
                    .bg(accent_bg)
                    .px_2()
                    .py_1()
                    .text_xs()
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(accent_text)
                    .child(assignment.duty_class),
            )
            .into_any_element()
    });

    div()
        .flex_1()
        .min_w(px(0.0))
        .flex()
        .flex_col()
        .gap_3()
        .rounded(px(ui::tokens::CARD_RADIUS))
        .border_1()
        .border_color(rgb(ui::tokens::BORDER))
        .bg(rgb(ui::tokens::SURFACE))
        .p_4()
        .shadow_sm()
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .border_b_1()
                .border_color(rgb(ui::tokens::BORDER))
                .pb_3()
                .child(
                    div()
                        .text_sm()
                        .font_weight(FontWeight::BOLD)
                        .text_color(rgb(ui::tokens::TEXT))
                        .child(title),
                )
                .child(
                    div()
                        .text_xs()
                        .text_color(rgb(ui::tokens::TEXT_MUTED))
                        .child(format!("{count} lớp")),
                ),
        )
        .when(count == 0, |panel| {
            panel.child(empty_message("Chưa có lịch cho khối này."))
        })
        .children(rows)
        .into_any_element()
}

pub(super) fn modal_shell(panel: impl IntoElement) -> AnyElement {
    div()
        .size_full()
        .flex()
        .flex_col()
        .bg(rgb(ui::tokens::PAGE))
        .child(brand_header(
            div().into_any_element(),
            div().into_any_element(),
            None,
        ))
        .child(
            div()
                .relative()
                .flex_1()
                .w_full()
                .child(
                    div()
                        .absolute()
                        .size_full()
                        .bg(rgb(ui::tokens::TEXT))
                        .opacity(0.35),
                )
                .child(
                    div()
                        .relative()
                        .size_full()
                        .flex()
                        .items_center()
                        .justify_center()
                        .overflow_y_scrollbar()
                        .p_6()
                        .child(panel),
                ),
        )
        .into_any_element()
}
