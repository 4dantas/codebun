use crate::design::ViewStyle;
use crate::screens::files::ui::ButtonStyle;
use gpui_kit::component::WindowExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use std::collections::HashSet;
use serde_json::json;

use super::model::abbreviate_home;
use super::operations::tabs_under;
use super::ui::{Tone, button, fill, frame};
use super::{Files, text};
use crate::design::theme::Theme;

#[derive(Default)]
pub(super) struct Trash {
    pub(super) paths: Vec<String>,
    pub(super) busy: bool,
    pub(super) error: Option<String>,
}

impl Files {
    pub(super) fn open_trash(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let files = cx.entity();
        let theme = Theme::global(cx).clone();
        window.open_dialog(cx, move |dialog, _, cx| {
            let this = files.read(cx);
            let ui_locale = this.ui_locale(cx);
            let Some(trash) = &this.trash else { return dialog };
            let unsaved = this.unsaved_for_trash(&trash.paths);
            let busy = trash.busy;
            frame(dialog, fill(text::trash_title(ui_locale), &[("count", &trash.paths.len().to_string())]), 480., &theme)
                .overlay_closable(!busy)
                .child(trash_body(trash, &unsaved, ui_locale, &theme))
                .footer(trash_footer(&files, busy, !unsaved.is_empty(), ViewStyle { locale: ui_locale, theme: &theme }))
        });
    }

    pub(super) fn unsaved_for_trash(&self, paths: &[String]) -> Vec<String> {
        let pending: HashSet<_> = self.dirty.iter().cloned().chain(self.storage.draft_paths()).collect();
        let mut unsaved = tabs_under(pending.iter(), paths);
        unsaved.sort();
        unsaved
    }

    pub(super) fn run_trash(&mut self, save_first: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some((paths, affected, saves)) = self.prepare_trash(save_first, window, cx) else { return };
        let ui_locale = self.ui_locale(cx);
        cx.notify();
        let model = self.model.clone();
        cx.spawn_in(window, async move |this, cx| {
            if !Self::finish_trash_saves(saves).await {
                this.update(cx, |this, cx| this.fail_trash(text::trash_failed_save(ui_locale).to_owned(), cx)).ok();
                return;
            }
            for path in paths {
                if save_first && this.read_with(cx, |this, _| !this.unsaved_for_trash(std::slice::from_ref(&path)).is_empty()).unwrap_or(true) {
                    this.update(cx, |this, cx| this.fail_trash(text::trash_failed_save(ui_locale).to_owned(), cx)).ok();
                    return;
                }
                let Ok(call) = cx.update(|_, cx| model.read(cx).call("fileTrash", json!({ "path": path }), cx)) else { return };
                if let Err(error) = call.await {
                    this.update(cx, |this, cx| this.fail_trash(error, cx)).ok();
                    return;
                }
                this.update_in(cx, |this, window, cx| {
                    this.close_trashed_tabs(&path, (!save_first).then_some(affected.as_slice()), window, cx);
                })
                .ok();
            }
            this.update_in(cx, |this, window, cx| {
                this.trash = None;
                window.close_dialog(cx);
                this.refresh_from_disk(window, cx);
            })
            .ok();
        })
        .detach();
    }

