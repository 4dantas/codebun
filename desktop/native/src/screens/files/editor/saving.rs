use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::notification::Notification;
use serde_json::{Value, json};

use super::*;
use crate::screens::files::model::apply_tidy_rules;
use crate::screens::files::ui::{Tone, button, fill, frame};

fn is_missing_file_error(error: &str) -> bool {
    error.starts_with("ENOENT:")
}

impl FileTab {
    fn save_board(&mut self, board: Entity<Board>, cx: &mut Context<Self>) -> Task<bool> {
        let save = board.update(cx, |board, cx| board.save(cx));
        cx.spawn(async move |this, cx| save.await && this.read_with(cx, |this, _| !this.text_dirty).unwrap_or(false))
    }

    pub fn save(&mut self, overwrite: Option<f64>, window: &mut Window, cx: &mut Context<Self>) -> Task<bool> {
        let ui_locale = self.ui_locale(cx);
        if let Some(board) = self.board.as_ref().map(|(board, _)| board.clone()).filter(|_| self.board_dirty(cx)) {
            return self.save_board(board, cx);
        }
        if self.editor.is_none() || !self.editable() || self.saving {
            return Task::ready(false);
        }
        if self.recovery.is_some() {
            window.push_notification(Notification::info(text::draft_pending(ui_locale)), cx);
            return Task::ready(false);
        }
        if self.missing {
            return self.recheck_original_before_saving(overwrite, window, cx);
        }
        if self.conflict.is_some() && overwrite.is_none() {
            return Task::ready(false);
        }
        if !self.text_dirty && overwrite.is_none() {
            return Task::ready(true);
        }
        if self.lsp.is_some() && cx.try_global::<EditorPreferences>().is_some_and(|preferences| preferences.format_on_save) {
            let format = self.format(window, cx);
            self.saving = true;
            return cx.spawn_in(window, async move |this, cx| {
                let _ = format.await;
                let Ok(write) = this.update_in(cx, |this, window, cx| {
                    this.saving = false;
                    this.write(overwrite, window, cx)
                }) else {
                    return false;
                };
                write.await
            });
        }
        self.write(overwrite, window, cx)
    }

