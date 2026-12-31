#[cfg(test)]
use crate::design::WindowScope;
use crate::screens::files::ui::ButtonStyle;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::notification::Notification;
use serde_json::{Value, json};

use super::*;
use super::loading::{FILE_OUTSIDE_PROJECT, parse_disk};
use crate::screens::files::storage::TextFormat;
use crate::host::bridge::RequestError;
use crate::screens::files::model::apply_tidy_rules;
use crate::screens::files::ui::{Tone, button, fill, frame};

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
        self.save_text(overwrite, window, cx)
    }

    fn save_text(&mut self, overwrite: Option<f64>, window: &mut Window, cx: &mut Context<Self>) -> Task<bool> {
        if self.missing {
            return self.recheck_original_before_saving(overwrite, window, cx);
        }
        if self.conflict.is_some() && overwrite.is_none() {
            return Task::ready(false);
        }
        if !self.text_dirty && overwrite.is_none() {
            return Task::ready(true);
        }
        let options = self.options(cx);
        if self.conflict.is_none() && self.lsp.is_some() && (options.format || options.fix_all || options.organize_imports) {
            return self.save_with_actions(options, overwrite, window, cx);
        }
        self.write(overwrite, window, cx)
    }

    fn recheck_original_before_saving(&mut self, overwrite: Option<f64>, window: &mut Window, cx: &mut Context<Self>) -> Task<bool> {
        self.saving = true;
        let read = self.model.read(cx).call_with_error_code("fileRead", json!({ "path": self.path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let disk = parse_disk(read.await);
            let Ok(save) = this.update_in(cx, |this, window, cx| {
                this.saving = false;
                cx.notify();
                match disk {
                    Ok(disk) => {
                        this.missing = false;
                        if disk.binary || disk.truncated || disk.text != this.base.text || this.base.format.is_some_and(|format| disk.format != Some(format)) {
                            this.conflict = Some(disk);
                            return Task::ready(false);
                        }
                        this.base.mtime_ms = disk.mtime_ms;
                        this.base.format = disk.format;
                        this.conflict = None;
                        this.save(overwrite.map(|_| disk.mtime_ms), window, cx)
                    }
                    Err(error) => {
                        if error.has_code("ENOENT") {
                            this.save_as(window, cx);
                        } else {
                            this.notify_save_failure(error, window, cx);
                        }
                        Task::ready(false)
                    }
                }
            }) else { return false };
            save.await
        })
    }

    pub(in crate::screens::files) fn restore_latin1_after_undo(&mut self, cx: &App) {
        if let Some(text) = self.text(cx) {
            self.base.format = TextFormat::after_undo(self.base.format, true, &text);
        }
    }

    #[cfg(test)]
    pub(in crate::screens::files) fn saves_in_latin1(&self) -> bool {
        self.base.format.is_some_and(|format| format.encoding == crate::screens::files::storage::TextEncoding::Latin1)
    }

    pub(super) fn write(&mut self, overwrite: Option<f64>, window: &mut Window, cx: &mut Context<Self>) -> Task<bool> {
        let Some(editor) = self.editor.clone() else { return Task::ready(false) };
        let current = editor.read(cx).value().to_string();
        let tidied = apply_tidy_rules(&current, self.tidy_rules);
        if tidied != current {
            replace_keeping_view(&editor, tidied.clone(), window, cx);
        }
        self.saving = true;
        let mtime = overwrite.unwrap_or(self.base.mtime_ms);
        let format = overwrite.and_then(|_| self.conflict.as_ref().and_then(|disk| disk.format)).or(self.base.format);
        let save = self.model.read(cx).call_with_error_code("fileSave", json!({ "path": self.path, "text": tidied, "expectedMtimeMs": mtime, "format": format }), cx);
        let path = self.path.clone();
        let model = self.model.clone();
        cx.spawn_in(window, async move |this, cx| {
            match save.await {
                Ok(saved_mtime) => {
                    let mtime = saved_mtime.as_f64().unwrap_or(mtime);
                    return this.update(cx, |this, cx| this.finish_save(Base { text: tidied, mtime_ms: mtime, format }, cx)).unwrap_or(false);
                }
                Err(error) if error.has_code("FILE_CHANGED") => {
                    let Ok(read) = cx.update(|_, cx| model.read(cx).call_with_error_code("fileRead", json!({ "path": path }), cx)) else { return false };
                    let disk = parse_disk(read.await);
                    this.update_in(cx, |this, window, cx| match disk {
                        Ok(disk) => {
                            this.saving = false;
                            this.conflict = Some(disk);
                            cx.notify();
                        }
                        Err(error) => this.report_save_failure(error, window, cx),
                    }).ok();
                }
                Err(error) => {
                    this.update_in(cx, |this, window, cx| this.report_save_failure(error, window, cx)).ok();
                }
            }
            false
        })
    }

    fn finish_save(&mut self, base: Base, cx: &mut Context<Self>) -> bool {
        self.saving = false;
        self.base = base;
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

    fn report_save_failure(&mut self, failure: RequestError, window: &mut Window, cx: &mut Context<Self>) {
        self.saving = false;
        if failure.has_code("ENOENT") {
            self.missing = true;
            self.conflict = None;
        } else {
            self.notify_save_failure(failure, window, cx);
        }
        cx.notify();
    }

    fn save_failure_message(&self, failure: RequestError, ui_locale: &'static str) -> String {
        if failure.has_code(FILE_OUTSIDE_PROJECT) {
            fill(text::outside_access_lost(ui_locale), &[("name", &self.name)])
        } else {
            failure.message
        }
    }

    fn notify_save_failure(&self, failure: RequestError, window: &mut Window, cx: &mut Context<Self>) {
        let message = self.save_failure_message(failure, self.ui_locale(cx));
        window.push_notification(Notification::error(message), cx);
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
                            button(
                                "save-as-cancel",
                                text::cancel(ui_locale),
                                ButtonStyle { tone: Tone::Ghost, is_compact: false, theme: &theme },
                            )
                            .on_click(|_, window, cx| window.close_dialog(cx)),
                        )
                        .child(
                            button(
                                "save-as-ok",
                                text::save_as_folder(ui_locale),
                                ButtonStyle { tone: Tone::Primary, is_compact: false, theme: &theme },
                            )
                            .on_click(move |_, window, cx| {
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

    pub(in crate::screens::files) fn write_copy(&mut self, name: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(text) = self.text(cx) else { return };
        self.saving = true;
        let task = self.call("fileSaveAs", json!({ "sourcePath": self.path, "text": text, "suggestedName": name, "format": self.base.format }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = task.await;
            this.update_in(cx, |this, window, cx| {
                this.saving = false;
                match answer {
                    Ok(Value::Object(copy)) => {
                        let path = copy.get("path").and_then(Value::as_str).unwrap_or_default().to_owned();
                        if this.text_dirty {
                            this.save_draft(cx);
                        }
                        this.saved_as = Some(path.clone());
                        cx.emit(TabEvent::SavedCopy(path));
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
    fn failed_write_reports_the_error_without_converting_it_to_a_conflict() {
        use crate::host::bridge::Bridge;
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge.clone(), inbound, cx));
            let (window, tab) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| FileTab::new(model, "/nowhere/failed-save.txt".into(), false, WindowScope { window, cx }))
            }).unwrap();
            bridge.reply_to_test_request(&requests, "fileRead", json!({"result":{"size":4,"mtimeMs":1,"binary":false,"truncated":false,"text":"disk"}}));
            cx.spawn(async move |cx| {
                cx.background_executor().timer(Duration::from_millis(100)).await;
                let save = cx.update(|cx| window.update(cx, |_, window, cx| tab.update(cx, |tab, cx| {
                    replace_keeping_view(tab.editor.as_ref().unwrap(), "edit".into(), window, cx);
                    tab.text_dirty = true;
                    tab.write(None, window, cx)
                })).unwrap());
                bridge.reply_to_test_request(&requests, "fileSave", json!({"error":"Disco cheio","errorCode":"ENOSPC"}));
                assert!(!save.await);
                cx.update(|cx| {
                    let tab = tab.read(cx);
                    done.send((tab.text_dirty, tab.conflict.is_none(), tab.missing)).unwrap();
                    cx.quit();
                });
            }).detach();
        });
        assert_eq!(finished.try_recv().unwrap(), (true, true, false));
    }

    #[test]
    fn save_runs_source_edits_before_formatting_the_updated_buffer() {
        use crate::host::bridge::Bridge;
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let edit = |start, end, text: &str| json!({
                "range":{"start":{"line":0,"character":start},"end":{"line":0,"character":end}},"newText":text
            });
            let state = json!({"answers":{
                "fileRead":{"size":1,"mtimeMs":1,"binary":false,"truncated":false,"text":"a"},
                "plugin:lsp.open":{"server":"typescript"},
                "plugin:lsp.codeAction":[{"title":"Fix","kind":"source.fixAll"}],
                "plugin:lsp.codeActionApply":{"/nowhere/actions.ts":[edit(0, 1, "fixed")]},
                "plugin:lsp.format":[edit(5, 5, ";")],
                "fileSave":2
            }});
            let (bridge, _) = Bridge::replay(state, Vec::new(), std::time::Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"features":{"lsp":true}}));
            let (window, tab) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| FileTab::new(model, "/nowhere/actions.ts".into(), false, WindowScope { window, cx }))
            }).unwrap();
            cx.spawn(async move |cx| {
                let save = cx.update(|cx| window.update(cx, |_, window, cx| tab.update(cx, |tab, cx| {
                    replace_keeping_view(tab.editor.as_ref().unwrap(), "b".into(), window, cx);
                    tab.text_dirty = true;
                    let mut options = tab.options(cx);
                    options.fix_all = true;
                    options.format = true;
                    tab.save_with_actions(options, None, window, cx)
                })).unwrap());
                let saved = save.await;
                cx.update(|cx| {
                    done.send((saved, tab.read(cx).base.text.clone())).unwrap();
                    cx.quit();
                });
            }).detach();
        });
        let (saved, text) = finished.try_recv().unwrap();
        assert!(saved);
        assert_eq!(text.trim(), "fixed;");
    }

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
                cx.new(|cx| FileTab::new(model, "/nowhere/returned.txt".into(), false, WindowScope { window, cx }))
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
    fn a_lost_access_shows_the_draft_and_says_how_to_reopen() {
        use crate::host::bridge::Bridge;
        use crate::screens::files::storage::Draft;
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge.clone(), inbound, cx));
            let path = "/outside/lost-access-notes.txt";
            let storage = Storage::default();
            storage.write_draft(&Draft::new(path, "typed".into(), Base { text: "disk".into(), mtime_ms: 1., format: None })).unwrap();
            let (window, tab) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| FileTab::new(model, path.into(), true, WindowScope { window, cx }))
            }).unwrap();
            bridge.reply_to_test_request(&requests, "fileRead", json!({"error":"Caminho de arquivo inválido.","errorCode":"FILE_OUTSIDE_PROJECT"}));
            cx.spawn(async move |cx| {
                cx.background_executor().timer(Duration::from_millis(100)).await;
                cx.update(|cx| {
                    let _ = window.update(cx, |_, _, cx| {
                        let tab = tab.read(cx);
                        let failure = RequestError { message: "raw".into(), code: Some(FILE_OUTSIDE_PROJECT.into()) };
                        done.send((tab.recovery.is_some(), tab.missing, tab.save_failure_message(failure, "pt"))).unwrap();
                    });
                    storage.discard_draft(path).ok();
                    cx.quit();
                });
            }).detach();
        });
        let (has_draft, is_missing, message) = finished.try_recv().unwrap();
        assert!(has_draft && is_missing);
        assert!(message.contains("lost-access-notes.txt") && message.contains("Arquivo › Abrir…"), "{message}");
    }
}
