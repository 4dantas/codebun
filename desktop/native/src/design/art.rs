use std::cell::RefCell;
use std::collections::HashMap;
use std::sync::Arc;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::theme::Theme;

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub enum Art {
    OpenFolder,
    ConnectAgents,
    Conversation,
    Sessions,
    Error,
    Usage,
    Delegates,
    Whiteboard,
    LocalExecution,
    AutomaticExecution,
    IsolatedExecution,
    RemoteMachine,
}

impl Art {
    fn svg_source(self) -> &'static str {
        match self {
            Art::OpenFolder => include_str!("../../assets/art/open-folder.svg"),
            Art::ConnectAgents => include_str!("../../assets/art/connect-agents.svg"),
            Art::Conversation => include_str!("../../assets/art/conversation.svg"),
            Art::Sessions => include_str!("../../assets/art/sessions.svg"),
            Art::Error => include_str!("../../assets/art/error.svg"),
            Art::Usage => include_str!("../../assets/art/usage.svg"),
            Art::Delegates => include_str!("../../assets/art/delegates.svg"),
            Art::LocalExecution => include_str!("../../assets/art/execution-local.svg"),
            Art::AutomaticExecution => include_str!("../../assets/art/execution-automatic.svg"),
            Art::IsolatedExecution => include_str!("../../assets/art/execution-isolated.svg"),
            Art::RemoteMachine => include_str!("../../assets/art/remote-machine.svg"),
            Art::Whiteboard => include_str!("../../assets/art/whiteboard.svg"),
        }
    }
}

const MAX_CHANNEL_BYTE: f32 = 255.;
const COMPACT_ART_WIDTH: f32 = 144.;
const STANDARD_ART_WIDTH: f32 = 224.;
const ART_ASPECT_WIDTH: f32 = 3.;
const ART_ASPECT_HEIGHT: f32 = 2.;

fn format_css_color(color: Hsla) -> String {
    let rgba = color.to_rgb();
    let rounded_channel_byte = |channel: f32| (channel.clamp(0., 1.) * MAX_CHANNEL_BYTE).round() as u8;
    format!("rgba({},{},{},{:.3})", rounded_channel_byte(rgba.r), rounded_channel_byte(rgba.g), rounded_channel_byte(rgba.b), rgba.a)
}

fn paint_svg_tokens(svg_source: &str, theme: &Theme) -> String {
    [
        ("var(--color-fg)", theme.fg),
        ("var(--color-muted)", theme.muted),
        ("var(--color-line-strong)", theme.line_strong),
        ("var(--color-raised)", theme.raised),
        ("var(--color-accent)", theme.accent),
        ("var(--color-info)", theme.info),
    ]
    .into_iter()
    .fold(svg_source.to_owned(), |svg, (token, color)| svg.replace(token, &format_css_color(color)))
}

thread_local! {
    static PAINTED_ART_CACHE: RefCell<HashMap<(Art, [u32; 6]), Arc<Image>>> = RefCell::new(HashMap::new());
}

fn painted_image(art: Art, theme: &Theme) -> Arc<Image> {
    let theme_color_key = [theme.fg, theme.muted, theme.line_strong, theme.raised, theme.accent, theme.info]
        .map(|color| {
            let rgba = color.to_rgb();
            let channel_bytes = [rgba.r, rgba.g, rgba.b, rgba.a]
                .map(|channel| (channel.clamp(0., 1.) * MAX_CHANNEL_BYTE) as u8);
            u32::from_be_bytes(channel_bytes)
        });
    PAINTED_ART_CACHE.with(|cache| {
        cache
            .borrow_mut()
            .entry((art, theme_color_key))
            .or_insert_with(|| Arc::new(Image::from_bytes(ImageFormat::Svg, paint_svg_tokens(art.svg_source(), theme).into_bytes())))
            .clone()
    })
}

pub fn spot(art: Art, is_compact: bool, theme: &Theme) -> Img {
    let width = if is_compact { COMPACT_ART_WIDTH } else { STANDARD_ART_WIDTH };
    img(painted_image(art, theme)).w(px(width)).h(px(width * ART_ASPECT_HEIGHT / ART_ASPECT_WIDTH)).flex_shrink_0()
}

pub(crate) struct EmptyState<Title> {
    pub(crate) art: Art,
    pub(crate) title: Title,
    pub(crate) text: Option<SharedString>,
    pub(crate) is_compact: bool,
}

pub fn empty_state(EmptyState { art, title, text, is_compact }: EmptyState<impl Into<SharedString>>, theme: &Theme) -> Div {
    div()
        .size_full()
        .min_h_0()
        .overflow_hidden()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(if is_compact { 12. } else { 16. }))
        .p(px(if is_compact { 16. } else { 32. }))
        .child(spot(art, is_compact, theme))
        .child(
            div()
                .max_w(px(320.))
                .flex()
                .flex_col()
                .items_center()
                .text_center()
                .child(
                    div()
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.fg)
                        .text_size(if is_compact { theme.text_base.size } else { theme.text_md.size })
                        .line_height(if is_compact { theme.text_base.line } else { theme.text_md.line })
                        .child(title.into()),
                )
                .when_some(text, |description, text| description.child(div().mt(px(4.)).text_color(theme.muted).child(text))),
        )
}

#[cfg(test)]
mod tests {
    use super::{Art, paint_svg_tokens};
    use crate::design::theme::Theme;

    #[test]
    fn every_drawing_is_painted_with_theme_colours_and_parses() {
        let theme = Theme::default();
        for art in [Art::OpenFolder, Art::ConnectAgents, Art::Conversation, Art::Sessions, Art::Error, Art::Usage, Art::Delegates, Art::Whiteboard, Art::LocalExecution, Art::AutomaticExecution, Art::IsolatedExecution, Art::RemoteMachine] {
            let painted_svg = paint_svg_tokens(art.svg_source(), &theme);
            assert!(!painted_svg.contains("var("), "{art:?} kept a token");
            assert!(painted_svg.contains("rgba("), "{art:?} has no colour");
            resvg::usvg::Tree::from_str(&painted_svg, &resvg::usvg::Options::default()).unwrap_or_else(|error| panic!("{art:?}: {error}"));
        }
    }
}

pub(crate) fn engine_mark(engine: &str, size: f32, theme: &Theme) -> AnyElement {
    let Some(icon) = theme.agents.icon(engine) else {
        return super::kit::icon("Bot", px(size), theme.muted).into_any_element();
    };
    if icon.preserves_colors {
        return img(ImageSource::Resource(Resource::Embedded(icon.path.clone())))
            .size(px(size)).flex_shrink_0().into_any_element();
    }
    svg()
        .path(icon.path.clone())
        .size(px(size))
        .flex_shrink_0()
        .text_color(theme.engine(engine).unwrap_or(theme.fg))
        .into_any_element()
}