    fn recheck_original_before_saving(&mut self, overwrite: Option<f64>, window: &mut Window, cx: &mut Context<Self>) -> Task<bool> {
        self.saving = true;
        let read = self.call("fileRead", json!({ "path": self.path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let disk = read.await.and_then(parse::<Disk>);
            let Ok(save) = this.update_in(cx, |this, window, cx| {
                this.saving = false;
                cx.notify();
                match disk {
                    Ok(disk) => {
                        this.missing = false;
                        if disk.binary || disk.truncated || disk.text != this.base.text {
                            this.conflict = Some(disk);
                            return Task::ready(false);
                        }
                        this.base.mtime_ms = disk.mtime_ms;
                        this.conflict = None;
                        this.save(overwrite.map(|_| disk.mtime_ms), window, cx)
                    }
                    Err(error) => {
                        if is_missing_file_error(&error) {
                            this.save_as(window, cx);
                        } else {
                            window.push_notification(Notification::error(error), cx);
                        }
                        Task::ready(false)
                    }
                }
            }) else { return false };
            save.await
        })
    }

    fn write(&mut self, overwrite: Option<f64>, window: &mut Window, cx: &mut Context<Self>) -> Task<bool> {
        let ui_locale = self.ui_locale(cx);
        let Some(editor) = self.editor.clone() else { return Task::ready(false) };
        let current = editor.read(cx).value().to_string();
        let tidied = apply_tidy_rules(&current, self.tidy_rules);
        if tidied != current {
            replace_keeping_view(&editor, tidied.clone(), window, cx);
        }
        self.saving = true;
        let mtime = overwrite.unwrap_or(self.base.mtime_ms);
        let save = self.call("fileSave", json!({ "path": self.path, "text": tidied, "expectedMtimeMs": mtime }), cx);
        let path = self.path.clone();
        let model = self.model.clone();
        cx.spawn_in(window, async move |this, cx| {
            let failure = match save.await {
                Ok(saved_mtime) => {
                    let mtime = saved_mtime.as_f64().unwrap_or(mtime);
                    return this.update(cx, |this, cx| this.finish_save(tidied, mtime, cx)).unwrap_or(false);
                }
                Err(error) => error,
            };
            let Ok(read) = cx.update(|_, cx| model.read(cx).call("fileRead", json!({ "path": path }), cx)) else { return false };
            let disk = read.await.and_then(parse::<Disk>);
            this.update_in(cx, |this, window, cx| this.report_save_failure(disk, failure, ui_locale, window, cx)).ok();
            false
        })
    }

    fn finish_save(&mut self, text: String, mtime_ms: f64, cx: &mut Context<Self>) -> bool {
        self.saving = false;
        self.base = Base { text, mtime_ms };
        self.conflict = None;
        let dirty = self.text(cx).is_some_and(|current| current != self.base.text);
        self.set_dirty(dirty, cx);
        self.save_draft(cx);
        self.refresh_git_marks(cx);
        if !self.board_dirty(cx) {
            self.drop_document(cx);
        }
        cx.notify();
        !dirty
    }

    fn report_save_failure(&mut self, disk: Result<Disk, String>, failure: String, ui_locale: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        self.saving = false;
        match disk {
            Ok(disk) if disk.mtime_ms != self.base.mtime_ms => self.conflict = Some(disk),
            disk => {
                self.missing = disk.as_ref().is_err_and(|error| is_missing_file_error(error));
                let message = if self.is_outside_workspace && disk.is_err() {
                    fill(text::outside_save(ui_locale), &[("name", basename(&self.path))])
                } else {
                    failure
                };
                window.push_notification(Notification::error(message), cx);
            }
        }
        cx.notify();
    }

    pub fn save_as(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.editor.is_none() || !self.editable() || self.saving || self.recovery.is_some() {
            return;
        }
        let ui_locale = self.ui_locale(cx);
        let theme = Theme::global(cx).clone();
        let input = cx.new(|cx| InputState::new(window, cx).default_value(self.name.clone()));
        let enter = cx.subscribe_in(&input, window, move |this, input, event: &InputEvent, window, cx| {
            if let InputEvent::PressEnter { .. } = event {
                let name = input.read(cx).value().trim().to_owned();
                this.choose_copy_name(name, ui_locale, window, cx);
            }
        });
        self._subscriptions.push(enter);
        let this = cx.entity().downgrade();
        let chosen = input.clone();
        window.open_dialog(cx, move |dialog, window, cx| {
            let focused = chosen.clone();
            window.defer(cx, move |window, cx| focused.focus_handle(cx).focus(window, cx));
            let confirmed = chosen.clone();
            let this = this.clone();
            frame(dialog, text::save_as_title(ui_locale), 420., &theme)
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(8.))
                        .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(text::save_as_name(ui_locale)))
                        .child(Input::new(&chosen))
                        .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(text::save_as_help(ui_locale))),
                )
                .footer(
                    div()
                        .flex()
                        .justify_end()
                        .gap(px(8.))
                        .child(
                            button("save-as-cancel", text::cancel(ui_locale), Tone::Ghost, false, &theme)
                                .on_click(|_, window, cx| window.close_dialog(cx)),
                        )
                        .child(button("save-as-ok", text::save_as_folder(ui_locale), Tone::Primary, false, &theme).on_click(
                            move |_, window, cx| {
                                let name = confirmed.read(cx).value().trim().to_owned();
                                this.update(cx, |this, cx| this.choose_copy_name(name, ui_locale, window, cx)).ok();
                            },
                        )),
                )
        });
    }

    fn choose_copy_name(&mut self, name: String, ui_locale: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        if !crate::screens::files::is_valid_document_name(&name) {
            window.push_notification(Notification::error(text::save_as_invalid(ui_locale)), cx);
            return;
        }
        window.close_dialog(cx);
        self.write_copy(name, window, cx);
    }

    fn write_copy(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(text) = self.text(cx) else { return };
        self.saving = true;
        let task = self.call("fileSaveAs", json!({ "sourcePath": self.path, "text": text, "suggestedName": name }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = task.await;
            this.update_in(cx, |this, window, cx| {
                this.saving = false;
                match answer {
                    Ok(Value::Object(copy)) => {
                        let path = copy.get("path").and_then(Value::as_str).unwrap_or_default().to_owned();
                        this.base = Base { text: text.clone(), mtime_ms: this.base.mtime_ms };
                        let dirty = this.text(cx).is_some_and(|current| current != this.base.text);
                        this.set_dirty(dirty, cx);
                        this.save_draft(cx);
                        this.saved_as = Some(path.clone());
                        cx.emit(TabEvent::Open(path));
                    }
                    Ok(_) => {}
                    Err(error) => window.push_notification(Notification::error(error), cx),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::platform;
    use core::prelude::rust_2024::test;

    #[test]
    fn returned_file_with_unchanged_text_uses_its_new_mtime() {
        use crate::host::bridge::Bridge;
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let state = json!({"answers":{"fileRead":{"size":4,"mtimeMs":2,"binary":false,"truncated":false,"text":"word"},"fileSave":3}});
            let (bridge, _) = Bridge::replay(state, Vec::new(), std::time::Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (window, tab) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| FileTab::new(model, "/nowhere/returned.txt".into(), false, window, cx))
            }).unwrap();
            cx.spawn(async move |cx| {
                let save = cx.update(|cx| {
                    window.update(cx, |_, window, cx| {
                        tab.update(cx, |tab, cx| {
                            let editor = tab.editor.clone().unwrap();
                            replace_keeping_view(&editor, "edited".into(), window, cx);
                            tab.text_dirty = true;
                            tab.base.mtime_ms = 1.;
                            tab.missing = true;
                            tab.save(None, window, cx)
                        })
                    }).unwrap()
                });
                let saved = save.await;
                cx.update(|cx| {
                    let tab = tab.read(cx);
                    done.send((saved, tab.base.mtime_ms, tab.base.text.clone(), tab.conflict.is_some())).unwrap();
                    cx.quit();
                });
            }).detach();
        });
        assert_eq!(finished.try_recv().unwrap(), (true, 3., "edited".to_owned(), false));
    }



    #[test]
    fn a_failed_read_marks_the_original_missing_only_for_enoent() {
        assert!(is_missing_file_error("ENOENT: no such file or directory, open '/project/file.txt'"));
        assert!(!is_missing_file_error("EACCES: permission denied, open '/project/file.txt'"));
        assert!(!is_missing_file_error("invalid file response"));
    }
}
