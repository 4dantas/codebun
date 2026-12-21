use gpui_kit::component::skeleton::Skeleton;
use gpui_kit::*;

use super::{catalog::Kind, ui};
use crate::design::{i18n::pick, kit, theme::Theme};

const ROW_TITLE_WIDTHS: [f32; 4] = [0.54, 0.38, 0.65, 0.46];
const AGENT_TITLE_WIDTHS: [f32; 3] = [0.34, 0.46, 0.28];
const PRIMARY_OPACITY: f32 = 0.16;
const SECONDARY_OPACITY: f32 = 0.10;

fn text_line(width: f32, height: f32, theme: &Theme) -> Skeleton {
    ui::skeleton(None, height).w(relative(width)).bg(theme.fg.opacity(PRIMARY_OPACITY)).rounded(theme.radius_sm)
}

fn mark(size: Pixels, theme: &Theme) -> Skeleton {
    Skeleton::new().size(size).bg(theme.fg.opacity(SECONDARY_OPACITY)).rounded(theme.radius_md)
}

pub(super) fn action(theme: &Theme) -> Skeleton {
    ui::skeleton(Some(144.), 24.).bg(theme.fg.opacity(SECONDARY_OPACITY)).rounded(theme.radius_md)
}

fn loading_list(kind: Kind, locale: &str) -> Stateful<Div> {
    let label = format!("{} · {}", kind.group(locale), pick(locale, "Carregando…", "Loading…"));
    div().id(("loading-extensions", kind as usize)).role(Role::Status).aria_label(label).flex().flex_col()
}

fn row(title_width: f32, theme: &Theme) -> Div {
    div()
        .h(ui::SKILL_ROW_HEIGHT)
        .flex()
        .items_center()
        .gap(px(12.))
        .px(px(12.))
        .child(mark(theme.control.lg, theme))
        .child(
            div().flex_1().min_w_0().flex().flex_col().gap(px(7.))
                .child(text_line(title_width, 12., theme))
                .child(text_line(0.85, 10., theme).bg(theme.fg.opacity(SECONDARY_OPACITY))),
        )
}

pub(super) fn rows(kind: Kind, is_single_group: bool, locale: &str, theme: &Theme) -> Stateful<Div> {
    let count = if is_single_group { ROW_TITLE_WIDTHS.len() } else { 1 };
    loading_list(kind, locale).children(ROW_TITLE_WIDTHS.into_iter().take(count).map(|width| row(width, theme)))
}

pub(super) fn details(theme: &Theme) -> Stateful<Div> {
    let heading = div()
        .flex().gap(px(16.))
        .child(mark(theme.control.md * ui::DETAIL_MARK_SCALE, theme).rounded(theme.radius_xl))
        .child(
            div().flex_1().min_w_0().flex().flex_col().justify_center().gap(px(10.))
                .child(text_line(0.48, 20., theme))
                .child(text_line(0.32, 12., theme).bg(theme.fg.opacity(SECONDARY_OPACITY))),
        );
    let content = div()
        .flex().flex_col().gap(px(16.))
        .child(heading)
        .child(action(theme))
        .child(ui::skeleton(None, 76.).bg(theme.fg.opacity(SECONDARY_OPACITY)).rounded(theme.radius_md))
        .child(text_line(0.66, 12., theme))
        .child(text_line(0.42, 12., theme));
    kit::page("loading-extension-detail", kit::READABLE_PAGE_WIDTH, content).flex_1().min_w_0()
}

pub(super) fn agents(locale: &str, theme: &Theme) -> Stateful<Div> {
    loading_list(Kind::Agent, locale).children(AGENT_TITLE_WIDTHS.map(|width| {
        div().flex().flex_col().gap(px(10.)).py(px(12.)).border_b_1().border_color(theme.line_subtle)
            .child(text_line(width, 14., theme))
            .child(text_line(0.48, 10., theme).bg(theme.fg.opacity(SECONDARY_OPACITY)))
            .child(text_line(0.86, 12., theme))
            .child(action(theme).w(px(94.)))
    }))
}
