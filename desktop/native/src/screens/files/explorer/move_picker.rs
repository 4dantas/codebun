use crate::design::WindowScope;
use crate::screens::files::ui::ButtonStyle;
use gpui_kit::component::WindowExt as _;
use serde_json::json;

use super::*;
use crate::design::kit;
use crate::screens::files::model::abbreviate_home;
use crate::screens::files::ui::{Tone, button};

pub(super) struct MovePicker {
    model: Entity<Model>,
    roots: Vec<RootFolder>,
    folder: String,
    paths: Vec<String>,
    folders: Option<Result<Vec<FileEntry>, String>>,
    explorer: WeakEntity<Explorer>,
}

pub(crate) struct MoveSelection {
    pub(crate) roots: Vec<RootFolder>,
    pub(crate) folder: String,
    pub(crate) paths: Vec<String>,
}

impl MovePicker {
    pub(super) fn new(
        model: Entity<Model>,
        MoveSelection { roots, folder, paths }: MoveSelection,
        explorer: WeakEntity<Explorer>,
        cx: &mut Context<Self>,
    ) -> Self {
        let mut this = Self { model, roots, folder: String::new(), paths, folders: None, explorer };
        this.go(folder, cx);
        this
    }

    fn go(&mut self, folder: String, cx: &mut Context<Self>) {
        self.folder = folder.clone();
        self.folders = None;
        let task = self.model.read(cx).call("fileList", json!({ "path": folder }), cx);
        cx.spawn(async move |this, cx| {
            let answer = task.await.and_then(|listing_json| serde_json::from_value::<Vec<FileEntry>>(listing_json).map_err(|error| error.to_string()));
            this.update(cx, |this, cx| {
                if this.folder == folder {
                    this.folders = Some(answer.map(|entries| entries.into_iter().filter(|child| child.directory).collect()));
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
        cx.notify();
    }
}

impl Render for MovePicker {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let ui_locale = self.model.read(cx).store.locale();
        let root = self.roots.iter().find(|root| root.path == self.folder || is_inside(&self.folder, &root.path)).cloned();
        let is_at_root = root.as_ref().is_some_and(|root| root.path == self.folder);
        let list = self.folder_list(ui_locale, &theme, cx);
        let roots = self.roots.iter().filter(|root| root.available).enumerate().map(|(index, root)| {
            let path = root.path.clone();
            let chosen = self.folder == root.path;
            button(
                ("move-root", index),
                root.name.clone(),
                ButtonStyle { tone: if chosen { Tone::Primary } else { Tone::Default }, is_compact: true, theme: &theme },
            )
            .on_click(cx.listener(move |this, _, _, cx| this.go(path.clone(), cx)))
        });
        let up = dirname(&self.folder).to_owned();
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(div().flex().flex_wrap().gap(px(6.)).children(roots))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(
                        kit::disabled_icon_button(
                            kit::IconButton::new("move-up", "ArrowUp", text::up(ui_locale), &theme).stop_mouse_down_propagation(),
                            is_at_root,
                            cx.listener(move |this, _, _, cx| this.go(up.clone(), cx)),
                        ),
                    )
                    .child(div().flex_1().min_w_0().truncate().font_family(theme.mono.clone()).child(abbreviate_home(&self.folder))),
            )
            .child(list)
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap(px(8.))
                    .child(
                        button(
                            "move-cancel",
                            text::cancel(ui_locale),
                            ButtonStyle { tone: Tone::Ghost, is_compact: false, theme: &theme },
                        )
                        .on_click(|_, window, cx| window.close_dialog(cx)),
                    )
                    .child(
                        button(
                            "move-here",
                            text::move_here(ui_locale),
                            ButtonStyle { tone: Tone::Primary, is_compact: false, theme: &theme },
                        )
                        .on_click(cx.listener(|this, _, window, cx| {
                            let (paths, folder) = (this.paths.clone(), this.folder.clone());
                            window.close_dialog(cx);
                            this.explorer
                                .update(cx, |explorer, cx| explorer.transfer(paths, folder, true, WindowScope { window, cx }))
                                .ok();
                        })),
                    ),
            )
    }
}

impl MovePicker {
    fn folder_list(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        match &self.folders {
            None => div().text_color(theme.muted).child(text::loading(ui_locale)).into_any_element(),
            Some(Err(error)) => div().text_color(theme.error).child(error.clone()).into_any_element(),
            Some(Ok(folders)) if folders.is_empty() => div().text_color(theme.muted).child(text::empty_folders(ui_locale)).into_any_element(),
            Some(Ok(folders)) => div()
                .id("move-folders")
                .flex()
                .flex_col()
                .max_h(px(240.))
                .overflow_y_scroll()
                .children(folders.iter().enumerate().map(|(index, entry)| {
                    let path = entry.path.clone();
                    div()
                        .id(("move-folder", index))
                        .flex()
                        .items_center()
                        .gap(px(6.))
                        .h(theme.control.sm)
                        .px(px(8.))
                        .rounded(theme.radius_sm)
                        .cursor_pointer()
                        .font_family(theme.mono.clone())
                        .hover(|style| style.bg(theme.hover))
                        .child(kit::icon("Folder", theme.icon.sm, theme.subtle))
                        .child(entry.name.clone())
                        .on_click(cx.listener(move |this, _, _, cx| this.go(path.clone(), cx)))
                }))
                .into_any_element(),
        }
    }
}
