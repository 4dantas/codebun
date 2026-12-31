mod review;

use std::ops::Range;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Escape, Input, InputEvent, InputState};
use gpui_kit::component::notification::Notification;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::lsp::lsp_position;
use super::workspace_edits::FileChange;
use crate::design::kit;
use super::model::relative;
use super::ui::file_icon;
use super::Files;
use crate::design::i18n::pick;
use crate::design::theme::Theme;

actions!(rename, [RenameSymbol, Apply, Cancel]);

pub(super) fn bind(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("f2", RenameSymbol, Some("Files")),
        KeyBinding::new("enter", Apply, Some("RenamePreview")),
        KeyBinding::new("escape", Cancel, Some("RenamePreview")),
    ]);
}

pub(super) fn word_at(text: &str, offset: usize) -> Option<(Range<usize>, String)> {
    let is_word_char = |c: char| c.is_alphanumeric() || c == '_' || c == '$';
    let offset = offset.min(text.len());
    let start = offset - text.get(..offset)?.chars().rev().take_while(|c| is_word_char(*c)).map(char::len_utf8).sum::<usize>();
    let end = offset + text[offset..].chars().take_while(|c| is_word_char(*c)).map(char::len_utf8).sum::<usize>();
    let word = &text[start..end];
    (!word.is_empty() && !word.starts_with(|c: char| c.is_ascii_digit())).then(|| (start..end, word.to_owned()))
}

enum RenameStage {
    Typing,
    Waiting,
    Review(Vec<FileChange>),
}

pub struct Rename {
    files: WeakEntity<Files>,
    path: String,
    original_name: String,
    field: Entity<InputState>,
    stage: RenameStage,
    position: Point<Pixels>,
    focus: FocusHandle,
    locale: String,
    rename_request: Option<Task<()>>,
    _subscription: Option<Subscription>,
}

impl Files {
    pub(super) fn rename_symbol(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.refactoring.is_busy || self.rename.is_some() { return }
        let Some(tab) = self.active() else { return };
        let locale = self.model.read(cx).store.locale().to_owned();
        let Some((editor, _)) = tab.read(cx).language_server().filter(|_| tab.read(cx).takes_edits()) else {
            let message = pick(
                &locale,
                "Renomear precisa de um servidor de linguagem. Use Ctrl+D ou a busca (Ctrl+Shift+F).",
                "Rename needs a language server. Use Ctrl+D or search (Ctrl+Shift+F).",
            );
            window.push_notification(crate::design::key_badge::key_notice(message), cx);
            return;
        };
        let editor_state = editor.read(cx);
        let Some((range, original_name)) = word_at(&editor_state.text().to_string(), editor_state.cursor()) else { return };
        let bounds = editor_state.range_to_bounds(&range).unwrap_or_default();
        let position = point(bounds.left(), bounds.bottom() + px(4.));
        let field = cx.new(|cx| InputState::new(window, cx).default_value(original_name.clone()));
        field.update(cx, |field, cx| {
            field.focus(window, cx);
            field.select_all(window, cx);
        });
        let files = cx.entity().downgrade();
        let path = tab.read(cx).path.clone();
        let view = cx.new(|cx| {
            let subscription = cx.subscribe_in(&field, window, |this: &mut Rename, _, event: &InputEvent, window, cx| match event {
                InputEvent::PressEnter { .. } => this.ask(window, cx),
                InputEvent::Blur if matches!(this.stage, RenameStage::Typing) => this.close(false, window, cx),
                _ => {}
            });
            Rename {
                files,
                path,
                original_name,
                field,
                stage: RenameStage::Typing,
                position,
                focus: cx.focus_handle(),
                locale,
                rename_request: None,
                _subscription: Some(subscription),
            }
        });
        self.rename = Some(view);
        cx.notify();
    }

