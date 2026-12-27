use gpui::prelude::FluentBuilder;
use gpui::{AnyElement, FontWeight, IntoElement, ParentElement, Styled, div, img, px, rgb};
use gpui_component::scroll::ScrollableElement as _;

use crate::ui;

pub(super) fn render(
    primary_action: AnyElement,
    schedule_action: AnyElement,
    status: Option<&str>,
) -> AnyElement {
    div()
        .size_full()
        .flex()
        .flex_col()
        .bg(rgb(ui::tokens::PAGE))
        .child(
            div()
                .flex_1()
                .w_full()
                .overflow_y_scrollbar()
                .flex()
                .items_center()
                .justify_center()
                .px_6()
                .py_8()
                .child(
                    div()
                        .w_full()
                        .max_w(px(720.0))
                        .flex()
                        .flex_col()
                        .items_center()
                        .gap_4()
                        .child(
                            img("edp-logo-school.png")
                                .size(px(64.0))
                                .rounded(px(ui::tokens::CONTROL_RADIUS))
                                .border_1()
                                .border_color(rgb(ui::tokens::BORDER))
                                .bg(rgb(ui::tokens::SURFACE)),
                        )
                        .child(
                            div()
                                .text_3xl()
                                .font_weight(FontWeight::SEMIBOLD)
                                .text_color(rgb(ui::tokens::TEXT))
                                .child("EduDiscipline Platform"),
                        )
                        .child(
                            div()
                                .max_w(px(560.0))
                                .text_center()
                                .text_base()
                                .text_color(rgb(ui::tokens::TEXT_MUTED))
                                .child(
                                    "Hệ thống quản lý thi đua cờ đỏ tại Trường THPT Nguyễn Trãi - Bình Dương.",
                                ),
                        )
                        .child(
                            div()
                                .mt_2()
                                .flex()
                                .flex_wrap()
                                .items_center()
                                .justify_center()
                                .gap_3()
                                .child(primary_action)
                                .child(schedule_action),
                        )
                        .when_some(status, |content, message| {
                            content.child(
                                div()
                                    .mt_2()
                                    .rounded(px(ui::tokens::CONTROL_RADIUS))
                                    .bg(rgb(ui::tokens::ROSE_SOFT))
                                    .px_4()
                                    .py_3()
                                    .text_sm()
                                    .text_color(rgb(ui::tokens::ROSE_TEXT))
                                    .child(message.to_owned()),
                            )
                        }),
                ),
        )
        .into_any_element()
}
