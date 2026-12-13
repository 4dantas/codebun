use std::ops::Range;
use std::rc::Rc;

use gpui_kit::component::input::{
    CodeActionProvider, Copy, Cut, EditorState, Escape, InputEvent, Rope, RopeExt as _, Textarea, TextareaState, ToggleCodeActions,
};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Sizable as _, Size as ComponentSize, WindowExt as _};
use gpui_kit::*;
use lsp_types::{CodeAction, CodeActionKind, Command};
use serde_json::{Value, json};

use super::{FileTab, Mode};
use crate::screens::files::lsp;
use crate::screens::files::ui::{Tone, button};
use crate::conversation::agent::context::{basename, field, text_attachment};
use crate::conversation::agent::excerpts::{CopiedExcerpt, remember_copied_excerpt};
use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::screens::files::model::{relative, abbreviate_home, is_inside};
use crate::design::kit;
use crate::design::theme::Theme;

actions!(files, [AskAgent, InlinePrompt]);

const FIX_WITH_AGENT_COMMAND: &str = "codebun.agent.fix";
const EXPLAIN_WITH_AGENT_COMMAND: &str = "codebun.agent.explain";

#[derive(Clone, Debug, PartialEq)]
pub struct Excerpt {
    pub path: String,
    pub shown: String,
    pub start: usize,
    pub end: usize,
    pub text: String,
}

pub fn excerpt(text: &Rope, range: Range<usize>, path: &str, shown: &str) -> Excerpt {
    let range = range.start.min(text.len())..range.end.min(text.len());
    let start = text.offset_to_point(range.start).row;
    let mut end = text.offset_to_point(range.end).row;
    if !range.is_empty() && end > start && text.line_start_offset(end) == range.end {
        end -= 1;
    }
    let whole = text.to_string();
    let lines = if range.is_empty() {
        whole[text.line_start_offset(start)..text.line_end_offset(start)].trim_end_matches('\r')
    } else {
        whole[range].trim_end_matches(['\n', '\r'])
    };
    Excerpt { path: path.to_owned(), shown: shown.to_owned(), start: start + 1, end: end + 1, text: lines.to_owned() }
}

pub fn label(excerpt: &Excerpt) -> String {
    let name = basename(&excerpt.path);
    if excerpt.start == excerpt.end { format!("{name}:{}", excerpt.start) } else { format!("{name}:{}-{}", excerpt.start, excerpt.end) }
}

fn lines(excerpt: &Excerpt, locale_code: &str) -> String {
    if excerpt.start == excerpt.end {
        format!("{} {}", pick(locale_code, "linha", "line"), excerpt.start)
    } else {
        format!("{} {}-{}", pick(locale_code, "linhas", "lines"), excerpt.start, excerpt.end)
    }
}

pub fn attachment_body(excerpt: &Excerpt, locale_code: &str) -> String {
    let longest = excerpt.text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest.max(2) + 1);
    let language = basename(&excerpt.path).rsplit_once('.').map_or("", |(_, extension)| extension);
    format!("{}, {}:\n{fence}{language}\n{}\n{fence}", excerpt.shown, lines(excerpt, locale_code), excerpt.text)
}

fn excerpt_payload(excerpt: &Excerpt, locale_code: &str) -> Value {
    json!({ "label": label(excerpt), "text": attachment_body(excerpt, locale_code) })
}

pub fn edit_prompt(instruction: &str, name: &str, excerpt: &Excerpt, locale_code: &str) -> String {
    let (shown, lines) = (&excerpt.shown, lines(excerpt, locale_code));
    let rule = if locale_code == "es" {
        format!("Modifica solo el fragmento @{name} ({shown}, {lines}) y deja intacto el resto.")
    } else if locale_code == "fr" {
        format!("Modifiez uniquement l’extrait @{name} ({shown}, {lines}) et laissez le reste intact.")
    } else if locale_code == "pt" {
        format!("Altere somente o trecho @{name} ({shown}, {lines}) e não mexa em nada fora dele.")
    } else {
        format!("Change only the excerpt @{name} ({shown}, {lines}) and leave everything outside it as it is.")
    };
    format!("{}\n\n{rule}", instruction.trim())
}