    fn rename_changes(&mut self, path: &str, new_name: &str, cx: &mut Context<Self>) -> Option<Task<Result<Vec<FileChange>, String>>> {
        let tab = self.tabs.get(path)?.clone();
        let (editor, client) = tab.read(cx).language_server()?;
        for other in self.tabs.values() {
            if let Some((editor, client)) = other.read(cx).language_server() {
                client.sync(&editor.read(cx).value(), cx);
            }
        }
        let editor_state = editor.read(cx);
        let (line, character) = lsp_position(editor_state.text(), editor_state.cursor());
        let reply = client.request("rename", json!({ "path": path, "line": line, "character": character, "newName": new_name }), cx);
        Some(self.prepare_changes(reply, cx))
    }

    fn prepare_changes(&self, reply: Task<Result<Value, String>>, cx: &mut Context<Self>) -> Task<Result<Vec<FileChange>, String>> {
        let open_texts = self.open_tab_texts(cx);
        let model = self.model.clone();
        let locale = model.read(cx).store.locale().to_owned();
        cx.spawn(async move |_, cx| {
            let edits_by_path = reply.await?;
            let mut changes = Vec::new();
            for (path, edits) in edits_by_path.as_object().into_iter().flatten() {
                let Some(edits) = edits.as_array().filter(|edits| !edits.is_empty()).cloned() else { continue };
                let (original_text, disk_mtime, format) = match open_texts.get(path) {
                    Some(text) => (text.clone(), None, None),
                    None => {
                        let read = cx.update(|cx| model.read(cx).call("fileRead", json!({ "path": path }), cx));
                        let disk = read.await?;
                        let (text, mtime) = read_rename_target(path, &disk, &locale)?;
                        (text, mtime, serde_json::from_value(disk["format"].clone()).ok())
                    }
                };
                let change = FileChange::from_edits(path.clone(), edits, original_text, disk_mtime).map_err(|path| {
                    let note = pick(&locale, "Alterações incompatíveis", "Conflicting edits");
                    format!("{note} · {path}")
                })?;
                changes.push(change.with_disk_format(format));
            }
            changes.sort_by(|a, b| a.path.cmp(&b.path));
            Ok(changes)
        })
    }

    pub(super) fn review_code_action(&mut self, tab: &Entity<super::FileTab>, action: &Value, window: &mut Window, cx: &mut Context<Self>) {
        if self.rename.is_some() || self.refactoring.is_busy { return }
        let source = tab.read(cx);
        let Some((editor, client)) = source.language_server().filter(|_| source.takes_edits()) else { return };
        client.sync(&editor.read(cx).value(), cx);
        let reply = client.request("codeActionApply", json!({"path": source.path, "action": action}), cx);
        self.review_edits(tab, reply, window, cx);
    }

    pub(super) fn review_edits(&mut self, tab: &Entity<super::FileTab>, reply: Task<Result<Value, String>>, window: &mut Window, cx: &mut Context<Self>) {
        if self.rename.is_some() || self.refactoring.is_busy { return }
        let tab = tab.read(cx);
        let Some(editor) = tab.editor_state().filter(|_| tab.takes_edits()) else { return };
        let state = editor.read(cx);
        let bounds = state.range_to_bounds(&(state.cursor()..state.cursor())).unwrap_or_default();
        let position = point(bounds.left(), bounds.bottom() + px(4.));
        let path = tab.path.clone();
        let changes = self.prepare_changes(reply, cx);
        let files = cx.weak_entity();
        let locale = self.ui_locale(cx).to_owned();
        let view = cx.new(|cx| {
            let mut review = Rename {
                files, path, locale, position,
                original_name: String::new(),
                field: cx.new(|cx| InputState::new(window, cx)),
                stage: RenameStage::Waiting,
                focus: cx.focus_handle(),
                rename_request: None,
                _subscription: None,
            };
            review.wait_for_changes(changes, window, cx);
            review
        });
        self.rename = Some(view);
        cx.notify();
    }
}

fn read_rename_target(path: &str, disk: &Value, locale: &str) -> Result<(String, Option<f64>), String> {
    if disk["truncated"] == true || disk["binary"] == true {
        let reason = pick(locale, "grande demais ou binário", "too large or binary");
        return Err(format!("{path}: {reason}"));
    }
    Ok((disk["text"].as_str().unwrap_or_default().to_owned(), disk["mtimeMs"].as_f64()))
}

