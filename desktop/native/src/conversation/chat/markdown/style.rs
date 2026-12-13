use std::sync::{Arc, LazyLock};

use gpui_kit::base::text::TextViewStyle;
use gpui_kit::*;

use crate::design::theme::Theme;

static TABULAR_NUMERALS: LazyLock<FontFeatures> =
    LazyLock::new(|| FontFeatures(Arc::new(vec![("tnum".into(), 1)])));

pub(super) const BLOCK_GAP: f32 = 8.;
const DOCUMENT_HEADING_SCALES: [f32; 6] = [1.9, 1.5, 1.25, 1.1, 1., 0.95];

pub(super) fn document(theme: &Theme, rem_size: Pixels, ordered: bool) -> TextViewStyle {
    let body = theme.text_md.size;
    let foreground = theme.fg;
    let muted = theme.muted;
    prose(theme, rem_size, ordered)
        .with_paragraph_gap(rems(body / rem_size))
        .with_heading(move |level| {
            let size = body * DOCUMENT_HEADING_SCALES[usize::from(level.clamp(1, 6) - 1)];
            let heading = StyleRefinement::default()
                .text_color(if level == 6 { muted } else { foreground })
                .text_size(size)
                .line_height(size * 1.3)
                .font_weight(FontWeight::SEMIBOLD);
            if level <= 2 {
                heading.pb(px(10.))
            } else {
                heading
            }
        })
}

const LIST_INDENT: f32 = 20.;
const BULLET_SIZE: f32 = 21.;
const TABLE_CELL_MIN_DIGITS: f32 = 12.;

pub(super) fn code_body(theme: &Theme, rem_size: Pixels) -> TextViewStyle {
    let mut code = code(theme);
    code.background = None;
    prose(theme, rem_size, true).with_code_block(code.border_0().rounded(px(0.)))
}

pub(super) fn table_body(theme: &Theme, window: &Window) -> (TextViewStyle, Pixels) {
    let mut font = theme.prose_font();
    font.features = TABULAR_NUMERALS.clone();
    let zero = window.text_system().layout_width(
        window.text_system().resolve_font(&font),
        theme.text_sm.size,
        '0',
    );

    let min_cell_width = zero * TABLE_CELL_MIN_DIGITS;
    let mut container = table(theme).font(font).border_0().rounded(px(0.));
    container.overflow.x = Some(Overflow::Hidden);
    let style = prose(theme, window.rem_size(), true)
        .with_border(theme.line_subtle)
        .with_table(container)
        .with_table_cell(table_cell(theme).min_w(min_cell_width));
    (style, min_cell_width)
}

pub(super) fn prose(theme: &Theme, rem_size: Pixels, ordered: bool) -> TextViewStyle {
    let h1 = theme.text_lg.size;
    let h2 = theme.text_md.size;
    let body = theme.text_md.size;
    let foreground = theme.fg;

    TextViewStyle::default()
        .with_dark(theme.mode.is_dark())
        .with_foreground(foreground)
        .with_muted_foreground(theme.muted)
        .with_link(theme.info)
        .with_selection(theme.chrome_line)
        .with_border(theme.line)
        .with_paragraph_gap(rems(BLOCK_GAP / f32::from(rem_size)))
        .with_heading(move |level| {
            let size = match level {
                1 => h1,
                2 => h2,
                _ => body,
            };
            StyleRefinement::default()
                .text_color(foreground)
                .text_size(size)
                .line_height(if level <= 4 { size * 1.35 } else { size })
                .font_weight(match level {
                    1 | 2 => FontWeight::MEDIUM,
                    3 | 4 => FontWeight::SEMIBOLD,
                    _ => FontWeight::NORMAL,
                })
        })
        .with_list_style(list_marker(theme, ordered))
        .with_blockquote_style(
            StyleRefinement::default()
                .text_color(theme.muted)
                .border_color(theme.line_strong)
                .pl(px(12.)),
        )
        .with_inline_code_style(
            StyleRefinement::default()
                .font_family(theme.mono.clone())
                .text_size(theme.text_sm.size)
                .bg(theme.raised)
                .rounded(theme.radius_sm)
                .px(px(4.))
                .py(px(1.)),
        )
        .with_code_background(theme.surface)
        .with_code_block(code(theme))
        .with_table(table(theme))
        .with_table_head(
            StyleRefinement::default()
                .bg(theme.raised)
                .border_color(theme.line)
                .text_color(theme.fg)
                .font_weight(FontWeight::SEMIBOLD),
        )
        .with_table_cell(table_cell(theme))
        .with_table_row_hover(theme.hover)
}

fn list_marker(theme: &Theme, ordered: bool) -> StyleRefinement {
    let marker = StyleRefinement::default()
        .text_color(theme.subtle)
        .min_w(px(LIST_INDENT));
    if ordered {
        marker.pr(px(5.))
    } else {
        marker.text_size(px(BULLET_SIZE)).pr(px(10.5))
    }
}

fn code(theme: &Theme) -> StyleRefinement {
    let mut code = StyleRefinement::default()
        .font_family(theme.mono.clone())
        .text_size(theme.text_code.size)
        .line_height(theme.text_code.line)
        .bg(theme.surface)
        .border_color(theme.line)
        .rounded(theme.radius)
        .px(px(12.))
        .py(px(8.))
        .whitespace_nowrap();
    code.overflow.x = Some(Overflow::Scroll);
    code
}

fn table_cell(theme: &Theme) -> StyleRefinement {
    StyleRefinement::default()
        .px(px(12.))
        .py(px(8.))
        .border_color(theme.line_subtle)
}

fn table(theme: &Theme) -> StyleRefinement {
    let mut table = StyleRefinement::default()
        .bg(theme.surface)
        .border_color(theme.line_subtle)
        .rounded(theme.radius)
        .text_size(theme.text_sm.size)
        .line_height(theme.text_base.line);
    table.overflow.x = Some(Overflow::Scroll);
    table
}
