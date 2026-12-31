use crate::design::WindowScope;
use std::path::{Path, PathBuf};

use gpui_kit::*;

use crate::host::model::Model;
pub(crate) use crate::shell::preview_controls::{bar, measure, tool};
use crate::design::theme::Theme;

pub mod chat_data;
pub mod html;
pub mod mermaid;
mod player;
pub mod pdf;
pub mod table;
pub mod workbook;

const ALERT_TINT_OPACITY: f32 = 0.12;
const ALERT_BORDER_OPACITY: f32 = 0.3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Media(&'static str),
    Pdf,
    Mermaid,
    Html,
    Scene,
    Table(u8),
    Workbook,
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
        "xlsx" | "xlsm" | "xlsb" | "xls" | "ods" => Kind::Workbook,
        _ => Kind::Media(crate::conversation::media::playback_type(&name)?),
    })
}

pub fn document(path: &str, model: Entity<Model>, window: &mut Window, cx: &mut App) -> Option<AnyView> {
    let path = PathBuf::from(path);
    Some(match kind(&path)? {
        Kind::Media(mime) => cx.new(|_| player::Player::new(path, mime, model)).into(),
        Kind::Pdf => cx.new(|cx| pdf::PdfPreview::new(path, model, cx)).into(),
        Kind::Mermaid => cx.new(|cx| mermaid::MermaidPreview::new(path, model, cx)).into(),
        Kind::Html => cx.new(|cx| html::HtmlPreview::new(path, model, cx)).into(),
        Kind::Table(separator) => cx.new(|cx| table::TablePreview::new(path, move |path| table::read_delimited(path, separator), model, WindowScope { window, cx })).into(),
        Kind::Workbook => cx.new(|cx| table::TablePreview::new(path, workbook::read, model, WindowScope { window, cx })).into(),
        Kind::Scene => super::whiteboard::file(path, model, window, cx),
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
        .rounded(theme.radius_pill)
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
            .border_color(theme.warning.opacity(ALERT_BORDER_OPACITY))
            .bg(theme.warning.opacity(ALERT_TINT_OPACITY))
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
        assert_eq!(kind_for_filename("/a/Plan.XLSX"), Some(Kind::Workbook));
        assert_eq!(kind_for_filename("old.xls"), Some(Kind::Workbook));
        assert_eq!(kind_for_filename("calc.ods"), Some(Kind::Workbook));
        assert_eq!(kind_for_filename("/a/voz-pt-br.WAV"), Some(Kind::Media("audio/wav")));
        assert_eq!(kind_for_filename("clip.Mp4"), Some(Kind::Media("video/mp4")));
        assert_eq!(kind_for_filename("track.opus"), Some(Kind::Media("audio/ogg")));
        assert_eq!(kind_for_filename("movie.webm"), Some(Kind::Media("video/webm")));
        assert_eq!(kind_for_filename("track.wav.txt"), None);
        assert_eq!(kind_for_filename("README"), None);
        assert_eq!(kind_for_filename("main.rs"), None);
    }
}
