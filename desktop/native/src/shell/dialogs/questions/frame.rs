use gpui_kit::*;

use super::QuestionDialog;
use crate::design::theme::Theme;
use crate::shell::dialogs::Dialogs;

const PLAIN_WIDTH: Pixels = px(520.);
const CONTEXT_WIDTH: Pixels = px(680.);
const FULL_LABEL_WIDTH: Pixels = px(680.);
const MAX_HEIGHT: Pixels = px(760.);
const WINDOW_MARGIN: Pixels = px(32.);

pub(super) struct RenderContext<'a> {
    pub(super) view: &'a WeakEntity<Dialogs>,
    pub(super) locale: &'a str,
    pub(super) theme: &'a Theme,
    pub(super) is_stacked: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Frame {
    pub(crate) width: Pixels,
    pub(super) height: Pixels,
    pub(super) is_stacked: bool,
}

impl QuestionDialog {
    pub(crate) fn window_frame(&self, theme: &Theme, window: &Window) -> Frame {
        let inset = window.client_inset().unwrap_or_default();
        let content = window.viewport_size().map(|length| length - inset * 2.);
        self.frame(theme, content)
    }

    pub(super) fn frame(&self, theme: &Theme, viewport: Size<Pixels>) -> Frame {
        let design_width = if self.context.is_some() { CONTEXT_WIDTH } else { PLAIN_WIDTH };
        let available = viewport.map(|length| (length - WINDOW_MARGIN).max(px(0.)));
        let width = theme.scale_with_text(design_width).min(available.width);
        Frame {
            width,
            height: theme.scale_with_text(MAX_HEIGHT).min(available.height),
            is_stacked: width < theme.scale_with_text(FULL_LABEL_WIDTH),
        }
    }
}
