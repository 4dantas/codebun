use std::sync::Arc;

use base64::Engine as _;
use gpui_kit::component::text::TextView;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{Status, bar};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::design::theme::Theme;

const MAX_PREVIEW_BYTES: u64 = 5 * 1024 * 1024;

pub fn decode_inline_image(url: &str) -> Option<Image> {
    let image_url_contents = url.strip_prefix("data:image/")?;
    let (media_subtype, encoded_image) = image_url_contents.split_once(";base64,")?;
    let format = match media_subtype.to_ascii_lowercase().as_str() {
        "png" => ImageFormat::Png,
        "jpeg" | "jpg" => ImageFormat::Jpeg,
        "gif" => ImageFormat::Gif,
        "webp" => ImageFormat::Webp,
        "bmp" => ImageFormat::Bmp,
        _ => return None,
    };
    let base64_without_whitespace: String = encoded_image.chars().filter(|character| !character.is_whitespace()).collect();
    let bytes = base64::engine::general_purpose::STANDARD.decode(base64_without_whitespace).ok()?;
    Some(Image::from_bytes(format, bytes))
}

pub struct HtmlPreview {
    locale: String,
    html: Option<SharedString>,
    has_load_error: bool,
    _load_task: Task<()>,
}

impl HtmlPreview {
    pub fn new(path: std::path::PathBuf, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let file_read = cx.background_spawn(async move {
            if std::fs::metadata(&path).map_err(|_| ())?.len() > MAX_PREVIEW_BYTES {
                return Err(());
            }
            std::fs::read_to_string(&path).map_err(|_| ())
        });
        let load_task = cx.spawn(async move |this, cx| {
            let result = file_read.await;
            let _ = this.update(cx, |this, cx| {
                match result {
                    Ok(text) => this.html = Some(text.into()),
                    Err(()) => this.has_load_error = true,
                }
                cx.notify();
            });
        });
        Self { locale, html: None, has_load_error: false, _load_task: load_task }
    }
}

impl Render for HtmlPreview {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale.as_str();
        let page = self.html.clone().map(|html| {
            TextView::html("html-preview", html)
                .selectable(true)
                .link(|_, _| None)
                .image_source(|uri| match decode_inline_image(uri.as_ref()) {
                    Some(image) => ImageSource::Image(Arc::new(image)),
                    None => ImageSource::Custom(Arc::new(|_, _| None)),
                })
        });
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(
                bar(&theme)
                    .id("html-static")
                    .tooltip(crate::design::key_badge::tooltip(pick(
                        locale,
                        "Scripts, links, rede e assets locais estão bloqueados. Imagens data: são exibidas; o CSS da página não é aplicado.",
                        "Scripts, links, network and local assets are blocked. data: images are displayed; the page's CSS is not applied.",
                    )))
                    .child(kit::icon("Info", theme.icon.sm, theme.muted))
                    .child(pick(locale, "Prévia estática", "Static preview")),
            )
            .when(self.has_load_error, |this| {
                this.child(Status::alert(
                    pick(locale, "Não foi possível montar a prévia. Volte ao código para revisar o HTML.", "Could not build the preview. Return to the code to review the HTML."),
                    &theme,
                ))
            })
            .child(
                div()
                    .id("html-scroll")
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .bg(gpui_kit::white())
                    .text_color(gpui_kit::black())
                    .p(px(16.))
                    .children(page),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::decode_inline_image;

    #[test]
    fn only_inline_pictures_are_loaded() {
        let png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
        assert!(decode_inline_image(png).is_some());
        assert!(decode_inline_image("https://example.com/a.png").is_none());
        assert!(decode_inline_image("/etc/passwd").is_none());
        assert!(decode_inline_image("data:image/svg+xml;base64,PHN2Zy8+").is_none(), "SVG can reference files");
        assert!(decode_inline_image("data:image/png;base64,***").is_none());
    }
}
