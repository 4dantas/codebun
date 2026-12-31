use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::dialog::{Dialog, DialogEntrance};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::kit;
pub(crate) use crate::design::kit::file_icon;
use crate::design::theme::Theme;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Tone {
    Primary,
    Default,
    Danger,
    Ghost,
}

pub(crate) struct ButtonStyle<'a> {
    pub(crate) tone: Tone,
    pub(crate) is_compact: bool,
    pub(crate) theme: &'a Theme,
}

pub fn button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    ButtonStyle { tone, is_compact, theme }: ButtonStyle<'_>,
) -> Button {
    let button = kit::small_button(id, label)
        .h(if is_compact { theme.control.xs } else { theme.control.sm })
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation());
    match tone {
        Tone::Primary => button.primary(),
        Tone::Default => button,
        Tone::Danger => button.danger(),
        Tone::Ghost => button.ghost(),
    }
}

pub(crate) struct IconToggle<'a, Label> {
    pub(crate) id: &'static str,
    pub(crate) icon_name: &'a str,
    pub(crate) label: Label,
    pub(crate) is_selected: bool,
}

pub fn toggle_icon_button(
    IconToggle { id, icon_name, label, is_selected }: IconToggle<'_, impl Into<SharedString>>,
    theme: &Theme,
) -> Stateful<Div> {
    let label = label.into();
    let button = if is_selected {
        let selected_theme = Theme {
            muted: theme.accent,
            fg: theme.accent,
            ..theme.clone()
        };
        kit::icon_button(id, icon_name, label.clone(), &selected_theme).bg(theme.chrome)
    } else {
        kit::icon_button(id, icon_name, label.clone(), theme)
    };
    let pressed = if is_selected { Toggled::True } else { Toggled::False };
    button
        .role(Role::Button)
        .aria_label(label)
        .aria_toggled(pressed)
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
}

pub fn bar(is_warning: bool, text: impl Into<SharedString>, actions: Vec<AnyElement>, theme: &Theme) -> Div {
    let tone = if is_warning { theme.warning } else { theme.info };
    div()
        .flex()
        .flex_wrap()
        .flex_shrink_0()
        .min_w_0()
        .overflow_hidden()
        .items_center()
        .min_h(theme.control.md)
        .gap_x(px(12.))
        .gap_y(px(4.))
        .px(px(12.))
        .py(px(4.))
        .border_b_1()
        .border_color(tone.opacity(0.3))
        .bg(tone.opacity(0.12))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .child(crate::design::key_badge::prose(&text.into(), theme).flex_1().min_w(px(192.)))
        .when(!actions.is_empty(), |bar| {
            bar.child(div().flex().flex_wrap().min_w_0().max_w_full().gap(px(6.)).children(actions))
        })
}

pub fn frame(dialog: Dialog, title: impl Into<SharedString>, width: f32, theme: &Theme) -> Dialog {
    dialog
        .w(px(width))
        .centered()
        .entrance(DialogEntrance::None)
        .bg(theme.overlay)
        .border_color(theme.line)
        .rounded(theme.radius_xl)
        .p(px(16.))
        .font_family(theme.sans.clone())
        .text_size(theme.text_base.size)
        .line_height(theme.text_base.line)
        .text_color(theme.fg)
        .title(div().font_weight(FontWeight::MEDIUM).child(title.into()))
}

pub(super) use crate::design::kit::selection_marker;

pub fn fill(template: &str, replacements: &[(&str, &str)]) -> String {
    replacements.iter().fold(template.to_owned(), |text, (placeholder, replacement)| {
        text.replace(&format!("{{{placeholder}}}"), replacement)
    })
}

pub fn file_size(bytes: u64, ui_locale: &'static str) -> String {
    let unit = if bytes < 1024 { 0 } else if bytes < 1024 * 1024 { 1 } else { 2 };
    let scaled_size = bytes as f64 / 1024f64.powi(unit);
    let text = format!("{scaled_size:.1}");
    let text = text.strip_suffix(".0").unwrap_or(&text);
    let text = if ui_locale != "en" { text.replace('.', ",") } else { text.to_owned() };
    format!("{text} {}", ["B", "KB", "MB"][unit as usize])
}

pub fn base64(text: &str) -> Option<Vec<u8>> {
    let sextet = |byte: u8| -> Option<u32> {
        Some(match byte {
            b'A'..=b'Z' => byte - b'A',
            b'a'..=b'z' => byte - b'a' + 26,
            b'0'..=b'9' => byte - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    };
    let bytes: Vec<u8> = text.bytes().filter(|byte| !byte.is_ascii_whitespace() && *byte != b'=').collect();
    let mut decoded = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut packed_bytes = 0u32;
        for (index, &byte) in chunk.iter().enumerate() {
            packed_bytes |= sextet(byte)? << (18 - 6 * index);
        }
        let decoded_length = match chunk.len() {
            4 => 3,
            3 => 2,
            2 => 1,
            _ => return None,
        };
        decoded.extend_from_slice(&packed_bytes.to_be_bytes()[1..1 + decoded_length]);
    }
    Some(decoded)
}

#[cfg(test)]
mod tests {
    use super::{base64, file_size, fill};

    #[test]
    fn decodes_base64_formats_sizes_and_fills_text_templates() {
        assert_eq!(base64("aGVsbG8="), Some(b"hello".to_vec()));
        assert_eq!(base64("aGk"), Some(b"hi".to_vec()));
        assert_eq!(base64("a"), None);
        assert_eq!(base64("**"), None);
        assert_eq!(file_size(512, "pt"), "512 B");
        assert_eq!(file_size(2048, "en"), "2 KB");
        assert_eq!(file_size(48_230, "pt"), "47,1 KB");
        assert_eq!(file_size(48_230, "en"), "47.1 KB");
        assert_eq!(fill("{name} at {line}", &[("name", "a"), ("line", "3")]), "a at 3");
    }
}
