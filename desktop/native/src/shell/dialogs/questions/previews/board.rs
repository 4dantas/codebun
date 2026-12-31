use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::sample::{PreviewItem, Sample};
use super::{due_label, item_control, item_id, person, stage_mark, without_stage};
use crate::design::kit;
use crate::shell::dialogs::questions::frame::RenderContext;

const MIN_COLUMN_WIDTH: Pixels = px(152.);

pub(super) fn render(sample: &Sample, context: &RenderContext) -> impl IntoElement + use<> {
    let stages = sample.stages.iter().map(|stage| Some(stage.as_str()));
    let columns = stages.chain(sample.has_items_without_stage().then_some(None));
    div()
        .id("codebun-question-board")
        .overflow_x_scroll()
        .flex()
        .gap(px(10.))
        .children(columns.map(|stage| column(stage, sample, context)))
}

fn column(stage: Option<&str>, sample: &Sample, context: &RenderContext) -> Div {
    let theme = context.theme;
    let items = sample.in_stage(stage);
    div()
        .flex_1()
        .min_w(theme.scale_with_text(MIN_COLUMN_WIDTH))
        .flex()
        .flex_col()
        .gap(px(8.))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .px(px(2.))
                .child(stage_mark(sample.progress(stage), theme))
                .child(
                    div()
                        .min_w_0()
                        .truncate()
                        .font_weight(FontWeight::MEDIUM)
                        .child(stage.unwrap_or_else(|| without_stage(context.locale)).to_owned()),
                )
                .child(kit::badge(items.len().to_string(), theme.muted, theme)),
        )
        .children(items.into_iter().map(|(position, item)| {
            item_control(
                ("codebun-question-card", position),
                (position, item),
                super::ItemContent { sample, content: card(item, context) },
                context,
            )
        }))
}

fn card(item: &PreviewItem, context: &RenderContext) -> Div {
    let theme = context.theme;
    let due = due_label(item, context);
    let has_details = item.assignee.is_some() || due.is_some();
    div()
        .flex()
        .flex_col()
        .gap(px(6.))
        .p(px(12.))
        .rounded(theme.radius)
        .border_1()
        .border_color(theme.line)
        .bg(theme.overlay)
        .hover(|style| style.border_color(theme.line_strong))
        .children(item_id(item, theme))
        .child(div().whitespace_normal().text_left().font_weight(FontWeight::MEDIUM).child(item.title.clone()))
        .when(has_details, |card| {
            card.child(
                div()
                    .pt(px(4.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(div().flex_1().min_w_0().children(item.assignee.as_deref().map(|name| person(name, true, theme))))
                    .children(due),
            )
        })
}
