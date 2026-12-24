use serde_json::json;

use super::file_kind::{has_external_preview, is_pdf};
use crate::conversation::media::{picture_format, playback_type};
use super::*;
use crate::host::bridge::RequestError;
use crate::screens::files::review;

pub(super) const FILE_OUTSIDE_PROJECT: &str = "FILE_OUTSIDE_PROJECT";

pub(super) fn parse_disk(reply: Result<serde_json::Value, RequestError>) -> Result<Disk, RequestError> {
    reply.and_then(|disk| parse::<Disk>(disk).map_err(|message| RequestError { message, code: None }))
}

impl FileTab {
    pub fn start(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.load_generation += 1;
        self.clear_annotations(cx);
        self.load = Load::Loading;
        self.drop_document(cx);
        self.missing = false;
        self.saved_as = None;
        self.conflict = None;
        self.recovery = None;
        self.recovery_disk = None;
        match picture_format(&self.name) {
            Some(format) => self.load_picture(format, window, cx),
            None => self.load_file(window, cx),
        }
    }

    fn load_picture(&mut self, format: ImageFormat, window: &mut Window, cx: &mut Context<Self>) {
        let generation = self.load_generation;
        let read = self.call("fileRead", json!({ "path": self.path }), cx);
        let image_request = self.call("readFileBase64", json!({ "path": self.path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let (disk, image_reply) = (read.await, image_request.await);
            this.update(cx, |this, cx| {
                if this.load_generation != generation {
                    return;
                }
                this.load = match (disk.and_then(parse::<Disk>), image_reply) {
                    (Ok(disk), Ok(encoded_image)) => {
                        this.base.mtime_ms = disk.mtime_ms;
                        match encoded_image.as_str().and_then(base64) {
                            Some(bytes) => {
                                let source = std::sync::Arc::new(Image::from_bytes(format, bytes));
                                let viewer = ImageViewer::new(Media::new(&this.model, &this.path), source.into(), cx);
                                Load::Image { viewer, size: disk.size }
                            }
                            None => Load::Binary { size: disk.size },
                        }
                    }
                    (Err(error), _) | (_, Err(error)) => this.failed(error),
                };
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn load_file(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let generation = self.load_generation;
        let is_media = playback_type(&self.name).is_some();
        let read = self.model.read(cx).call_with_error_code("fileRead", json!({ "path": self.path, "metadataOnly": is_media }), cx);
        let draft = self.storage.read_draft(&self.path);
        let is_lsp_on = self.model.read(cx).store.snapshot.pointer("/features/lsp").and_then(Value::as_bool).unwrap_or(false);
        cx.spawn_in(window, async move |this, cx| {
            let disk = parse_disk(read.await);
            this.update_in(cx, |this, window, cx| {
                if this.load_generation != generation {
                    return;
                }
                this.is_access_lost = disk.as_ref().is_err_and(|error| error.has_code(FILE_OUTSIDE_PROJECT));
                let (disk, is_missing) = match (disk, &draft) {
                    (Ok(disk), _) => (disk, false),
                    (Err(error), Some(draft)) if error.has_code("ENOENT") || error.has_code(FILE_OUTSIDE_PROJECT) => (Disk::from_draft(draft), true),
                    (Err(error), _) => {
                        this.missing = error.has_code("ENOENT");
                        this.load = this.failed(error.message);
                        cx.notify();
                        return;
                    }
                };
                if is_media || is_pdf(&this.name) || disk.binary {
                    this.show_binary(&disk, window, cx);
                } else {
                    this.show_loaded_text(disk, draft, is_missing, is_lsp_on, window, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    fn show_binary(&mut self, disk: &Disk, window: &mut Window, cx: &mut Context<Self>) {
        self.base.mtime_ms = disk.mtime_ms;
        self.load = if playback_type(&self.name).is_some() || is_pdf(&self.name) || has_external_preview(&self.name) {
            let view = crate::screens::previews::document(&self.path, self.model.clone(), window, cx);
            self.watch_board(view.as_ref(), window, cx);
            Load::Document(view)
        } else {
            Load::Binary { size: disk.size }
        };
        cx.notify();
    }

    fn show_loaded_text(&mut self, disk: Disk, draft: Option<Draft>, is_missing: bool, is_lsp_on: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.missing = is_missing;
        self.base = disk.base();
        self.recovery_disk = (!is_missing).then(|| disk.clone());
        let unsaved_draft = draft.filter(|draft| draft.text != disk.text);
        if unsaved_draft.is_none() && !is_missing {
            let _ = self.storage.discard_draft(&self.path);
        }
        if unsaved_draft.is_some() {
            self.mode = Mode::Code;
        }
        self.recovery = unsaved_draft;
        self.tidy_rules = detect_tidy_rules(&disk.text, &self.name);
        self.detected_indent = detect_indent(&disk.text, &self.name);
        self.indent = self.options(cx).indent;
        self.crlf = disk.text.contains("\r\n");
        self.make_editor(&disk.text, disk.truncated || self.recovery.is_some(), window, cx);
        self.load = Load::Text { truncated: disk.truncated, size: disk.size };
        self.show_diagnostics(cx);
        if self.focus_handle.is_focused(window) {
            self.focus(window, cx);
        }
        self.set_dirty(false, cx);
        if is_lsp_on && !disk.truncated {
            self.lsp_open(cx);
        }
        self.refresh_outline_later(Duration::ZERO, cx);
        self.refresh_git_marks(cx);
        cx.emit(TabEvent::Moved { edited: false });
        cx.notify();
    }

    fn failed(&self, error: String) -> Load {
        Load::Error((!self.is_outside_workspace).then_some(error))
    }

    pub(super) fn show_disk_text(&mut self, disk: &Disk, window: &mut Window, cx: &mut Context<Self>) {
        self.conflict = None;
        self.drop_document(cx);
        if disk.binary || self.editor.is_none() {
            return self.start(window, cx);
        }
        self.base = disk.base();
        self.missing = false;
        self.crlf = disk.text.contains("\r\n");
        self.tidy_rules = detect_tidy_rules(&disk.text, &self.name);
        self.detected_indent = detect_indent(&disk.text, &self.name);
        self.indent = self.options(cx).indent;
        if let Some(editor) = &self.editor {
            let text = disk.text.clone();
            editor.update(cx, |editor, cx| {
                let cursor = editor.cursor_position();
                let scroll = editor.scroll_offset();
                editor.set_value(text, window, cx);
                editor.set_tab_size(TabSize { tab_size: self.indent.width, hard_tabs: self.indent.tabs }, cx);
                editor.set_readonly(disk.truncated, cx);
                editor.set_cursor_position(cursor, window, cx);
                editor.set_scroll_offset(scroll, cx);
            });
        }
        review::changed(self, cx);
        self.load = Load::Text { truncated: disk.truncated, size: disk.size };
        self.set_dirty(false, cx);
        self.refresh_outline_later(Duration::ZERO, cx);
        self.refresh_git_marks(cx);
        self.refresh_preview(cx);
        cx.notify();
    }

    pub fn reload_if_disk_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.load {
            Load::Error(_) => return self.start(window, cx),
            Load::Text { .. } => {}
            Load::Document(_) | Load::Image { .. } | Load::Binary { .. } if !self.dirty => return self.restart_if_modified(window, cx),
            _ => return,
        }
        self.refresh_git_marks(cx);
        if self.dirty || self.saving || self.conflict.is_some() || self.recovery.is_some() || self.missing {
            return;
        }
        let (mtime, revision) = (self.base.mtime_ms, self.revision);
        let read = self.call("fileRead", json!({ "path": self.path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let Ok(disk) = read.await.and_then(parse::<Disk>) else { return };
            this.update_in(cx, |this, window, cx| {
                if this.dirty || this.revision != revision || this.base.mtime_ms != mtime || disk.mtime_ms == mtime {
                    return;
                }
                this.show_disk_text(&disk, window, cx);
                this.flash_updated(cx);
            })
            .ok();
        })
        .detach();
    }

    fn restart_if_modified(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mtime = self.base.mtime_ms;
        let read = self.call("fileRead", json!({ "path": self.path, "metadataOnly": true }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let Ok(disk) = read.await.and_then(parse::<Disk>) else { return };
            this.update_in(cx, |this, window, cx| {
                if !this.dirty && this.base.mtime_ms == mtime && disk.mtime_ms != mtime {
                    this.start(window, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    fn flash_updated(&mut self, cx: &mut Context<Self>) {
        self.updated = true;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(CONFIRMATION_FLASH).await;
            this.update(cx, |this, cx| {
                this.updated = false;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn reload_after_conflict(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.conflict.is_none() {
            return;
        }
        self.load_generation += 1;
        let generation = self.load_generation;
        let revision = self.revision;
        let path = self.path.clone();
        let read = self.model.read(cx).call_with_error_code("fileRead", json!({ "path": path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let disk = parse_disk(read.await);
            this.update_in(cx, |this, window, cx| {
                if this.load_generation == generation && this.path == path && this.revision == revision {
                    this.apply_conflict_reload(disk, window, cx);
                }
            }).ok();
        })
        .detach();
    }

    fn apply_conflict_reload(&mut self, disk: Result<Disk, RequestError>, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.conflict.is_none() {
            return;
        }
        match disk {
            Ok(disk) => {
                if self.discard_draft(cx) {
                    self.show_disk_text(&disk, window, cx);
                    self.flash_updated(cx);
                }
            }
            Err(error) if error.has_code("ENOENT") || error.has_code(FILE_OUTSIDE_PROJECT) => {
                self.is_access_lost = error.has_code(FILE_OUTSIDE_PROJECT);
                self.missing = true;
                self.conflict = None;
                cx.notify();
            }
            Err(error) => crate::shell::toast_error(error.message, window, cx),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::bridge::Bridge;
    use core::prelude::rust_2024::test;
    use gpui_kit::platform;

    fn with_conflicted_tab(path: &'static str, verify: impl FnOnce(&mut FileTab, &mut Window, &mut Context<FileTab>) + 'static) {
        let (completed, completion) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let tab = cx.new(|cx| FileTab::new(model, path.into(), false, window, cx));
                tab.update(cx, |tab, cx| {
                    let disk = Disk { size: 4, mtime_ms: 1., binary: false, truncated: false, format: None, text: "disk".into() };
                    tab.show_loaded_text(disk.clone(), None, false, false, window, cx);
                    replace_keeping_view(tab.editor.as_ref().unwrap(), "local".into(), window, cx);
                    tab.set_dirty(true, cx);
                    tab.save_draft(cx);
                    assert!(tab.storage.has_draft(path));
                    tab.conflict = Some(disk);
                    verify(tab, window, cx);
                    tab.discard_draft(cx);
                });
                tab
            }).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| {
                completed.send(()).unwrap();
                cx.quit();
            })).detach();
        });
        completion.try_recv().unwrap();
    }

    #[test]
    fn reloading_a_conflict_clears_the_stored_and_pending_drafts() {
        with_conflicted_tab("/project/reload-success.txt", |tab, window, cx| {
            tab.save_draft_later(cx);
            let disk = Disk { size: 7, mtime_ms: 2., text: "fresh\r\n".into(), ..tab.conflict.clone().unwrap() };
            tab.apply_conflict_reload(Ok(disk), window, cx);
            assert_eq!(tab.text(cx).as_deref(), Some("fresh\r\n"));
            assert!(tab.crlf && !tab.dirty && tab.conflict.is_none());
            assert!(tab.draft_timer.is_none() && !tab.storage.has_draft(&tab.path));
        });
    }

    #[test]
    fn reloading_a_moved_file_preserves_the_draft_and_offers_save_as() {
        with_conflicted_tab("/project/reload-missing.txt", |tab, window, cx| {
            let missing = RequestError { code: Some("ENOENT".into()), message: "Missing".into() };
            tab.apply_conflict_reload(Err(missing), window, cx);
            assert!(tab.missing && !tab.is_access_lost && tab.conflict.is_none());
            assert!(tab.dirty && tab.storage.has_draft(&tab.path));
            assert_eq!(tab.text(cx).as_deref(), Some("local"));
        });
    }
}
