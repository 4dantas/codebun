use std::path::PathBuf;

use gpui_kit::*;

use crate::conversation::chat::browser::{BrowserView, PreviewDocument};
use crate::design::{i18n::pick, raster::hex, theme::Theme};
use crate::host::model::Model;

pub(super) struct Player {
    path: PathBuf,
    mime: &'static str,
    model: Entity<Model>,
}

impl Player {
    pub(super) fn new(path: PathBuf, mime: &'static str, model: Entity<Model>) -> Self {
        Self { path, mime, model }
    }
}

fn player_page(mime: &str, locale: &str, theme: &Theme) -> SharedString {
    let tag = if mime.starts_with("audio/") { "audio" } else { "video" };
    let background = hex(theme.app);
    let foreground = hex(theme.muted);
    let scheme = if theme.mode.is_dark() { "dark" } else { "light" };
    let failure = pick(locale, "Não foi possível reproduzir o arquivo. Verifique o arquivo e o codec.", "Cannot play this file. Check the file and its codec.");
    format!(r#"<!doctype html>
<meta charset="utf-8">
<style>
body {{ margin:0; height:100vh; display:grid; place-items:center; color-scheme:{scheme}; background:{background}; color:{foreground}; font:14px system-ui }}
audio {{ width:min(560px,calc(100vw - 32px)) }}
video {{ width:100vw; height:100vh; object-fit:contain }}
p {{ padding:16px; text-align:center }}
</style>
<p hidden>{failure}</p>
<{tag} controls playsinline preload="metadata" controlslist="nodownload noremoteplayback nofullscreen"
 disablepictureinpicture src="/stream" onerror="this.hidden=true; document.querySelector('p').hidden=false"></{tag}>"#).into()
}

impl Render for Player {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        window.use_keyed_state(("media-player", cx.entity_id()), cx, |window, cx| {
            let locale = self.model.read(cx).store.locale();
            let html = player_page(self.mime, locale, Theme::global(cx));
            let preview = PreviewDocument::player(self.path.clone(), self.mime, html);
            let mut browser = BrowserView::new(self.model.clone(), window, cx);
            browser.preview_html(preview, window, cx);
            browser
        })
    }
}
