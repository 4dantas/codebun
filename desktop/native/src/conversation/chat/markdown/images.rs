use std::path::PathBuf;

use gpui_kit::base::text::{
    MarkdownNode, MarkdownParseContext, MarkdownPlugin, markdown_ast::Node,
};
use gpui_kit::*;
use serde_json::json;

use crate::conversation::agent::{
    context::{basename, is_image},
    signal,
};
use crate::conversation::chat::links::parse_file_link;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;

use super::frames::Host;

const THUMBNAIL_WIDTH: Pixels = px(460.);
const THUMBNAIL_HEIGHT: Pixels = px(240.);

struct LocalImage {
    path: String,
    label: SharedString,
}

pub(super) struct ImageFrame(pub Host);

impl MarkdownPlugin for ImageFrame {
    fn name(&self) -> &str {
        "local-image"
    }

    fn is_block(&self) -> bool {
        true
    }

    fn parse(&self, node: &Node, cx: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        let Node::Paragraph(paragraph) = node else {
            return None;
        };
        let [Node::Image(image)] = paragraph.children.as_slice() else {
            return None;
        };
        let target = match &self.0.document {
            Some(document) => super::document::link_target(&document.folder, &image.url)?,
            None => image.url.clone(),
        };
        let path = parse_file_link(&target)?.path;
        if !is_image(&path) {
            return None;
        }
        let label = if image.alt.is_empty() {
            basename(&path)
        } else {
            &image.alt
        };
        let label = SharedString::from(label.to_owned());
        Some(
            MarkdownNode::new(
                self.name(),
                LocalImage {
                    path,
                    label: label.clone(),
                },
            )
            .text(label)
            .markdown(cx.node_source(node).unwrap_or_default().to_owned()),
        )
    }

    fn render(&self, node: &MarkdownNode, window: &mut Window, cx: &mut App) -> impl IntoElement {
        let Some(image) = node.data::<LocalImage>() else {
            return Empty.into_any_element();
        };
        let Some(model) = self.0.model.as_ref().and_then(WeakEntity::upgrade) else {
            return div().child(image.label.clone()).into_any_element();
        };
        let key = self.0.id(&image.path, node);
        let locale = self.0.locale(cx);
        window
            .use_keyed_state(key, cx, |_, cx| Thumbnail::new(image, model, locale, cx))
            .into_any_element()
    }
}

enum ImageStatus {
    Loading,
    Ready(String),
    Missing,
}

struct Thumbnail {
    model: Entity<Model>,
    label: SharedString,
    locale: &'static str,
    status: ImageStatus,
}

impl Thumbnail {
    fn new(
        image: &LocalImage,
        model: Entity<Model>,
        locale: &'static str,
        cx: &mut Context<Self>,
    ) -> Self {
        let store = &model.read(cx).store;
        let root = store
            .snapshot
            .pointer("/conversation/workspace/activeRootId");
        let lookup = model.read(cx).call(
            "fileResolve",
            json!({ "path": image.path, "rootId": root }),
            cx,
        );
        cx.spawn(async move |this, cx| {
            let path = lookup.await.ok().and_then(|file| {
                let path = file["path"].as_str()?;
                (file["directory"] == false && is_image(path)).then(|| path.to_owned())
            });
            let _ = this.update(cx, |this, cx| {
                this.status = path.map_or(ImageStatus::Missing, ImageStatus::Ready);
                cx.notify();
            });
        })
        .detach();
        Self {
            model,
            label: image.label.clone(),
            locale,
            status: ImageStatus::Loading,
        }
    }
}

impl Render for Thumbnail {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let panel = div()
            .w_full()
            .max_w(THUMBNAIL_WIDTH)
            .h(THUMBNAIL_HEIGHT)
            .flex()
            .items_center()
            .justify_center()
            .rounded(theme.radius_md)
            .overflow_hidden()
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .text_color(theme.muted)
            .text_size(theme.text_sm.size);
        match &self.status {
            ImageStatus::Loading => panel
                .child(pick(self.locale, "Carregando imagem…", "Loading image…"))
                .into_any_element(),
            ImageStatus::Missing => panel.child(self.label.clone()).into_any_element(),
            ImageStatus::Ready(path) => {
                let path = path.clone();
                let label = self.label.clone();
                let media = crate::conversation::media::Media::new(&self.model, &path);
                let thumbnail = panel
                    .id("open-chat-image")
                    .cursor_pointer()
                    .aria_label(label)
                    .child(
                        img(PathBuf::from(&path))
                            .size_full()
                            .object_fit(ObjectFit::Contain),
                    )
                    .on_click(cx.listener(move |this, _, _, cx| {
                        signal(
                            &this.model,
                            "file",
                            json!({ "path": path }),
                            cx,
                        );
                    }));
                media.with_menu(thumbnail)
            }
        }
    }
}
