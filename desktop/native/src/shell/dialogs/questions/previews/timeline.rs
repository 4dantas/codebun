use chrono::{Datelike as _, NaiveDate};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::sample::{PreviewItem, Sample, TimeScale};
use super::{STAGE_FILL_OPACITY, item_control, person, stage_color, stage_mark};
use crate::design::format::day_and_month;
use crate::design::i18n::pick;
use crate::shell::dialogs::questions::frame::RenderContext;

const NAME_COLUMN_FRACTION: f32 = 0.38;
const PERIOD_EDGE_WIDTH: Pixels = px(3.);

pub(super) fn render(sample: &Sample, context: &RenderContext) -> impl IntoElement + use<> {
    let theme = context.theme;
    let Some(scale) = sample.time_scale() else {
        return div()
            .py(px(24.))
            .flex()
            .justify_center()
            .text_color(theme.muted)
            .child(pick(context.locale, "Os itens deste exemplo não têm datas.", "The items in this sample have no dates."));
    };
    div().flex().flex_col().child(header(scale, context)).children(sample.by_start().into_iter().map(|(position, item)| {
        item_control(
            ("codebun-question-period", position),
            (position, item),
            super::ItemContent { sample, content: item_row(item, sample, scale, context) },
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

fn name_column() -> Div {
    div().w(relative(NAME_COLUMN_FRACTION)).flex_shrink_0().min_w_0().flex().items_center().gap(px(8.))
}

fn tick_label(date: NaiveDate, scale: TimeScale, locale: &str) -> String {
    let names_month = date == scale.first || date.day() == 1 || scale.days_per_tick > 1;
    if names_month { day_and_month(date, locale) } else { date.day().to_string() }
}

fn header(scale: TimeScale, context: &RenderContext) -> Div {
    let theme = context.theme;
    let track = div().relative().flex_1().h(theme.text_sm.line).children(scale.ticks().map(|date| {
        div()
            .absolute()
            .left(relative(scale.position(date)))
            .whitespace_nowrap()
            .child(tick_label(date, scale, context.locale))
    }));
    row(context)
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.muted)
        .child(name_column().child(pick(context.locale, "Item", "Item")))
        .child(track)
}

fn item_row(item: &PreviewItem, sample: &Sample, scale: TimeScale, context: &RenderContext) -> Div {
    let theme = context.theme;
    let progress = sample.progress(item.stage.as_deref());
    let color = stage_color(progress, theme);
    let guides = scale.ticks().map(|date| {
        div().absolute().left(relative(scale.position(date))).top_0().bottom_0().w(px(1.)).bg(theme.line)
    });
    let period = item.period().map(|(first, last)| {
        div()
            .absolute()
            .left(relative(scale.position(first)))
            .w(relative(scale.length(first, last)))
            .top_0()
            .bottom_0()
            .flex()
            .items_center()
            .child(
                div()
                    .w_full()
                    .h(theme.text_sm.line)
                    .rounded(theme.radius_sm)
                    .bg(color.opacity(STAGE_FILL_OPACITY))
                    .border_l(PERIOD_EDGE_WIDTH)
                    .border_color(color),
            )
    });
    let is_undated = period.is_none();
    row(context)
        .hover(|style| style.bg(theme.hover))
        .child(
            name_column()
                .child(stage_mark(progress, theme))
                .when(!context.is_stacked, |name| {
                    name.children(item.assignee.as_deref().map(|assignee| person(assignee, false, theme)))
                })
                .child(div().min_w_0().truncate().child(item.title.clone())),
        )
        .child(
            div()
                .relative()
                .flex_1()
                .h(theme.control.sm)
                .children(guides)
                .children(period)
                .when(is_undated, |track| {
                    track.flex().items_center().text_size(theme.text_sm.size).text_color(theme.subtle).child(
                        div().pl(px(8.)).child(pick(context.locale, "Sem data", "No date")),
                    )
                }),
        )
}