pub fn fix_instruction(diagnostics: &[Value], locale_code: &str) -> String {
    let mut message = pick(locale_code, "Corrija o que o servidor de linguagem aponta neste trecho:", "Fix what the language server reports in this excerpt:").to_owned();
    for diagnostic in diagnostics {
        let line = diagnostic.pointer("/range/start/line").and_then(Value::as_u64).unwrap_or(0) + 1;
        message.push_str(&format!("\n- {} {line}: {}", pick(locale_code, "linha", "line"), field(diagnostic, "message")));
        let code = diagnostic.get("code").map(|code| code.as_str().map_or_else(|| code.to_string(), str::to_owned)).unwrap_or_default();
        let source_and_code: Vec<&str> = [field(diagnostic, "source"), code.as_str()].into_iter().filter(|part| !part.is_empty()).collect();
        if !source_and_code.is_empty() {
            message.push_str(&format!(" ({})", source_and_code.join(" ")));
        }
    }
    message
}

pub fn explain_question(locale_code: &str) -> &'static str {
    pick(locale_code, "Explique o que este trecho faz: ", "Explain what this excerpt does: ")
}

pub fn diagnostics_on_lines(diagnostics: &[Value], start: usize, end: usize) -> Vec<Value> {
    let line_number = |diagnostic: &Value, endpoint: &str| diagnostic.pointer(endpoint).and_then(Value::as_u64).map_or(0, |line| line as usize + 1);
    diagnostics
        .iter()
        .filter(|diagnostic| line_number(diagnostic, "/range/start/line") <= end && line_number(diagnostic, "/range/end/line") >= start)
        .cloned()
        .collect()
}

#[derive(Default)]
pub enum Inline {
    #[default]
    Closed,
    Prompt { field: Entity<TextareaState>, excerpt: Excerpt, anchor: Range<usize>, _events: Subscription },
    Working { agent: String, anchor: Range<usize>, conversation: Option<String>, started: bool, _watch: Subscription },
}

fn agent(model: &Entity<Model>, locale_code: &str, cx: &App) -> (String, String) {
    let snapshot = &model.read(cx).store.snapshot;
    let engine = snapshot.pointer("/conversation/engine").and_then(Value::as_str).unwrap_or_default();
    let name = snapshot
        .pointer("/plugins")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .find(|plugin| field(plugin, "id") == engine)
        .map(|plugin| field(plugin, "name").to_owned())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| pick(locale_code, "O agente", "The agent").to_owned());
    let title = snapshot.pointer("/conversation/title").and_then(Value::as_str).unwrap_or_default();
    let title = if title.chars().count() > 32 { format!("{}…", title.chars().take(31).collect::<String>()) } else { title.to_owned() };
    (name, title)
}

pub(super) fn attach(editor: &Entity<EditorState>, cx: &mut Context<FileTab>) {
    if !cx.has_global::<CopiedExcerpt>() {
        cx.set_global(CopiedExcerpt::default());
        cx.bind_keys([
            KeyBinding::new("ctrl-l", AskAgent, Some("Files")),
            KeyBinding::new("ctrl-i", InlinePrompt, Some("Files")),
            KeyBinding::new("alt-enter", ToggleCodeActions, Some("Files > Input && mode == editor")),
        ]);
    }
    let provider = Rc::new(Actions { tab: cx.entity().downgrade() });
    editor.update(cx, |editor, _| editor.lsp_mut().code_action_providers.push(provider));
}

pub(super) fn bind_agent_actions(this: Div, cx: &mut Context<FileTab>) -> Div {
    this.on_action(cx.listener(|this, _: &AskAgent, window, cx| this.ask_agent("", window, cx)))
        .on_action(cx.listener(|this, _: &InlinePrompt, window, cx| this.open_inline(window, cx)))
        .capture_action(cx.listener(|this, _: &Copy, _, cx| this.remember_copy(cx)))
        .capture_action(cx.listener(|this, _: &Cut, _, cx| this.remember_copy(cx)))
}