    fn prepare_trash(
        &mut self,
        save_first: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Option<(Vec<String>, Vec<String>, Vec<Task<bool>>)> {
        let trash = self.trash.as_mut()?;
        if trash.busy {
            return None;
        }
        trash.busy = true;
        trash.error = None;
        let paths = trash.paths.clone();
        let ui_locale = self.ui_locale(cx);
        let affected = self.unsaved_for_trash(&paths);
        if save_first && affected.iter().any(|path| !self.tabs.contains_key(path)) {
            self.fail_trash(text::trash_failed_save(ui_locale).to_owned(), cx);
            return None;
        }
        let saves: Vec<Task<bool>> = if save_first {
            affected.iter().map(|path| self.tabs[path].update(cx, |tab, cx| tab.save(None, window, cx))).collect()
        } else {
            Vec::new()
        };
        Some((paths, affected, saves))
    }

    async fn finish_trash_saves(saves: Vec<Task<bool>>) -> bool {
        for save in saves {
            if !save.await {
                return false;
            }
        }
        true
    }

    fn close_trashed_tabs(&mut self, path: &String, discard: Option<&[String]>, window: &mut Window, cx: &mut Context<Self>) {
        let mut gone = tabs_under(self.panes.all_tabs().iter(), std::slice::from_ref(path));
        if let Some(affected) = discard {
            gone.extend(tabs_under(affected.iter(), std::slice::from_ref(path)));
            gone.sort();
            gone.dedup();
        }
        if let Some(trash) = &mut self.trash {
            trash.paths.retain(|pending| pending != path);
        }
        self.close_tabs(gone, discard.is_some(), window, cx);
    }

    fn fail_trash(&mut self, error: String, cx: &mut Context<Self>) {
        if let Some(trash) = &mut self.trash {
            trash.busy = false;
            trash.error = Some(error);
        }
        cx.notify();
    }
}

fn trash_body(trash: &Trash, unsaved: &[String], ui_locale: &'static str, theme: &Theme) -> Div {
    let message = if trash.busy {
        text::trash_busy(ui_locale).to_owned()
    } else if unsaved.is_empty() {
        text::trash_clean(ui_locale).to_owned()
    } else {
        fill(text::trash_dirty(ui_locale), &[("count", &unsaved.len().to_string())])
    };
    div()
        .flex()
        .flex_col()
        .gap(px(12.))
        .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(message))
        .child(path_list(&trash.paths, theme))
        .when(!unsaved.is_empty(), |this| {
            this.child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).font_weight(FontWeight::MEDIUM).child(text::unsaved_files(ui_locale)))
                .child(path_list(unsaved, theme))
        })
        .when_some(trash.error.clone(), |this, error| this.child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.error).child(error)))
}

fn path_list(paths: &[String], theme: &Theme) -> Stateful<Div> {
    div()
        .id(SharedString::from(format!("trash-list-{}", paths.len())))
        .max_h(px(180.))
        .overflow_y_scroll()
        .font_family(theme.mono.clone())
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .children(paths.iter().map(|path| div().py(px(4.)).child(abbreviate_home(path))))
}

fn trash_footer(
    files: &Entity<Files>,
    busy: bool,
    has_unsaved: bool,
    ViewStyle { locale: ui_locale, theme }: ViewStyle<'static, '_>,
) -> Div {
    let run = |save_first: bool| {
        let files = files.clone();
        move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
            files.update(cx, |this, cx| this.run_trash(save_first, window, cx));
        }
    };
    let cancel = {
        let files = files.clone();
        move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
            if !files.read(cx).trash.as_ref().is_some_and(|trash| trash.busy) {
                files.update(cx, |this, _| this.trash = None);
                window.close_dialog(cx);
            }
        }
    };
    let footer = div().flex().flex_wrap().justify_end().gap(px(8.)).child(
        button("trash-cancel", text::cancel(ui_locale), ButtonStyle { tone: Tone::Ghost, is_compact: false, theme })
            .when(!busy, |this| this.on_click(cancel)),
    );
    if !has_unsaved {
        return footer.child(
            button("trash-do", text::trash_do(ui_locale), ButtonStyle { tone: Tone::Danger, is_compact: false, theme })
                .when(!busy, |this| this.on_click(run(true))),
        );
    }
    footer
        .child(
            button("trash-save", text::trash_save(ui_locale), ButtonStyle { tone: Tone::Default, is_compact: false, theme })
                .when(!busy, |this| this.on_click(run(true))),
        )
        .child(
            button("trash-discard", text::trash_discard(ui_locale), ButtonStyle { tone: Tone::Danger, is_compact: false, theme })
                .when(!busy, |this| this.on_click(run(false))),
        )
}
