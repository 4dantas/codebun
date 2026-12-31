mod clipboard;
mod viewer;

use crate::design::WindowScope;
use std::sync::Arc;

use gpui_kit::component::menu::{ContextMenuExt as _, PopupMenu};
use gpui_kit::*;
use serde_json::json;

use crate::conversation::agent::signal;
use crate::conversation::chat::links::FileLink;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::shell::entry;

pub(crate) use clipboard::copy_files;
pub(crate) use viewer::ImageViewer;

pub(crate) fn playback_type(name: &str) -> Option<&'static str> {
    let extension = name.rsplit_once('.')?.1.to_ascii_lowercase();
    Some(match extension.as_str() {
        "wav" | "wave" => "audio/wav",
        "mp3" => "audio/mpeg",
        "ogg" | "oga" | "opus" => "audio/ogg",
        "flac" => "audio/flac",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "weba" => "audio/webm",
        "mp4" | "m4v" => "video/mp4",
        "webm" => "video/webm",
        "ogv" => "video/ogg",
        "mov" => "video/quicktime",
        "mkv" => "video/x-matroska",
        _ => return None,
    })
}

pub(crate) fn picture_format(name: &str) -> Option<ImageFormat> {
    let lower = name.to_lowercase();
    let extension = lower.rsplit_once('.')?.1;
    Some(match extension {
        "png" => ImageFormat::Png,
        "jpg" | "jpeg" => ImageFormat::Jpeg,
        "gif" => ImageFormat::Gif,
        "webp" => ImageFormat::Webp,
        "bmp" => ImageFormat::Bmp,
        "svg" => ImageFormat::Svg,
        "ico" => ImageFormat::Ico,
        _ => return None,
    })
}

#[derive(Clone)]
enum Source {
    File(String),
    Diagram { picture: Arc<RenderImage>, path: Option<String> },
}

#[derive(Clone)]
pub(crate) struct Media {
    model: Entity<Model>,
    source: Source,
}

impl Media {
    pub(crate) fn new(model: &Entity<Model>, path: &str) -> Self {
        Self { model: model.clone(), source: Source::File(path.to_owned()) }
    }

    pub(crate) fn diagram(model: &Entity<Model>, picture: Arc<RenderImage>, path: Option<String>) -> Self {
        Self { model: model.clone(), source: Source::Diagram { picture, path } }
    }

    fn path(&self) -> Option<&str> {
        match &self.source {
            Source::File(path) => Some(path),
            Source::Diagram { path, .. } => path.as_deref(),
        }
    }

    pub(crate) fn with_menu(self, element: Stateful<Div>) -> AnyElement {
        element.context_menu(move |menu, _, cx| self.actions(menu, cx)).into_any_element()
    }

    pub(crate) fn actions(&self, menu: PopupMenu, cx: &App) -> PopupMenu {
        let menu = self.image_actions(menu, cx);
        self.file_action(menu, cx)
    }

    pub(crate) fn image_actions(&self, menu: PopupMenu, cx: &App) -> PopupMenu {
        if let Source::File(path) = &self.source && picture_format(path).is_none() {
            return menu;
        }
        let target = self.clone();
        let locale = self.model.read(cx).store.locale();
        let menu = menu.item(entry(pick(locale, "Ampliar imagem", "Enlarge image"), "", Some("ZoomIn"), move |window, cx| {
            target.open_image(window, cx);
        }));
        self.image_copy_action(menu, cx)
    }

    fn file_action(&self, menu: PopupMenu, cx: &App) -> PopupMenu {
        let Some(path) = self.path().map(str::to_owned) else { return menu };
        let model = self.model.clone();
        let locale = self.model.read(cx).store.locale();
        menu.item(entry(pick(locale, "Copiar arquivo", "Copy file"), "", Some("Files"), move |window, cx| {
            copy_files(&model, std::slice::from_ref(&path), window, cx);
        }))
    }

    fn image_copy_action(&self, menu: PopupMenu, cx: &App) -> PopupMenu {
        let target = self.clone();
        let locale = self.model.read(cx).store.locale();
        menu.item(entry(pick(locale, "Copiar imagem", "Copy image"), "", Some("Copy"), move |window, cx| {
            target.copy_image(window, cx);
        }))
    }

    fn copy_image(&self, window: &mut Window, cx: &mut App) {
        match &self.source {
            Source::File(path) => clipboard::copy_image(&self.model, path, window, cx),
            Source::Diagram { picture, .. } => clipboard::copy_rendered(&self.model, picture.clone(), window, cx),
        }
    }

    pub(crate) fn open_image(&self, window: &mut Window, cx: &mut App) {
        let Source::File(path) = &self.source else {
            return viewer::open_dialog(self.clone(), window, cx);
        };
        let lookup = clipboard::resolve_image(&self.model, path, cx);
        let model = self.model.clone();
        window.spawn(cx, async move |cx| {
            let found = lookup.await;
            let _ = cx.update(|window, cx| {
                match found {
                    Ok(path) => viewer::open_dialog(Media { model, source: Source::File(path) }, window, cx),
                    Err(error) => crate::shell::toast_error(error, window, cx),
                }
            });
        }).detach();
    }
}

pub(crate) struct LinkMenu {
    menu: Entity<PopupMenu>,
    position: Point<Pixels>,
    _dismissed: Subscription,
}

impl LinkMenu {
    pub(crate) fn open<V: 'static>(
        model: &Entity<Model>,
        file: &FileLink,
        slot: fn(&mut V) -> &mut Option<Self>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, V>>,
    ) -> Self {
        let media = Media::new(model, &file.path);
        let target = json!({"path": file.path, "line": file.line});
        let position = window.mouse_position();
        let previous = window.focused(cx);
        let menu = PopupMenu::build(window, cx, |menu, _, cx| {
            let menu = media.actions(menu, cx);
            let label = pick(media.model.read(cx).store.locale(), "Abrir arquivo", "Open file");
            menu.separator().item(entry(label, "", Some("ExternalLink"), move |_, cx| {
                signal(&media.model, "file", target.clone(), cx);
            }))
        });
        let dismissed = cx.subscribe_in(&menu, window, move |view, menu, _: &DismissEvent, window, cx| {
            if slot(view).as_ref().is_some_and(|open| open.menu == *menu) {
                *slot(view) = None;
                if menu.focus_handle(cx).contains_focused(window, cx) && let Some(focus) = &previous {
                    focus.focus(window, cx);
                }
                cx.notify();
            }
        });
        menu.focus_handle(cx).focus(window, cx);
        cx.notify();
        Self { menu, position, _dismissed: dismissed }
    }

    pub(crate) fn element(&self) -> impl IntoElement + use<> {
        deferred(anchored().position(self.position).snap_to_window_with_margin(px(8.)).child(self.menu.clone())).with_priority(2)
    }
}
