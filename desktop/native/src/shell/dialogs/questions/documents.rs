use gpui_kit::{AnyView, App, Entity};

use crate::host::model::Model;

pub(crate) type OpenDocument = fn(&str, &Entity<Model>, &mut App) -> AnyView;

pub(crate) struct DocumentViews {
    pub(crate) model: Entity<Model>,
    pub(crate) open_markdown: OpenDocument,
    pub(crate) open_html: OpenDocument,
}

impl DocumentViews {
    pub(super) fn markdown(&self, source: &str, cx: &mut App) -> AnyView {
        (self.open_markdown)(source, &self.model, cx)
    }

    pub(super) fn html(&self, source: &str, cx: &mut App) -> AnyView {
        (self.open_html)(source, &self.model, cx)
    }
}
