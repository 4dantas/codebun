use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::sample::{PreviewItem, Sample};
use super::{due_label, item_control, item_id, person, stage_mark, without_stage};
use crate::design::i18n::pick;
use crate::shell::dialogs::questions::frame::RenderContext;

const STAGE_COLUMN_FRACTION: f32 = 0.22;
const ASSIGNEE_COLUMN_FRACTION: f32 = 0.2;
const DUE_COLUMN_FRACTION: f32 = 0.14;

pub(super) fn render(sample: &Sample, context: &RenderContext) -> impl IntoElement + use<> {
    div().flex().flex_col().child(header(sample, context)).children(sample.visible().map(|(position, item)| {
        item_control(
            ("codebun-question-row", position),
            (position, item),
            super::ItemContent { sample, content: item_row(item, sample, context) },
            context,
        )
    }))
}

fn row(context: &RenderContext) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(12.))
        .min_h(context.theme.control.lg)
        .px(px(8.))
        .border_b_1()
        .border_color(context.theme.line)
}

fn columns(
    cells: Div,
    sample: &Sample,
    context: &RenderContext,
    [stage, assignee, due]: [AnyElement; 3],
) -> Div {
    let cell = |fraction: f32| div().w(relative(fraction)).flex_shrink_0().min_w_0().overflow_hidden();
    let shows_people = !sample.assignees.is_empty() && !context.is_stacked;
    cells
        .when(!sample.stages.is_empty(), |cells| cells.child(cell(STAGE_COLUMN_FRACTION).child(stage)))
        .when(shows_people, |cells| cells.child(cell(ASSIGNEE_COLUMN_FRACTION).child(assignee)))
        .when(sample.has_due_dates(), |cells| cells.child(cell(DUE_COLUMN_FRACTION).child(due)))
}

fn header(sample: &Sample, context: &RenderContext) -> Div {
    let (locale, theme) = (context.locale, context.theme);
    let titles = [
        pick(locale, "Etapa", "Current stage"),
        pick(locale, "Responsável", "Assignee"),
        pick(locale, "Prazo", "Due"),
    ];
    let cells = row(context)
        .text_size(theme.text_sm.size)
        .text_color(theme.muted)
        .child(div().flex_1().min_w_0().child(pick(locale, "Item", "Item")));
    columns(cells, sample, context, titles.map(|title| div().truncate().child(title).into_any_element()))
}

fn item_row(item: &PreviewItem, sample: &Sample, context: &RenderContext) -> Div {
    let theme = context.theme;
    let stage = item.stage.as_deref();
    let cells = row(context).hover(|style| style.bg(theme.hover)).child(
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(8.))
            .children(item_id(item, theme))
            .child(div().min_w_0().truncate().child(item.title.clone())),
    );
    let stage_cell = div()
        .flex()
        .items_center()
        .gap(px(8.))
        .text_size(theme.text_sm.size)
        .text_color(theme.muted)
        .child(stage_mark(sample.progress(stage), theme))
        .child(div().min_w_0().truncate().child(stage.unwrap_or_else(|| without_stage(context.locale)).to_owned()));
    let assignee_cell = div().children(item.assignee.as_deref().map(|name| person(name, true, theme)));
    let due_cell = div().children(due_label(item, context));
    columns(cells, sample, context, [stage_cell, assignee_cell, due_cell].map(IntoElement::into_any_element))
}
