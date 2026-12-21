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
                    .child(pick(&self.locale, "Preparando alterações…", "Preparing changes…")),
            ),
            RenameStage::Review(changes) => self.review_body(changes, theme, cx),
        }
    }

    fn review_body(&self, changes: &[FileChange], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let edit_count: usize = changes.iter().map(FileChange::selected_count).sum();
        let selected_files = changes.iter().filter(|change| change.selected_count() > 0).count();
        let heading = match (edit_count, selected_files) {
            (1, 1) => pick(&self.locale, "1 mudança em 1 arquivo", "1 change in 1 file"),
            (_, 1) => pick(&self.locale, "{count} mudanças em 1 arquivo", "{count} changes in 1 file"),
            _ => pick(&self.locale, "{count} mudanças em {files} arquivos", "{count} changes in {files} files"),
        };
        let title = heading.replace("{count}", &edit_count.to_string()).replace("{files}", &selected_files.to_string());
        let root = self.files.upgrade().map(|files| files.read(cx).active_root.clone()).unwrap_or_default();
        let selection = Theme { muted: theme.accent, ..theme.clone() };
        let rows = changes.iter().enumerate().map(|(index, change)| self.review_row(index, change, &root, &selection, cx));
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .w(px(420.))
            .child(div().font_weight(FontWeight::MEDIUM).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(title))
            .child(div().id("rename-files").flex().flex_col().max_h(px(240.)).overflow_y_scroll().children(rows))
            .child(self.review_actions(edit_count == 0, theme, cx))
    }

    fn review_row(&self, index: usize, change: &FileChange, root: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let name = relative(&change.path, root).to_owned();
        let selected = change.selected_count();
        let label = format!("{} ({selected}/{})", name, change.edits.len());
        let icon = if selected == 0 { "Square" } else if selected == change.edits.len() { "Check" } else { "Minus" };
        let header = div().flex().items_center().gap(px(6.)).h(theme.control.xs)
            .child(kit::icon_button(("toggle-file", index), icon, name.clone(), theme)
                .aria_label(label.clone())
                .aria_toggled(if selected == 0 { Toggled::False } else if selected == change.edits.len() { Toggled::True } else { Toggled::Mixed })
                .on_click(cx.listener(move |this, _, _, cx| this.select_change(index, None, cx))))
            .child(file_icon(&name, theme.icon.sm, theme))
            .child(div().flex_1().min_w_0().truncate().child(label));
        let rows = change.previews.iter().enumerate().map(|(edit_index, preview)| {
            let selected = change.selected[edit_index];
            let preview = preview.clone();
            let button_id = SharedString::from(format!("select-{index}-{edit_index}"));
            div().flex().items_center().gap(px(6.)).pl(px(12.)).text_size(theme.text_xs.size)
                .child(kit::icon_button(button_id, if selected { "Check" } else { "Square" }, preview.clone(), theme)
                    .aria_toggled(if selected { Toggled::True } else { Toggled::False })
                    .on_click(cx.listener(move |this, _, _, cx| this.select_change(index, Some(edit_index), cx))))
                .child(div().flex_1().min_w_0().truncate().text_color(if selected { theme.fg } else { theme.subtle }).child(preview))
        });
        div().flex().flex_col().flex_shrink_0().font_family(theme.mono.clone()).text_size(theme.text_sm.size)
            .child(header).children(rows)
    }

    fn select_change(&mut self, index: usize, edit: Option<usize>, cx: &mut Context<Self>) {
        if let RenameStage::Review(changes) = &mut self.stage {
            changes[index].toggle(edit);
            cx.notify();
        }
    }

    fn review_actions(&self, empty: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let action_theme = Theme { muted: theme.accent, ..theme.clone() };
        let apply = kit::IconButton::new("rename-apply", "Check", pick(&self.locale, "Aplicar", "Apply"), &action_theme);
        div().flex().items_center().justify_end().gap(px(8.))
            .child(div().flex_1().child(self.key_hints(pick(&self.locale, "aplica", "applies"), theme)))
            .child(kit::icon_button("rename-cancel", "X", pick(&self.locale, "Cancelar", "Cancel"), theme)
                .on_click(cx.listener(|this, _, window, cx| this.close(true, window, cx))))
            .child(kit::disabled_icon_button(apply, empty, cx.listener(|this, _, window, cx| this.confirm(window, cx))))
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
            "plugin:lsp.codeActionApply": {"/nowhere/a.ts": edit.clone(), "/nowhere/b.ts": edit.clone()},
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
                    window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.undo_refactoring(window, cx))).unwrap();
                });
                pause().await;
                cx.update(|cx| {
                    assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let tot = 1;"));
                    window.update(cx, |_, window, cx| files.update(cx, |files, cx| {
                        let tab = files.tabs[&path].clone();
                        files.review_code_action(&tab, &json!({"title":"Fix"}), window, cx);
                    })).unwrap();
                });
                pause().await;
                cx.update(|cx| {
                    draw(cx);
                    let view = files.read(cx).rename.clone().expect("code actions use the same review");
                    window.update(cx, |_, window, cx| view.update(cx, |view, cx| {
                        view.select_change(0, Some(0), cx);
                        view.confirm(window, cx);
                    })).unwrap();
                });
                pause().await;
                cx.update(|cx| {
                    assert!(files.read(cx).rename.is_none());
                    assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let tot = 1;"));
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
