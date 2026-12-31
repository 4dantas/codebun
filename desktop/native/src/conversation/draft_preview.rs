use gpui_kit::*;
use crate::design::theme::Theme;

pub(super) fn render_draft_preview(id: &'static str, text: SharedString, max_height: Pixels, theme: &Theme) -> Stateful<Div> {
    div()
        .id(id)
        .mt(px(12.))
        .max_h(max_height)
        .overflow_y_scroll()
        .rounded(theme.radius)
        .bg(theme.surface)
        .p(px(12.))
        .font_family(theme.mono.clone())
        .text_size(theme.text_code.size)
        .line_height(theme.text_code.line)
        .child(text)
}

pub(super) fn render_draft_guidance(message: &'static str, theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(message)
}
