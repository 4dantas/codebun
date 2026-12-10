
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Icon, Sizable as _};
use gpui_kit::*;

use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

pub fn view(error: &str, locale: &str, retry: impl Fn(&mut Window, &mut App) + 'static, cx: &App) -> Div {
    let theme = Theme::global(cx);
    let retry_label = pick(locale, "Tentar de novo", "Try again");
    div()
        .size_full()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(8.))
        .px(px(32.))
        .child(art::spot(Art::Error, false, theme))
        .child(
            div()
                .text_size(theme.text_lg.size)
                .font_weight(FontWeight::MEDIUM)
                .child(pick(locale, "O CodeBun não conseguiu iniciar", "CodeBun could not start")),
        )
        .child(
            Button::new("boot-retry")
                .primary()
                .small()
                .h(theme.control.xs)
                .mt(px(8.))
                .accessibility_label(retry_label)
                .child(
                    div().flex().items_center().gap(px(4.))
                        .child(Icon::default().path(kit::icon_path("RefreshCw")).with_size(theme.icon.md))
                        .child(retry_label),
                )
                .on_click(move |_, window, cx| retry(window, cx)),
        )
        .child(
            div()
                .id("boot-detail")
                .mt(px(8.))
                .max_w(px(560.))
                .max_h(px(128.))
                .overflow_y_scroll()
                .px(px(12.))
                .py(px(8.))
                .rounded(theme.radius_md)
                .border_1()
                .border_color(theme.line_subtle)
                .bg(theme.surface)
                .font_family(theme.mono.clone())
                .text_size(theme.text_sm.size)
                .text_color(theme.error)
                .child(error.to_owned()),
        )
}
