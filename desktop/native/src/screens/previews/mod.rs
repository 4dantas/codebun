use std::path::{Path, PathBuf};

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::kit;
use crate::host::model::Model;
use crate::shell::{ghost_button, icon, icon_colors};
use crate::design::theme::Theme;

pub(crate) const DISABLED_TOOL_OPACITY: f32 = 0.4;

pub mod html;
pub mod mermaid;
pub mod pdf;
pub mod table;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Pdf,
    Mermaid,
    Html,
    Scene,
    Table(u8),
}

pub fn kind(path: &Path) -> Option<Kind> {
    let name = path.file_name()?.to_str()?.to_ascii_lowercase();
    if name.ends_with(".excalidraw") || name.ends_with(".excalidraw.json") {
        return Some(Kind::Scene);
    }
    Some(match name.rsplit_once('.')?.1 {
        "pdf" => Kind::Pdf,
        "mmd" | "mermaid" => Kind::Mermaid,
        "html" | "htm" | "xhtml" => Kind::Html,
        "csv" => Kind::Table(b','),
        "tsv" => Kind::Table(b'\t'),
        _ => return None,
    })
}

pub fn document(path: &str, model: Entity<Model>, window: &mut Window, cx: &mut App) -> Option<AnyView> {
    let path = PathBuf::from(path);
    Some(match kind(&path)? {
        Kind::Pdf => cx.new(|cx| pdf::PdfPreview::new(path, model, cx)).into(),
        Kind::Mermaid => cx.new(|cx| mermaid::MermaidPreview::new(path, model, cx)).into(),
        Kind::Html => cx.new(|cx| html::HtmlPreview::new(path, model, cx)).into(),
        Kind::Table(separator) => cx.new(|cx| table::TablePreview::new(path, separator, model, window, cx)).into(),
        Kind::Scene => super::whiteboard::file(path, model, window, cx),
    })
}

pub(crate) fn measure<V: 'static>(
    view: WeakEntity<V>,
    on_resize: fn(&mut V, Bounds<gpui_kit::Pixels>, &mut Context<V>),
) -> impl IntoElement {
    canvas(
        move |bounds, _, cx| {
            cx.defer(move |cx| {
                let _ = view.update(cx, |view, cx| on_resize(view, bounds, cx));
            })
        },
        |_, _, _, _| {},
    )
    .absolute()
    .size_full()
}

pub(crate) fn bar(theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .flex()
        .flex_wrap()
        .items_center()
        .gap(px(8.))
        .px(px(12.))
        .py(px(6.))
        .border_b_1()
        .border_color(theme.line_subtle)
        .text_size(theme.text_sm.size)
        .text_color(theme.muted)
}

pub(crate) fn tool(id: &'static str, name: &str, label: &'static str, is_active: bool, is_enabled: bool, theme: &Theme) -> Stateful<Div> {
    let (color, hover) = icon_colors(is_active, theme);
    ghost_button(id, f32::from(theme.control.xs), is_active, label, theme)
        .role(Role::Button)
        .aria_label(label)
        .child(icon(name, is_active, f32::from(theme.icon.sm), color, hover))
        .map(|button| match is_enabled {
            true => button.tab_index(0).cursor_pointer().focus_visible(|style| {
                let style = if is_active { style } else { style.bg(theme.raised) };
                style.shadow(kit::focus_ring(theme))
            }),
            false => button.opacity(DISABLED_TOOL_OPACITY),
        })
}

pub(crate) fn button(id: &'static str, label: &'static str, theme: &Theme) -> Stateful<Div> {
    let hover = theme.hover;
    div()
        .id(id)
        .flex()
        .items_center()
        .min_h(theme.control.xs)
        .px(px(10.))
        .rounded_full()
        .border_1()
        .border_color(theme.line)
        .bg(theme.surface)
        .text_color(theme.fg)
        .text_size(theme.text_sm.size)
        .cursor_pointer()
        .hover(move |this| this.bg(hover))
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        .child(label)
}

pub(crate) fn notice(text: &'static str, theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .px(px(12.))
        .py(px(8.))
        .border_b_1()
        .border_color(theme.line_subtle)
        .text_size(theme.text_sm.size)
        .text_color(theme.muted)
        .child(text)
}

pub(crate) struct Status;

impl Status {
    pub fn alert(text: &'static str, theme: &Theme) -> Div {
        div()
            .flex_shrink_0()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .p(px(12.))
            .border_b_1()
            .border_color(theme.warning.opacity(0.25))
            .bg(theme.warning.opacity(0.1))
            .text_size(theme.text_sm.size)
            .text_color(theme.fg)
            .child(div().flex_1().min_w_0().child(text))
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::{Kind, kind};

    #[test]
    fn picks_the_preview_by_name() {
        let kind_for_filename = |name: &str| kind(Path::new(name));
        assert_eq!(kind_for_filename("/a/Report.PDF"), Some(Kind::Pdf));
        assert_eq!(kind_for_filename("flow.mmd"), Some(Kind::Mermaid));
        assert_eq!(kind_for_filename("x.mermaid"), Some(Kind::Mermaid));
        assert_eq!(kind_for_filename("index.htm"), Some(Kind::Html));
        assert_eq!(kind_for_filename("board.excalidraw"), Some(Kind::Scene));
        assert_eq!(kind_for_filename("board.excalidraw.json"), Some(Kind::Scene));
        assert_eq!(kind_for_filename("data.json"), None);
        assert_eq!(kind_for_filename("d.csv"), Some(Kind::Table(b',')));
        assert_eq!(kind_for_filename("d.tsv"), Some(Kind::Table(b'\t')));
        assert_eq!(kind_for_filename("README"), None);
        assert_eq!(kind_for_filename("main.rs"), None);
    }
}
