use gpui_kit::*;

use crate::design::kit;
use crate::design::theme::Theme;

use super::ui;

pub(super) const GROUP_GAP: Pixels = px(12.);
const GROUP_COLUMN_WIDTH: Pixels = px(320.);
const GROUP_PADDING: Pixels = px(12.);
const SETTING_LABEL_MIN_WIDTH: Pixels = px(120.);
const SETTING_ROW_MIN_HEIGHT: Rems = rems(3.);

pub(super) fn machine_group(theme: &Theme) -> Div {
    ui::panel(theme).bg(theme.raised).border_color(theme.line).rounded(theme.radius)
}

pub(super) fn machine_column(theme: &Theme) -> Div {
    div().flex_1().flex_basis(theme.scale_with_text(GROUP_COLUMN_WIDTH)).min_w_0().flex().flex_col()
}

pub(super) fn group_grid(groups: impl IntoIterator<Item = Div>, theme: &Theme) -> Div {
    div().flex().flex_wrap().gap(GROUP_GAP)
        .children(groups.into_iter().map(|group| machine_column(theme).child(group.flex_grow(1.))))
}

pub(super) fn group_header(glyph: &str, title: impl Into<SharedString>, theme: &Theme) -> Div {
    div().flex().items_center().gap(px(8.)).min_h(theme.control.lg).px(GROUP_PADDING).py(px(4.))
        .child(kit::icon(glyph, theme.icon.md, theme.muted))
        .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(title.into()))
}

pub(super) fn titled_group(glyph: &str, title: impl Into<SharedString>, theme: &Theme) -> Div {
    machine_group(theme).child(group_header(glyph, title, theme))
}

pub(super) fn group_body(theme: &Theme) -> Div {
    div().flex().flex_col().gap(px(8.)).px(GROUP_PADDING).py(px(10.)).border_t_1().border_color(theme.line)
}

pub(super) fn setting_row(theme: &Theme) -> Div {
    div().flex().flex_wrap().items_center().gap(px(8.)).min_h(SETTING_ROW_MIN_HEIGHT).px(GROUP_PADDING).py(px(8.))
        .text_size(theme.text_sm.size).border_t_1().border_color(theme.line)
}

pub(super) fn setting_rows(rows: impl IntoIterator<Item = Div>, theme: &Theme) -> Div {
    let row_width = theme.scale_with_text(GROUP_COLUMN_WIDTH);
    div().flex().flex_wrap().children(rows.into_iter().map(|row| row.flex_1().flex_basis(row_width).min_w_0()))
}

pub(super) fn setting_label(glyph: &str, title: impl Into<SharedString>, theme: &Theme) -> Div {
    div().flex_1().min_w(SETTING_LABEL_MIN_WIDTH).flex().items_center().gap(px(4.))
        .child(kit::icon(glyph, theme.icon.sm, theme.muted))
        .child(div().min_w_0().font_weight(FontWeight::MEDIUM).child(title.into()))
}