impl FileTab {
    fn locale(&self, cx: &App) -> &'static str {
        self.ui_locale(cx)
    }

    fn shown_path(&self, cx: &App) -> String {
        let snapshot = &self.model.read(cx).store.snapshot;
        let folders = snapshot.pointer("/conversation/workspace/folders").and_then(Value::as_array);
        folders
            .into_iter()
            .flatten()
            .filter_map(|folder| folder["path"].as_str())
            .find(|root| is_inside(&self.path, root))
            .map(|root| relative(&self.path, root).to_owned())
            .unwrap_or_else(|| abbreviate_home(&self.path))
    }

    fn excerpts(&self, cx: &App) -> Vec<(Excerpt, Range<usize>)> {
        let Some(editor) = self.editor.as_ref().filter(|_| self.mode != Mode::Preview) else { return Vec::new() };
        let editor_state = editor.read(cx);
        let range = editor_state.selected_range();
        vec![(excerpt(editor_state.text(), range.clone(), &self.path, &self.shown_path(cx)), range)]
    }

    fn remember_copy(&mut self, cx: &mut Context<Self>) {
        let Some(editor) = &self.editor else { return };
        let copied = editor.read(cx).selected_value().to_string();
        if copied.is_empty() {
            return;
        }
        let locale_code = self.locale(cx);
        if let Some((excerpt, _)) = self.excerpts(cx).into_iter().next() {
            remember_copied_excerpt(copied, excerpt_payload(&excerpt, locale_code), cx);
        }
    }

    pub(super) fn ask_agent(&mut self, before: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let locale_code = self.locale(cx);
        let excerpt_payloads: Vec<Value> = self.excerpts(cx).iter().map(|(excerpt, _)| excerpt_payload(excerpt, locale_code)).collect();
        let model = self.model.clone();
        let open_agent_with_excerpts = move |cx: &mut App| {
            model.update(cx, |model, cx| {
                if !excerpt_payloads.is_empty() {
                    cx.emit(ModelEvent::Other("editor:mention".into(), json!({ "items": excerpt_payloads, "before": before })));
                }
                model.navigate("agent", cx);
            })
        };
        if self.model.read(cx).store.conversation_id().is_some() {
            return open_agent_with_excerpts(cx);
        }
        let session_request = self.model.read(cx).call("sessionNew", Value::Null, cx);
        window
            .spawn(cx, async move |cx| {
                let session_request = session_request.await;
                let _ = cx.update(|window, cx| match session_request {
                    Ok(_) => open_agent_with_excerpts(cx),
                    Err(error) => window.push_notification(Notification::error(error), cx),
                });
            })
            .detach();
    }

    pub(super) fn open_inline(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.editable() {
            return;
        }
        let Some((excerpt, anchor)) = self.excerpts(cx).into_iter().next() else { return };
        let locale_code = self.locale(cx);
        let field = cx.new(|cx| {
            TextareaState::new(window, cx).auto_grow(1, 6).submit_on_enter(true).placeholder(pick(locale_code, "Descreva a mudança…", "Describe the change…"))
        });
        let events = cx.subscribe_in(&field, window, |this, field, event: &InputEvent, window, cx| {
            if let InputEvent::PressEnter { shift: false, .. } = event {
                let instruction = field.read(cx).value().trim().to_owned();
                if !instruction.is_empty() {
                    this.send_inline(instruction, window, cx);
                }
            }
        });
        field.read(cx).focus_handle(cx).focus(window, cx);
        self.ask = Inline::Prompt { field, excerpt, anchor, _events: events };
        cx.notify();
    }

    fn send_inline(&mut self, instruction: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Inline::Prompt { excerpt, anchor, .. } = std::mem::take(&mut self.ask) {
            self.submit_edit(&instruction, excerpt, anchor, window, cx);
        }
    }

    fn submit_edit(&mut self, instruction: &str, excerpt: Excerpt, anchor: Range<usize>, window: &mut Window, cx: &mut Context<Self>) {
        let locale_code = self.locale(cx);
        let name = label(&excerpt);
        let input = json!({
            "text": edit_prompt(instruction, &name, &excerpt, locale_code),
            "attachments": [text_attachment(&name, &attachment_body(&excerpt, locale_code))],
            "keepDraft": true,
        });
        let model = self.model.clone();
        let conversation = model.read(cx).store.conversation_id().map(str::to_owned);
        let session = match conversation {
            Some(_) => Task::ready(Ok(Value::Null)),
            None => model.read(cx).call("sessionNew", Value::Null, cx),
        };
        let watch = cx.subscribe(&model, |this, _, event: &ModelEvent, cx| {
            if let ModelEvent::Changed(changed) = event
                && changed.snapshot
            {
                this.follow_turn(cx);
            }
        });
        self.ask = Inline::Working { agent: agent(&model, locale_code, cx).0, anchor, conversation, started: false, _watch: watch };
        cx.spawn_in(window, async move |this, cx| {
            let sent = match session.await {
                Ok(_) => match this.update(cx, |this, cx| this.model.read(cx).call("submit", input, cx)) {
                    Ok(submit) => submit.await,
                    Err(_) => return,
                },
                Err(error) => Err(error),
            };
            if let Err(error) = sent {
                let _ = this.update_in(cx, |this, window, cx| {
                    this.ask = Inline::Closed;
                    cx.notify();
                    window.push_notification(Notification::error(error), cx);
                });
            }
        })
        .detach();
        self.focus(window, cx);
        cx.notify();
    }

    fn follow_turn(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let (is_agent_busy, current_conversation) = (store.busy(), store.conversation_id().map(str::to_owned));
        let Inline::Working { conversation, started, .. } = &mut self.ask else { return };
        if conversation.is_none() {
            *conversation = current_conversation.clone();
        }
        let is_turn_complete = *conversation != current_conversation || (*started && !is_agent_busy);
        *started |= is_agent_busy;
        if is_turn_complete {
            self.ask = Inline::Closed;
            cx.notify();
        }
    }

    fn close_inline(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(self.ask, Inline::Working { .. }) {
            self.model.read(cx).call("stopSessionWork", Value::Null, cx).detach();
        }
        self.ask = Inline::Closed;
        self.focus(window, cx);
        cx.notify();
    }

    pub(super) fn fix_with_agent(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((excerpt, anchor)) = self.excerpts(cx).into_iter().next().filter(|_| self.editable()) else { return };
        let diagnostics = diagnostics_on_lines(&self.diagnostics, excerpt.start, excerpt.end);
        if diagnostics.is_empty() {
            return self.open_inline(window, cx);
        }
        let instruction = fix_instruction(&diagnostics, self.locale(cx));
        self.submit_edit(&instruction, excerpt, anchor, window, cx);
    }

    fn run_code_action(&mut self, action: CodeAction, window: &mut Window, cx: &mut Context<Self>) {
        match action.command.as_ref().map(|command| command.command.as_str()) {
            Some(FIX_WITH_AGENT_COMMAND) => self.fix_with_agent(window, cx),
            Some(EXPLAIN_WITH_AGENT_COMMAND) => self.ask_agent(explain_question(self.locale(cx)), window, cx),
            _ => self.apply_server_action(action.data.and_then(|action_payload| action_payload.get("codebun").cloned()), window, cx),
        }
    }

    fn apply_server_action(&mut self, raw: Option<Value>, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(raw), Some(client), Some(text)) = (raw, self.lsp.clone(), self.text(cx)) else { return };
        if !self.editable() {
            return;
        }
        client.sync(&text, cx);
        let apply_request = client.request("codeActionApply", json!({ "path": self.path, "action": raw }), cx);
        let (revision, locale_code) = (self.revision, self.locale(cx));
        cx.spawn_in(window, async move |this, cx| {
            let apply_request = apply_request.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let edits = match apply_request {
                    Ok(edits) => edits,
                    Err(error) => return window.push_notification(Notification::error(error), cx),
                };
                let others = edits.as_object().map_or(0, |all| all.keys().filter(|path| **path != this.path).count());
                if others > 0 {
                    let note = pick(locale_code, "A correção também mexe em outros arquivos, que ficaram como estavam.", "The fix also touches other files, which were left as they were.");
                    window.push_notification(Notification::info(note), cx);
                }
                let own = edits.get(&this.path).and_then(Value::as_array).cloned().unwrap_or_default();
                if own.is_empty() {
                    return;
                }
                if this.revision != revision {
                    let note = pick(locale_code, "O texto mudou enquanto a correção era preparada. Tente de novo.", "The text changed while the fix was being prepared. Try again.");
                    return window.push_notification(Notification::info(note), cx);
                }
                let fixed = lsp::apply_edits(&text, &own);
                if let Some(editor) = this.editor.clone().filter(|_| fixed != text) {
                    editor.update(cx, |editor, cx| {
                        let (at, scroll) = (editor.cursor_position(), editor.scroll_offset());
                        editor.replace_all(fixed, window, cx);
                        editor.set_cursor_position(at, window, cx);
                        editor.set_scroll_offset(scroll, cx);
                    });
                }
            });
        })
        .detach();
    }

    pub(super) fn ask_overlay(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let anchor = match &self.ask {
            Inline::Closed => return None,
            Inline::Prompt { anchor, .. } | Inline::Working { anchor, .. } => anchor.clone(),
        };
        let (top, bottom, fallback) = {
            let editor = self.editor.as_ref()?.read(cx);
            let text = editor.text();
            let (start, end) = (anchor.start.min(text.len()), anchor.end.min(text.len()));
            let first = text.line_start_offset(text.offset_to_point(start).row);
            (editor.range_to_bounds(&(first..first)), editor.range_to_bounds(&(end..end)), editor.input_bounds())
        };
        let corner = fallback.origin + point(px(48.), px(8.));
        let theme = Theme::global(cx).clone();
        let locale_code = self.locale(cx);
        let element = match &self.ask {
            Inline::Closed => return None,
            Inline::Prompt { field, .. } => {
                let position = top.zip(bottom).map_or(corner, |(top, bottom)| point(top.left(), bottom.bottom() + px(4.)));
                let card = self.prompt_card(field, locale_code, &theme, cx);
                deferred(anchored().position(position).snap_to_window_with_margin(px(8.)).child(card)).with_priority(1)
            }
            Inline::Working { agent, .. } => {
                let position = top.map_or(corner, |top| point(top.left(), top.top() - px(4.)));
                let pill = self.working_pill(agent, locale_code, &theme, cx);
                deferred(anchored().anchor(Anchor::BottomLeft).position(position).snap_to_window_with_margin(px(8.)).child(pill)).with_priority(1)
            }
        };
        Some(element.into_any_element())
    }

    fn prompt_card(&self, field: &Entity<TextareaState>, locale_code: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let (name, title) = agent(&self.model, locale_code, cx);
        let chip = if title.is_empty() { name } else { format!("{name} · {title}") };
        div()
            .id("inline-prompt")
            .occlude()
            .w(px(520.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .p(px(8.))
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line)
            .bg(theme.overlay)
            .shadow_lg()
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .capture_action(cx.listener(|this, _: &Escape, window, cx| {
                cx.stop_propagation();
                this.close_inline(window, cx);
            }))
            .child(Self::prompt_header(chip, locale_code, theme))
            .child(
                Textarea::new(field)
                    .appearance(false)
                    .with_size(ComponentSize::Small)
                    .aria_label(pick(locale_code, "Mudança pedida ao agente", "Change asked of the agent")),
            )
    }

    fn prompt_header(agent_label: String, locale_code: &'static str, theme: &Theme) -> Div {
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(
                div()
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(4.))
                    .min_h(theme.text_xs.line + px(4.))
                    .px(px(8.))
                    .rounded_full()
                    .bg(theme.raised)
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.muted)
                    .child(kit::icon("Bot", theme.icon.xs, theme.muted))
                    .child(agent_label),
            )
            .child(div().flex_1())
            .child(div().flex().flex_shrink_0().gap(px(12.)).text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).children([
                crate::design::key_badge::key_hint("Enter", pick(locale_code, "envia", "sends"), theme),
                crate::design::key_badge::key_hint("Shift+Enter", pick(locale_code, "quebra a linha", "new line"), theme),
                crate::design::key_badge::key_hint("Esc", pick(locale_code, "fecha", "closes"), theme),
            ]))
    }

    fn working_pill(&self, agent: &str, locale_code: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = format!("{agent} {}", pick(locale_code, "trabalhando…", "working…"));
        div()
            .id("inline-working")
            .occlude()
            .flex()
            .items_center()
            .gap(px(8.))
            .h(theme.control.sm)
            .pl(px(8.))
            .pr(px(2.))
            .rounded_full()
            .border_1()
            .border_color(theme.line)
            .bg(theme.overlay)
            .shadow_sm()
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.muted)
            .child(kit::icon("Bot", theme.icon.xs, theme.accent))
            .child(label)
            .child(
                button("inline-cancel", pick(locale_code, "Cancelar", "Cancel"), Tone::Ghost, true, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.close_inline(window, cx))),
            )
    }
}