impl Rename {
    fn ask(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !matches!(self.stage, RenameStage::Typing) {
            return;
        }
        let new_name = self.field.read(cx).value().trim().to_owned();
        if new_name.is_empty() || new_name == self.original_name {
            return self.close(true, window, cx);
        }
        let path = self.path.clone();
        let Ok(Some(changes)) = self.files.update(cx, |files, cx| files.rename_changes(&path, &new_name, cx)) else {
            return self.close(true, window, cx);
        };
        self.wait_for_changes(changes, window, cx);
    }

    fn wait_for_changes(&mut self, changes: Task<Result<Vec<FileChange>, String>>, window: &mut Window, cx: &mut Context<Self>) {
        self.stage = RenameStage::Waiting;
        self.focus.focus(window, cx);
        self.rename_request = Some(cx.spawn_in(window, async move |this, cx| {
            let reply = changes.await;
            this.update_in(cx, |this, window, cx| match reply {
                Ok(changes) if changes.len() > 1 || changes.first().is_some_and(|change| change.path != this.path) => {
                    this.stage = RenameStage::Review(changes);
                    cx.notify();
                }
                Ok(changes) if changes.is_empty() => {
                    if !this.original_name.is_empty() {
                        window.push_notification(Notification::info(pick(&this.locale, "Nada para renomear aqui.", "Nothing to rename here.")), cx);
                    }
                    this.close(true, window, cx);
                }
                Ok(changes) => this.finish(changes, window, cx),
                Err(error) => {
                    window.push_notification(Notification::error(error), cx);
                    this.close(true, window, cx);
                }
            })
            .ok();
        }));
        cx.notify();
    }

    fn finish(&mut self, changes: Vec<FileChange>, window: &mut Window, cx: &mut Context<Self>) {
        let files = self.files.clone();
        window.defer(cx, move |window, cx| {
            files
                .update(cx, |files, cx| {
                    files.rename = None;
                    files.apply_changes(changes, window, cx);
                    cx.notify();
                })
                .ok();
        });
    }

    fn confirm(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(&self.stage, RenameStage::Review(changes) if changes.iter().all(|change| change.selected_count() == 0)) {
            return;
        }
        match std::mem::replace(&mut self.stage, RenameStage::Waiting) {
            RenameStage::Review(changes) => self.finish(changes, window, cx),
            other => self.stage = other,
        }
    }

    fn close(&mut self, should_refocus: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.rename_request = None;
        let files = self.files.clone();
        window.defer(cx, move |window, cx| {
            files
                .update(cx, |files, cx| {
                    files.rename = None;
                    if should_refocus {
                        files.focus_active(window, cx);
                    }
                    cx.notify();
                })
                .ok();
        });
    }
}

struct ReviewEntry<'a> {
    index: usize,
    change: &'a FileChange,
    root: &'a str,
}

impl Render for Rename {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let body = self.stage_body(&theme, cx);
        let is_typing = matches!(self.stage, RenameStage::Typing);
        deferred(
            anchored().position(self.position).snap_to_window_with_margin(px(8.)).child(
                div()
                    .id("rename")
                    .when(!is_typing, |this| this.key_context("RenamePreview").track_focus(&self.focus))
                    .occlude()
                    .p(px(8.))
                    .rounded(theme.radius_xl)
                    .border_1()
                    .border_color(theme.line_strong)
                    .bg(theme.overlay)
                    .shadow_lg()
                    .font_family(theme.sans.clone())
                    .text_color(theme.fg)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .capture_action(cx.listener(|this, _: &Escape, window, cx| this.close(true, window, cx)))
                    .on_action(cx.listener(|this, _: &Cancel, window, cx| this.close(true, window, cx)))
                    .on_action(cx.listener(|this, _: &Apply, window, cx| this.confirm(window, cx)))
                    .child(body),
            ),
        )
        .with_priority(2)
    }
}

#[cfg(test)]
mod tests;
