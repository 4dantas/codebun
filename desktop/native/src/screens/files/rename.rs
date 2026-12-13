use std::ops::Range;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Escape, Input, InputEvent, InputState};
use gpui_kit::component::notification::Notification;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::lsp::{apply_edits, lsp_position};
use super::model::relative;
use super::ui::{Tone, button, file_icon};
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

struct FileRename {
    path: String,
    edits: Vec<Value>,
    original_text: String,
    disk_mtime: Option<f64>,
}

enum RenameStage {
    Typing,
    Waiting,
    Review(Vec<FileRename>),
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
    _subscription: Subscription,
}

impl Files {
    pub(super) fn rename_symbol(&mut self, window: &mut Window, cx: &mut Context<Self>) {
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
                _subscription: subscription,
            }
        });
        self.rename = Some(view);
        cx.notify();
    }

    fn rename_changes(&mut self, path: &str, new_name: &str, cx: &mut Context<Self>) -> Option<Task<Result<Vec<FileRename>, String>>> {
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
        let open_texts = self.open_tab_texts(cx);
        let model = self.model.clone();
        let locale = model.read(cx).store.locale().to_owned();
        Some(cx.spawn(async move |_, cx| {
            let edits_by_path = reply.await?;
            let mut changes = Vec::new();
            for (path, edits) in edits_by_path.as_object().into_iter().flatten() {
                let Some(edits) = edits.as_array().filter(|edits| !edits.is_empty()).cloned() else { continue };
                let (original_text, disk_mtime) = match open_texts.get(path) {
                    Some(text) => (text.clone(), None),
                    None => {
                        let read = cx.update(|cx| model.read(cx).call("fileRead", json!({ "path": path }), cx));
                        let disk = read.await?;
                        read_rename_target(path, &disk, &locale)?
                    }
                };
                changes.push(FileRename { path: path.clone(), edits, original_text, disk_mtime });
            }
            changes.sort_by(|a, b| a.path.cmp(&b.path));
            Ok(changes)
        }))
    }

    fn apply_rename(&mut self, changes: Vec<FileRename>, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale().to_owned();
        let has_stale_change = changes.iter().any(|change| {
            let Some(tab) = self.tabs.get(&change.path) else { return change.disk_mtime.is_none() };
            let tab = tab.read(cx);
            !tab.takes_edits() || tab.text(cx).is_some_and(|text| text != change.original_text)
        });
        if has_stale_change {
            let message = pick(&locale, "Nada foi renomeado: um arquivo aberto mudou ou não aceita edição.", "Nothing renamed: an open file changed or is read-only.");
            window.push_notification(Notification::error(message), cx);
            return;
        }
        let mut writes = Vec::new();
        for change in changes {
            let after = apply_edits(&change.original_text, &change.edits);
            let editor = self.tabs.get(&change.path).and_then(|tab| tab.read(cx).editor_state());
            if let Some(editor) = editor {
                editor.update(cx, |editor, cx| {
                    let at = editor.cursor_position();
                    let scroll = editor.scroll_offset();
                    editor.replace_all(after, window, cx);
                    editor.set_cursor_position(at, window, cx);
                    editor.set_scroll_offset(scroll, cx);
                });
            } else {
                let Some(mtime) = change.disk_mtime else { continue };
                let input = json!({ "path": change.path, "text": after, "expectedMtimeMs": mtime });
                writes.push((change.path, self.model.read(cx).call("fileSave", input, cx)));
            }
        }
        self.focus_active(window, cx);
        cx.spawn_in(window, async move |this, cx| {
            for (path, write) in writes {
                if let Err(error) = write.await {
                    this.update_in(cx, |_, window, cx| window.push_notification(Notification::error(format!("{path}: {error}")), cx)).ok();
                }
            }
            this.update_in(cx, |this, window, cx| this.refresh_from_disk(window, cx)).ok();
        })
        .detach();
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
        self.stage = RenameStage::Waiting;
        self.focus.focus(window, cx);
        self.rename_request = Some(cx.spawn_in(window, async move |this, cx| {
            let reply = changes.await;
            this.update_in(cx, |this, window, cx| match reply {
                Ok(changes) if changes.len() > 1 => {
                    this.stage = RenameStage::Review(changes);
                    cx.notify();
                }
                Ok(changes) if changes.is_empty() => {
                    window.push_notification(Notification::info(pick(&this.locale, "Nada para renomear aqui.", "Nothing to rename here.")), cx);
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

    fn finish(&mut self, changes: Vec<FileRename>, window: &mut Window, cx: &mut Context<Self>) {
        let files = self.files.clone();
        window.defer(cx, move |window, cx| {
            files
                .update(cx, |files, cx| {
                    files.rename = None;
                    files.apply_rename(changes, window, cx);
                    cx.notify();
                })
                .ok();
        });
    }

    fn confirm(&mut self, window: &mut Window, cx: &mut Context<Self>) {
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

impl Rename {
    fn key_hints(&self, enter_action: &'static str, theme: &Theme) -> Div {
        div().flex().gap(px(12.)).text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).children([
            crate::design::key_badge::key_hint("Enter", enter_action, theme),
            crate::design::key_badge::key_hint("Esc", pick(&self.locale, "cancela", "cancels"), theme),
        ])
    }

    fn stage_body(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        match &self.stage {
            RenameStage::Typing => div()
                .flex()
                .flex_col()
                .gap(px(6.))
                .w(px(280.))
                .child(Input::new(&self.field).aria_label(pick(&self.locale, "Novo nome", "New name")))
                .child(self.key_hints(pick(&self.locale, "renomeia", "renames"), theme)),
            RenameStage::Waiting => div().w(px(280.)).child(
                div().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle)
                    .child(pick(&self.locale, "Renomeando…", "Renaming…")),
            ),
            RenameStage::Review(changes) => self.review_body(changes, theme, cx),
        }
    }

    fn review_body(&self, changes: &[FileRename], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let edit_count: usize = changes.iter().map(|change| change.edits.len()).sum();
        let title = pick(&self.locale, "{count} mudanças em {files} arquivos", "{count} changes in {files} files")
            .replace("{count}", &edit_count.to_string())
            .replace("{files}", &changes.len().to_string());
        let root = self.files.upgrade().map(|files| files.read(cx).active_root.clone()).unwrap_or_default();
        let rows = changes.iter().map(|change| Self::review_row(change, &root, theme));
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .w(px(420.))
            .child(div().font_weight(FontWeight::MEDIUM).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(title))
            .child(div().id("rename-files").flex().flex_col().max_h(px(240.)).overflow_y_scroll().children(rows))
            .child(self.review_actions(theme, cx))
    }

    fn review_row(change: &FileRename, root: &str, theme: &Theme) -> Div {
        let name = relative(&change.path, root).to_owned();
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(6.))
            .h(theme.control.xs)
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(file_icon(&name, theme.icon.sm, theme))
            .child(div().flex_1().min_w_0().truncate().child(name))
            .child(div().text_color(theme.subtle).child(change.edits.len().to_string()))
    }

    fn review_actions(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        div()
            .flex()
            .items_center()
            .justify_end()
            .gap(px(8.))
            .child(div().flex_1().child(self.key_hints(pick(&self.locale, "aplica", "applies"), theme)))
            .child(
                button("rename-cancel", pick(&self.locale, "Cancelar", "Cancel"), Tone::Ghost, true, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.close(true, window, cx))),
            )
            .child(
                button("rename-apply", pick(&self.locale, "Aplicar", "Apply"), Tone::Primary, true, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.confirm(window, cx))),
            )
    }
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
mod tests {
    use std::time::Duration;

    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::json;

    use super::super::Files;
    use super::{RenameStage, read_rename_target, word_at};
    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use crate::design::theme::Theme;

    #[test]
    fn rename_target_errors_use_only_the_current_locale() {
        for disk in [json!({"binary": true}), json!({"truncated": true})] {
            assert_eq!(read_rename_target("file.ts", &disk, "pt").unwrap_err(), "file.ts: grande demais ou binário");
            assert_eq!(read_rename_target("file.ts", &disk, "en").unwrap_err(), "file.ts: too large or binary");
        }
    }

    #[test]
    fn a_rename_over_two_files_is_reviewed_then_applied() {
        let edit = json!([{ "range": { "start": { "line": 0, "character": 4 }, "end": { "line": 0, "character": 7 } }, "newText": "sum" }]);
        let replay_answers = json!({"answers": {
            "fileRead": {"size": 12, "mtimeMs": 1, "binary": false, "truncated": false, "text": "let tot = 1;"},
            "plugin:lsp.open": {"server": "typescript"},
            "plugin:lsp.rename": {"/nowhere/a.ts": edit.clone(), "/nowhere/b.ts": edit},
            "fileSave": 2,
        }});
        let path = "/nowhere/a.ts".to_owned();
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"features": {"lsp": true}}));
            super::super::init(cx);
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Files::new(model.clone(), window, cx))
            })
            .unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(300));
                let draw = |cx: &mut gpui_kit::App| {
                    window.update(cx, |_, window, cx| window.draw(cx).clear(cx)).unwrap();
                };
                cx.update(|cx| window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![path.clone()], false, window, cx))).unwrap());
                pause().await;
                cx.update(|cx| {
                    draw(cx);
                    window
                        .update(cx, |_, window, cx| {
                            files.update(cx, |files, cx| {
                                files.tabs[&path].clone().update(cx, |tab, cx| tab.go_to(1, 6, window, cx));
                                files.rename_symbol(window, cx);
                            })
                        })
                        .unwrap();
                    let view = files.read(cx).rename.clone().expect("the field opens");
                    assert_eq!(view.read(cx).original_name, "tot");
                    draw(cx);
                    window
                        .update(cx, |_, window, cx| {
                            view.update(cx, |view, cx| {
                                view.field.update(cx, |field, cx| field.set_value("sum", window, cx));
                                view.ask(window, cx);
                            })
                        })
                        .unwrap();
                });
                pause().await;
                cx.update(|cx| {
                    draw(cx);
                    let view = files.read(cx).rename.clone().expect("two files are listed first");
                    assert!(matches!(&view.read(cx).stage, RenameStage::Review(changes) if changes.len() == 2));
                    assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let tot = 1;"));
                    window.update(cx, |_, window, cx| view.update(cx, |view, cx| view.confirm(window, cx))).unwrap();
                });
                pause().await;
                cx.update(|cx| {
                    draw(cx);
                    assert!(files.read(cx).rename.is_none());
                    assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let sum = 1;"));
                    assert!(files.read(cx).tabs[&path].read(cx).dirty);
                    done.send(()).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    #[test]
    fn the_word_under_or_before_the_caret() {
        let text = "let ação_$1 = f(x);";
        let word = |at| word_at(text, at).map(|(_, word)| word);
        assert_eq!(word(4).as_deref(), Some("ação_$1"));
        assert_eq!(word(text.find(" =").unwrap()).as_deref(), Some("ação_$1"));
        assert_eq!(word(text.find('x').unwrap()).as_deref(), Some("x"));
        assert_eq!(word(text.find("= ").unwrap()), None);
        assert_eq!(word_at("a 12 b", 3), None);
        assert_eq!(word_at("", 5), None);
    }
}