struct Actions {
    tab: WeakEntity<FileTab>,
}

fn agent_code_action(title: &str, id: &str) -> CodeAction {
    CodeAction {
        title: title.to_owned(),
        command: Some(Command { title: title.to_owned(), command: id.to_owned(), arguments: None }),
        ..Default::default()
    }
}

fn server_code_action(raw: &Value) -> CodeAction {
    CodeAction {
        title: field(raw, "title").to_owned(),
        kind: raw.get("kind").and_then(Value::as_str).map(|kind| CodeActionKind::from(kind.to_owned())),
        is_preferred: raw.get("isPreferred").and_then(Value::as_bool),
        data: Some(json!({ "codebun": raw })),
        ..Default::default()
    }
}

impl FileTab {
    pub(super) fn request_server_code_actions(&self, text: &Rope, range: Range<usize>, cx: &App) -> Option<Task<Vec<CodeAction>>> {
        let client = self.lsp.clone()?;
        client.sync(&text.to_string(), cx);
        let at = |offset: usize| {
            let (line, character) = lsp::lsp_position(text, offset.min(text.len()));
            json!({ "line": line, "character": character })
        };
        let range = json!({ "start": at(range.start), "end": at(range.end) });
        let actions_request = client.request("codeAction", json!({ "path": self.path, "range": range }), cx);
        Some(cx.spawn(async move |_| {
            let found = actions_request.await.unwrap_or_default();
            found.as_array().into_iter().flatten().map(server_code_action).collect()
        }))
    }
}

