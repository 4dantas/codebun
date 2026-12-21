use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::component::notification::Notification;
use gpui_kit::component::notification::NotificationType;
use gpui_kit::component::tooltip::Tooltip;
use crate::design::theme::Theme;

pub(crate) fn keys(text: &str, theme: &Theme) -> Div {
    div()
        .h(theme.text_md.line)
        .min_w(theme.text_md.line)
        .px(px(6.))
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .gap(px(3.))
        .rounded(theme.radius_sm)
        .bg(theme.hover)
        .border_1()
        .border_color(theme.line)
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .font_weight(FontWeight::MEDIUM)
        .text_color(theme.muted)
        .children(text.split([' ', '+']).filter(|key| !key.is_empty()).map(str::to_owned))
}

pub(crate) fn key_hint(keys: &str, text: impl IntoElement, theme: &Theme) -> Div {
    div().flex().flex_shrink_0().items_center().gap(px(6.)).child(self::keys(keys, theme)).child(text)
}

pub(crate) fn is_shortcut(text: &str) -> bool {
    const NAMED: [&str; 9] = ["Ctrl", "Shift", "Alt", "Enter", "Esc", "Tab", "Delete", "Space", "Backspace"];
    let keys: Vec<&str> = text.split([' ', '+']).collect();
    let modified = keys.iter().any(|key| NAMED[..3].contains(key));
    keys.iter().all(|key| {
        NAMED.contains(key)
            || key.strip_prefix('F').is_some_and(|number| number.parse::<u8>().is_ok())
            || modified && key.chars().count() == 1
    })
}

fn is_single_letter_key(text: &str) -> bool {
    let mut letters = text.chars();
    matches!((letters.next(), letters.next()), (Some(letter), None) if letter.is_ascii_uppercase())
}

pub(crate) fn split_shortcut(text: &str) -> (&str, Option<&str>) {
    match text.strip_suffix(')').and_then(|rest| rest.rsplit_once(" (")) {
        Some((label, keys)) if is_shortcut(keys) || is_single_letter_key(keys) => (label, Some(keys)),
        _ => (text, None),
    }
}

pub(crate) fn key_word(word: &str) -> Option<(&str, String)> {
    let keys = word.trim_matches(['(', ')', '.', ',', ':', ';']);
    (keys.contains('+') && is_shortcut(keys)).then(|| (keys, word.split_once(keys).map_or("", |(_, rest)| rest).replace(')', "")))
}

pub(crate) fn prose(text: &str, theme: &Theme) -> Div {
    if !text.split_whitespace().any(|word| key_word(word).is_some()) {
        return div().child(text.to_owned());
    }
    div().flex().flex_wrap().items_center().gap_x(px(4.)).children(text.split_whitespace().map(|word| match key_word(word) {
        Some((key, rest)) => div().flex().items_center().child(keys(key, theme)).child(rest).into_any_element(),
        None => word.to_owned().into_any_element(),
    }))
}

pub(crate) fn key_notice(text: &'static str) -> Notification {
    Notification::new().with_type(NotificationType::Info).content(move |_, _, cx| {
        let theme = Theme::global(cx);
        prose(text, theme).text_size(theme.text_sm.size).into_any_element()
    })
}

pub(crate) fn tooltip(text: impl Into<SharedString>) -> impl Fn(&mut Window, &mut App) -> AnyView {
    let text: SharedString = text.into();
    match split_shortcut(&text) {
        (label, Some(keys)) => tooltip_with_shortcut(label.to_owned().into(), Some(keys.to_owned().into())),
        _ => tooltip_with_shortcut(text, None),
    }
}

pub(crate) fn plain_tooltip(text: impl Into<gpui_kit::component::text::Text> + Clone + 'static) -> impl Fn(&mut Window, &mut App) -> AnyView {
    move |window, cx| themed_tooltip(Tooltip::new(text.clone()), cx).build(window, cx)
}

pub(crate) fn path_tooltip(path: String) -> impl Fn(&mut Window, &mut App) -> AnyView {
    const MAX_PATH_WIDTH: Pixels = px(420.);
    let path = crate::design::format::abbreviate_home(&path);
    move |window, cx| themed_tooltip(Tooltip::new(path.clone()), cx).max_w(MAX_PATH_WIDTH).build(window, cx)
}

fn themed_tooltip(tooltip: Tooltip, cx: &App) -> Tooltip {
    let theme = Theme::global(cx);
    tooltip.bg(theme.overlay).text_color(theme.fg).border_color(theme.line).text_size(theme.text_sm.size)
}

pub(crate) fn tooltip_with_shortcut(text: SharedString, shortcut: Option<SharedString>) -> impl Fn(&mut Window, &mut App) -> AnyView {
    move |window, cx| {
        let tooltip = match shortcut.clone() {
            None => Tooltip::new(text.clone()),
            Some(shortcut) => {
                let text = text.clone();
                Tooltip::element(move |_, cx| {
                    div()
                        .flex()
                        .items_center()
                        .gap(px(8.))
                        .when(!text.is_empty(), |this| this.child(text.clone()))
                        .child(keys(&shortcut, Theme::global(cx)))
                })
            }
        };
        themed_tooltip(tooltip, cx).build(window, cx)
    }
}

pub(crate) fn is_terminal_toggle_key(key: &str) -> bool {
    matches!(key, "`" | "'")
}