impl CodeActionProvider for Actions {
    fn id(&self) -> SharedString {
        "codebun".into()
    }

    fn code_actions(&self, editor: Entity<EditorState>, range: Range<usize>, _: &mut Window, cx: &mut App) -> Task<anyhow::Result<Vec<CodeAction>>> {
        let Some(tab) = self.tab.upgrade() else { return Task::ready(Ok(Vec::new())) };
        let tab = tab.read(cx);
        let locale_code = tab.locale(cx);
        let mut agent = vec![
            agent_code_action(pick(locale_code, "Corrigir com o agente", "Fix with the agent"), FIX_WITH_AGENT_COMMAND),
            agent_code_action(pick(locale_code, "Explicar com o agente", "Explain with the agent"), EXPLAIN_WITH_AGENT_COMMAND),
        ];
        let text = editor.read(cx).text().clone();
        let Some(request) = tab.request_server_code_actions(&text, range, cx) else { return Task::ready(Ok(agent)) };
        cx.spawn(async move |_| {
            let mut actions = request.await;
            actions.append(&mut agent);
            Ok(actions)
        })
    }

    fn perform_code_action(&self, _: Entity<EditorState>, action: CodeAction, _: bool, window: &mut Window, cx: &mut App) -> Task<anyhow::Result<()>> {
        let tab = self.tab.clone();
        window.spawn(cx, async move |cx| {
            let _ = cx.update(|window, cx| tab.update(cx, |tab, cx| tab.run_code_action(action, window, cx)));
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::rc::Rc;
    use std::time::Duration;

    use gpui_kit::component::input::{Rope, ToggleCodeActions};
    use gpui_kit::{AppContext as _, Keystroke, WindowOptions, platform};
    use serde_json::{Value, json};

    use super::{
        Excerpt, Inline, attachment_body, edit_prompt, excerpt, explain_question, fix_instruction, excerpt_payload, label, diagnostics_on_lines,
    };
    use crate::host::bridge::Bridge;
    use crate::conversation::agent::excerpts::{mention_draft, mention_text};
    use crate::host::model::{Model, ModelEvent};
    use crate::screens::files::Files;
    use crate::design::theme::Theme;

    #[test]
    fn editor_shortcuts_send_an_excerpt_and_open_an_inline_prompt() {
        let path = "/w/src/a.txt".to_owned();
        let replay_answers = json!({"answers": {"fileRead": {"size": 8, "mtimeMs": 1, "binary": false, "truncated": false, "text": "a\nb\nc\nd\n"}}});
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| {
                model.store.snapshot = json!({
                    "locale": "pt", "plugins": [{"id": "claude", "name": "Claude"}],
                    "conversation": {"id": "c", "engine": "claude", "workspace": {"id": "one", "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": "/w", "available": true}]}},
                });
                model.store.ui.view = "files".into();
            });
            let mention_events: Rc<RefCell<Vec<Value>>> = Rc::default();
            let recorded_mentions = mention_events.clone();
            cx.subscribe(&model, move |_, event: &ModelEvent, _| {
                if let ModelEvent::Other(name, payload) = event
                    && name == "editor:mention"
                {
                    recorded_mentions.borrow_mut().push(payload.clone());
                }
            })
            .detach();
            crate::screens::files::init(cx);
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Files::new(model.clone(), window, cx))
            })
            .unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(300));
                pause().await;
                cx.update(|cx| {
                    window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![path.clone()], true, window, cx))).unwrap();
                });
                pause().await;
                let key = |key: &'static str, cx: &mut gpui_kit::App| {
                    window
                        .update(cx, |_, window, cx| {
                            window.draw(cx).clear(cx);
                            window.dispatch_keystroke(Keystroke::parse(key).unwrap(), cx);
                        })
                        .unwrap()
                };
                let tab = cx.update(|cx| files.read(cx).tabs[&path].clone());
                cx.update(|cx| {
                    let editor = tab.read(cx).editor.clone().expect("the text opens in the editor");
                    window
                        .update(cx, |_, window, cx| {
                            editor.update(cx, |editor, cx| {
                                editor.focus(window, cx);
                                editor.set_selected_range(2..5, cx);
                            });
                            window.draw(cx).clear(cx);
                            let (found, _) = cx.key_bindings().borrow().bindings_for_input(&[Keystroke::parse("alt-enter").unwrap()], &window.context_stack());
                            assert!(found.iter().any(|binding| binding.action().partial_eq(&ToggleCodeActions)));
                        })
                        .unwrap();
                    key("ctrl-l", cx);
                });
                cx.update(|cx| {
                    assert_eq!(*mention_events.borrow(), [json!({"before": "", "items": [{"label": "a.txt:2-3", "text": "src/a.txt, linhas 2-3:\n```txt\nb\nc\n```"}]})]);
                    assert_eq!(model.read(cx).store.ui.view, "agent");
                    let editor = tab.read(cx).editor.clone().unwrap();
                    window.update(cx, |_, window, cx| editor.update(cx, |editor, cx| editor.focus(window, cx))).unwrap();
                    key("ctrl-i", cx);
                    assert!(matches!(tab.read(cx).ask, Inline::Prompt { .. }), "Ctrl+I opens the prompt");
                    for typed in ["x", "enter"] {
                        key(typed, cx);
                    }
                });
                cx.update(|cx| {
                    assert!(matches!(&tab.read(cx).ask, Inline::Working { agent, .. } if agent == "Claude"), "Enter sends it");
                    window.update(cx, |_, window, cx| tab.update(cx, |tab, cx| tab.close_inline(window, cx))).unwrap();
                    assert!(matches!(tab.read(cx).ask, Inline::Closed));
                    done.send(()).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    fn sample(start: usize, end: usize, text: &str) -> Excerpt {
        Excerpt { path: "/w/src/a.rs".into(), shown: "src/a.rs".into(), start, end, text: text.into() }
    }

    #[test]
    fn a_selection_or_the_caret_line_becomes_an_excerpt() {
        let text = Rope::from("one\ntwo\nthree\nfour");
        assert_eq!(excerpt(&text, 5..5, "/w/a.rs", "a.rs"), Excerpt { path: "/w/a.rs".into(), shown: "a.rs".into(), start: 2, end: 2, text: "two".into() });
        let lines = excerpt(&text, 4..14, "/w/a.rs", "a.rs");
        assert_eq!((lines.start, lines.end, lines.text.as_str()), (2, 3, "two\nthree"));
        let part = excerpt(&text, 9..12, "/w/a.rs", "a.rs");
        assert_eq!((part.start, part.end, part.text.as_str()), (3, 3, "hre"));
        assert_eq!(label(&lines), "a.rs:2-3");
        assert_eq!(label(&part), "a.rs:3");
    }

    #[test]
    fn the_mention_carries_the_lines_fenced() {
        let lines = sample(10, 24, "let a = 1;\nlet b = 2;");
        assert_eq!(attachment_body(&lines, "pt"), "src/a.rs, linhas 10-24:\n```rs\nlet a = 1;\nlet b = 2;\n```");
        assert_eq!(attachment_body(&sample(3, 3, "x"), "en"), "src/a.rs, line 3:\n```rs\nx\n```");
        assert_eq!(attachment_body(&sample(1, 1, "a ```` b"), "en"), "src/a.rs, line 1:\n`````rs\na ```` b\n`````");
        assert_eq!(excerpt_payload(&lines, "pt")["label"], "a.rs:10-24");
    }

    #[test]
    fn mentions_reuse_the_same_excerpt_and_number_another() {
        let one = excerpt_payload(&sample(1, 2, "x"), "en");
        let other = excerpt_payload(&sample(1, 2, "y"), "en");
        let held = vec![json!({ "id": "a", "kind": "text", "name": "a.rs:1-2", "text": one["text"] })];
        let (added, names) = mention_draft(&[one.clone(), other.clone()], &held);
        assert_eq!(names, ["a.rs:1-2", "a.rs:1-2 2"]);
        assert_eq!(added.len(), 1);
        assert_eq!(added[0]["name"], "a.rs:1-2 2");
        assert_eq!(added[0]["kind"], "text");
        assert_eq!(added[0]["text"], other["text"]);
        assert_eq!(mention_text("", &names), "@a.rs:1-2 @a.rs:1-2 2 ");
        assert_eq!(mention_text(explain_question("pt"), &names[..1]), "Explique o que este trecho faz: @a.rs:1-2 ");
    }

    #[test]
    fn the_inline_prompt_says_what_to_change_and_what_not() {
        let lines = sample(10, 24, "x");
        assert_eq!(
            edit_prompt("  troque por um match \n", "a.rs:10-24", &lines, "pt"),
            "troque por um match\n\nAltere somente o trecho @a.rs:10-24 (src/a.rs, linhas 10-24) e não mexa em nada fora dele."
        );
        assert_eq!(
            edit_prompt("use a match", "a.rs:10-24", &lines, "en"),
            "use a match\n\nChange only the excerpt @a.rs:10-24 (src/a.rs, lines 10-24) and leave everything outside it as it is."
        );
    }

    #[test]
    fn fixing_sends_the_diagnostics_of_the_lines() {
        let at = |line: u64, message: &str| json!({ "range": { "start": { "line": line, "character": 0 }, "end": { "line": line, "character": 1 } }, "message": message, "source": "ts", "code": 2304 });
        let all = [at(1, "Cannot find name 'x'."), at(9, "far"), json!({ "range": { "start": { "line": 2 }, "end": { "line": 2 } }, "message": "bare" })];
        let found = diagnostics_on_lines(&all, 2, 3);
        assert_eq!(found.len(), 2);
        assert_eq!(
            fix_instruction(&found, "pt"),
            "Corrija o que o servidor de linguagem aponta neste trecho:\n- linha 2: Cannot find name 'x'. (ts 2304)\n- linha 3: bare"
        );
        assert!(diagnostics_on_lines(&all, 4, 9).iter().all(|diagnostic| diagnostic["message"] == "far"));
    }
}
