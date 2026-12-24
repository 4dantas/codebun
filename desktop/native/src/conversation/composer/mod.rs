use crate::design::glyph::Glyph;
mod controls;
mod draft_writes;
mod excerpts;
mod extras;
pub(crate) use extras::AttachmentAnnotationEvent;
mod models;
mod prioritize;
mod prompt_adapter;
mod prompt_model;
mod prompt_suggestions;
mod slash;
mod steer;
mod snapshot;
mod toolkit;

use crate::design::kit;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use gpui_kit::component::input::{
    InputContent, InlineToken, InputToken,
    Enter, Escape, IndentInline, InputEvent, MoveDown, MoveUp, Paste, Textarea, TextareaState,
};
use gpui_kit::component::menu::{DropdownMenu, PopupMenu, PopupMenuItem};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Icon, Selectable, Side, Sizable as _, Size as ComponentSize, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::conversation::agent::context::field;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

pub(crate) use controls::Chip;
use draft_writes::{Draft, DraftWrites};
use snapshot::{ComposerSnapshot, list, models_scope, text, toolkit_count, read_snapshot};

const DRAFT_SAVE_DEBOUNCE: Duration = Duration::from_millis(400);
const MAX_INPUT_SHARE_OF_CHAT_HEIGHT: f32 = 0.4;
const MIN_INPUT_ROWS: usize = 2;
const INITIAL_INPUT_ROWS: usize = 12;
const COMPOSER_COLUMN_HORIZONTAL_PADDING: f32 = 24.;
const COMPOSER_COLUMN_BOTTOM_PADDING: f32 = 16.;

fn outgoing_command(view: &ComposerSnapshot, draft: &str, attachments: &[Value]) -> Option<(&'static str, Value)> {
    if view.dictation.is_some() || !view.connected {
        return None;
    }
    if let Some(question) = draft.strip_prefix("/btw")
        && (question.is_empty() || question.starts_with(char::is_whitespace))
    {
        return Some(("askSideConversation", json!({ "question": question.trim_start() })));
    }
    if view.switching || !view.is_principal_connected || (draft.trim().is_empty() && attachments.is_empty()) {
        return None;
    }
    Some(("submit", json!({ "text": draft, "attachments": attachments })))
}

fn queues_draft(view: &ComposerSnapshot, draft: &str, attachments: &[Value]) -> bool {
    view.busy && (!draft.starts_with('/') || !attachments.is_empty())
        && outgoing_command(view, draft, attachments).is_some_and(|(command, _)| command == "submit")
}

fn append_draft(text: &str, attachments: &mut Vec<Value>, incoming: &Value) -> String {
    for item in list(incoming, "/attachments") {
        if !attachments.iter().any(|held| held.get("id") == item.get("id")) {
            attachments.push(item.clone());
        }
    }
    let returned_text = incoming.get("text").and_then(Value::as_str).unwrap_or_default();
    let returned_text = if returned_text == text { "" } else { returned_text };
    [text, returned_text]
        .into_iter()
        .filter(|part| !part.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

fn rejected_draft(command: &str, input: &Value) -> Option<Value> {
    match command {
        "submit" | "steer" => Some(input.clone()),
        "askSideConversation" => Some(json!({"text": format!("/btw {}", text(input, "question")?)})),
        _ => None,
    }
}

pub struct Composer {
    model: Entity<Model>,
    input: Entity<TextareaState>,
    view: ComposerSnapshot,
    attachments: Vec<Value>,
    fetched: Option<(String, Vec<Value>)>,
    models_open: bool,
    models_read: Option<((String, String), Task<()>)>,
    models_error: Option<String>,
    resources: HashMap<String, Value>,
    model_panel: Option<Entity<models::ModelPanel>>,
    toolkit_read: Option<Task<()>>,
    host_draft: Draft,
    draft_writes: DraftWrites,
    rejected_drafts: HashMap<String, Vec<Value>>,
    priority_send: Option<prioritize::PrioritySend>,
    priority_timeout: Option<Task<()>>,
    save: Option<Task<()>>,
    placeholder: &'static str,
    prompt_dismissed: bool,
    prompt_overflow: Pixels,
    learned_prompts: prompt_suggestions::LearnedPrompts,
    prompt_read: Option<Task<()>>,
    max_rows: usize,
    extras: extras::Extras,
    _subscriptions: Vec<Subscription>,
}

impl Composer {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let input = cx.new(|cx| TextareaState::new(window, cx).auto_grow(MIN_INPUT_ROWS, INITIAL_INPUT_ROWS).submit_on_enter(true));
        let events = cx.subscribe_in(&model, window, |this, _, event: &ModelEvent, window, cx| match event {
            ModelEvent::Changed(changed) => {
                if changed.snapshot {
                    this.refresh(window, cx);
                    this.prioritize_queued_draft(window, cx);
                }
                if changed.transcript { this.learned_prompts.invalidate_offer(); }
            }
            ModelEvent::Other(name, payload) if this.view.dictation.is_some() && matches!(name.as_str(), "dictationPreview" | "dictationTextChunk") => {
                if let Some(piece) = payload.as_str() {
                    this.preview_dictation(piece, name == "dictationTextChunk", window, cx);
                }
            }
            ModelEvent::Other(name, payload) if name == "restoreDraft" => {
                this.refresh(window, cx);
                this.restore_rejected_message(payload, window, cx);
                this.input.update(cx, |input, cx| input.focus(window, cx));
            }
            ModelEvent::Other(name, payload) if name == "agent:attachFile" && field(payload, "conversationId") == this.view.conversation => {
                this.attach_paths(vec![field(payload, "path").to_owned()], window, cx);
            }
            ModelEvent::Other(name, payload) if name == "agent:attachments" => {
                this.receive(field(payload, "conversationId"), list(payload, "/attachments").to_vec(), window, cx);
            }
            ModelEvent::Other(name, payload) if name == "agent:draft" => this.prepare(payload, window, cx),
            ModelEvent::Other(name, payload) if name == "editor:mention" => this.mention_excerpts(payload, window, cx),
            ModelEvent::Other(name, payload) if name == "agent:derive" => this.derive(payload, window, cx),
            _ => {}
        });
        let typing = cx.subscribe_in(&input, window, |this, _, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { shift: false, secondary: true } if this.view.busy
                && steer::steer_command(&this.view, &this.input.read(cx).value(), &this.attachments).is_some() => this.send_now(window, cx),
            InputEvent::PressEnter { shift: false, .. } => this.send(window, cx),
            InputEvent::Change => {
                this.prompt_dismissed = false;
                this.observe_prompt_edit(cx);
                this.typed(window, cx);
                this.highlight(cx);
                this.save_later(window, cx);
                cx.notify();
            }
            InputEvent::Focus => cx.notify(),
            InputEvent::Blur => {
                this.save_now(window, cx);
                cx.notify();
            }
            _ => {}
        });
        let recording = cx.new(|cx| crate::conversation::agent::voice::Recording::new(model.clone(), cx));
        let mut subscriptions = vec![events, typing];
        subscriptions.extend(Self::shortcuts(&recording, window, cx));
        let mut this = Self {
            extras: extras::Extras::new(recording),
            model,
            input,
            view: ComposerSnapshot::default(),
            attachments: Vec::new(),
            fetched: None,
            models_open: false,
            models_read: None,
            models_error: None,
            resources: HashMap::new(),
            model_panel: None,
            toolkit_read: None,
            host_draft: Default::default(),
            draft_writes: DraftWrites::default(),
            rejected_drafts: HashMap::new(),
            priority_send: None,
            priority_timeout: None,
            save: None,
            placeholder: "",
            prompt_dismissed: false,
            prompt_overflow: px(0.),
            learned_prompts: Default::default(),
            prompt_read: None,
            max_rows: INITIAL_INPUT_ROWS,
            _subscriptions: subscriptions,
        };
        this.refresh(window, cx);
        this
    }

    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let next = read_snapshot(&self.model.read(cx).store, self.fetched.as_ref());
        let moved = next.conversation != self.view.conversation;
        let project_changed = next.root_id != self.view.root_id || next.space_id != self.view.space_id
            || next.space_projects != self.view.space_projects;
        if moved || project_changed {
            self.flush_prompt_learning(cx);
        }
        if moved || (self.view.dictation != next.dictation && matches!(next.dictation.as_deref(), None | Some("starting"))) {
            self.clear_dictation_preview(window, cx);
        }
        if self.view.conversation.is_empty() && !next.conversation.is_empty() && !next.welcome && window.focused(cx).is_none() {
            self.input.update(cx, |input, cx| input.focus(window, cx));
        }
        if moved {
            self.save = None;
            self.save_now(window, cx);
            self.restore_session_draft(&next.conversation, window, cx);
        }
        let locale = next.locale.as_str();
        let placeholder = if next.connected {
            pick(
                locale,
                "Peça algo ao agente — / para comandos, @ para arquivos",
                "Ask the agent for something — / for commands, @ for files",
            )
        } else if next.welcome {
            pick(locale, "Nenhuma pasta aberta", "No folder open")
        } else {
            pick(locale, "Nenhum agente conectado", "No agent connected")
        };
        if placeholder != self.placeholder {
            self.placeholder = placeholder;
            self.input
                .update(cx, |input, cx| input.set_placeholder(placeholder, window, cx));
        }
        if next != self.view {
            let stale = next.toolkit_stamp != self.view.toolkit_stamp;
            let moved_agent = models_scope(&next) != models_scope(&self.view);
            self.view = next;
            if moved || project_changed {
                self.load_learned_prompts(cx);
            }
            if moved {
                if let Some(drafts) = self.rejected_drafts.remove(&self.view.conversation) {
                    for draft in drafts {
                        self.restore_rejected_message(&draft, window, cx);
                    }
                }
                self.save_now(window, cx);
            }
            if moved_agent {
                self.models_error = None;
                if self.models_open {
                    self.load_models(cx);
                }
            }
            if stale {
                self.count_toolkit(cx);
            }
            cx.notify();
        }
    }

    fn restore_session_draft(&mut self, conversation: &str, window: &mut Window, cx: &mut Context<Self>) {
        let snapshot = &self.model.read(cx).store.snapshot;
        let draft = &snapshot["draft"];
        self.host_draft = (text(draft, "text").unwrap_or_default(), list(draft, "/attachments").to_vec());
        let (written, attachments) = self.draft_writes.pending_draft(conversation).unwrap_or(&self.host_draft).clone();
        self.attachments = attachments;
        self.adopt_draft(conversation, &written);
        let end = written.len();
        self.fill(written, window, cx);
        self.input.update(cx, |input, cx| input.set_selected_range(end..end, cx));
    }

    fn count_toolkit(&mut self, cx: &mut Context<Self>) {
        if self.view.conversation.is_empty() {
            return;
        }
        let key = self.view.toolkit.clone();
        let engine = key.split('\0').next().unwrap_or_default();
        let answer = self.model.read(cx).call("agentResources", json!({ "engine": engine }), cx);
        self.toolkit_read = Some(cx.spawn(async move |this, cx| {
            let Ok(resources @ Value::Object(_)) = answer.await else { return };
            let _ = this.update(cx, |this, cx| {
                this.resources.insert(key, resources);
                cx.notify();
            });
        }));
    }

    fn fill(&mut self, value: String, window: &mut Window, cx: &mut Context<Self>) {
        self.prompt_dismissed = false;
        self.learned_prompts.clear_draft();
        self.input.update(cx, |input, cx| input.set_value(value, window, cx));
        self.highlight(cx);
        cx.notify();
    }

    fn save_later(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.save = Some(cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(DRAFT_SAVE_DEBOUNCE).await;
            let _ = this.update_in(cx, |this, window, cx| this.save_now(window, cx));
        }));
    }

    fn save_now(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.flush_prompt_learning(cx);
        if self.view.conversation.is_empty() || self.extras.deriving {
            return;
        }
        let conversation = self.view.conversation.clone();
        let draft = (self.input.read(cx).value().to_string(), self.attachments.clone());
        let Some(request_number) = self.draft_writes.start_write(&conversation, draft.clone(), &self.host_draft) else { return };
        let input = json!({ "conversationId": conversation, "text": draft.0, "attachments": draft.1 });
        let answer = self.model.read(cx).call("saveDraft", input, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                if !this.draft_writes.complete_write(&conversation, request_number, answer.is_ok()) {
                    return;
                }
                if let Err(error) = answer {
                    let message = pick(&this.view.locale, "Não foi possível salvar o rascunho", "Could not save the draft");
                    window.push_notification(Notification::error(format!("{message}. {error}")), cx);
                } else if this.view.conversation == conversation {
                    this.host_draft = draft;
                }
            });
        }).detach();
    }

    fn run(&self, name: &'static str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        let sent = input.clone();
        let asked_in = self.view.conversation.clone();
        let answer = self.model.read(cx).call(name, input, cx);
        cx.spawn_in(window, async move |this, cx| {
            if let Err(error) = answer.await {
                let _ = this.update_in(cx, |this, window, cx| {
                    if let Some(draft) = rejected_draft(name, &sent) {
                        if this.view.conversation == asked_in {
                            this.restore_rejected_message(&draft, window, cx);
                        } else {
                            this.rejected_drafts.entry(asked_in).or_default().push(draft);
                        }
                    }
                    window.push_notification(Notification::error(error), cx);
                });
            }
        })
        .detach();
    }

    fn restore_rejected_message(&mut self, draft: &Value, window: &mut Window, cx: &mut Context<Self>) {
        if self.priority_send.as_ref().is_some_and(|priority| priority.matches_draft(draft)) {
            self.clear_priority_send(cx);
        }
        let typed = self.input.read(cx).value();
        let next = append_draft(&typed, &mut self.attachments, draft);
        self.reindex(&next);
        self.fill(next, window, cx);
        self.save_later(window, cx);
    }

    fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.view.dictation.is_some() {
            return self.dictate(window, cx);
        }
        if !self.extras.pending.is_empty() {
            return;
        }
        let draft = self.input.read(cx).value().to_string();
        let Some((name, input)) = outgoing_command(&self.view, &draft, &self.attachments) else {
            let view = &self.view;
            if view.connected && !view.is_principal_connected && view.dictation.is_none() && !draft.trim().is_empty() {
                let message = pick(
                    &view.locale,
                    "O agente está desconectado. Troque de agente ou reconecte.",
                    "The agent is disconnected. Switch agent or reconnect.",
                );
                window.push_notification(Notification::error(message), cx);
            }
            return;
        };
        if name == "submit" {
            self.learn_prompt(&draft, cx);
            self.attachments.clear();
            self.host_draft = Default::default();
            self.draft_writes.discard_pending(&self.view.conversation);
            self.save = None;
        }
        self.reindex("");
        self.extras.mention = None;
        self.fill(String::new(), window, cx);
        if name == "askSideConversation" {
            self.save_later(window, cx);
        }
        self.run(name, input, window, cx);
    }

    fn send_now(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let draft = self.input.read(cx).value().to_string();
        let Some((name, input)) = steer::steer_command(&self.view, &draft, &self.attachments) else {
            return;
        };
        if !self.extras.pending.is_empty() {
            return;
        }
        if name == "queueSendNow" {
            return self.run(name, input, window, cx);
        }
        self.learn_prompt(&draft, cx);
        self.save_now(window, cx);
        self.host_draft = Default::default();
        self.draft_writes.discard_pending(&self.view.conversation);
        self.save = None;
        self.reindex("");
        self.extras.mention = None;
        self.fill(String::new(), window, cx);
        self.run(name, input, window, cx);
    }

    fn load_models(&mut self, cx: &mut Context<Self>) {
        let Some(scope) = models_scope(&self.view) else { return };
        if !self.view.models.is_empty() {
            self.model
                .read(cx)
                .call("callModels", json!({ "engine": scope.1, "refresh": true }), cx)
                .detach();
            return;
        }
        if self.models_read.as_ref().is_some_and(|(owner, _)| *owner == scope) {
            return;
        }
        self.models_error = None;
        let answer = self.model.read(cx).call("models", Value::Null, cx);
        let asked = scope.clone();
        let task = cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.models_read = None;
                if models_scope(&this.view).as_ref() == Some(&asked) {
                    match answer {
                        Ok(Value::Array(models)) => {
                            this.fetched = Some((asked.1, models));
                            this.view = read_snapshot(&this.model.read(cx).store, this.fetched.as_ref());
                        }
                        Ok(_) => {}
                        Err(error) => {
                            this.models_error = Some(error.trim().lines().next().unwrap_or_default().to_owned());
                        }
                    }
                }
                cx.notify();
            });
        });
        self.models_read = Some((scope, task));
        cx.notify();
    }

    fn draft_actions(field: Div, cx: &mut Context<Self>) -> Div {
        field
            .capture_action(cx.listener(|this, _: &Paste, window, cx| this.paste_excerpt(window, cx)))
            .capture_action(cx.listener(|this, _: &Paste, window, cx| this.paste(window, cx)))
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| this.popup_move(-1, cx)))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| this.popup_move(1, cx)))
            .capture_action(cx.listener(|this, _: &IndentInline, window, cx| this.popup_choose(None, true, window, cx)))
            .capture_action(cx.listener(|this, enter: &Enter, window, cx| {
                if !enter.shift && !enter.secondary {
                    this.popup_choose(None, false, window, cx);
                }
            }))
            .capture_action(cx.listener(|this, _: &Escape, window, cx| this.popup_close(window, cx)))
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if newline(&event.keystroke) {
                    this.insert_at_caret("\n", false, window, cx);
                    cx.stop_propagation();
                }
            }))
    }

    pub fn is_empty(&self, cx: &App) -> bool {
        self.input.read(cx).value().is_empty() && self.attachments.is_empty() && self.extras.pending.is_empty()
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        self.message_field().focus_handle(cx).focus(window, cx);
    }

    pub(crate) fn fit_to_chat(composer: &Entity<Self>, available_height: Pixels, cx: &mut App) {
        let theme = Theme::global(cx);
        let text_area_height = available_height - theme.control.sm - px(COMPOSER_COLUMN_BOTTOM_PADDING);
        let max_rows = input_row_limit(text_area_height, theme.text_md.line);
        if composer.read(cx).max_rows == max_rows {
            return;
        }
        composer.update(cx, |composer, cx| {
            composer.max_rows = max_rows;
            let resize = |field: &Entity<TextareaState>, cx: &mut App| {
                field.update(cx, |input, cx| input.set_auto_grow(MIN_INPUT_ROWS, max_rows, cx));
            };
            resize(&composer.input, cx);
            let message = composer.message_field();
            if message != &composer.input {
                resize(message, cx);
            }
            cx.notify();
        });
    }
}

fn input_row_limit(available_height: Pixels, line_height: Pixels) -> usize {
    let rows = f32::from(available_height) * MAX_INPUT_SHARE_OF_CHAT_HEIGHT / f32::from(line_height);
    (rows as usize).max(MIN_INPUT_ROWS)
}

impl Render for Composer {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let message = self.message_field().clone();
        let is_preview = message != self.input;
        let focused = message.focus_handle(cx).is_focused(window);
        let filled = !self.input.read(cx).value().trim().is_empty()
            || !self.attachments.is_empty()
            || !self.extras.pending.is_empty();

        let chips = self.context_chips(&theme, cx);
        let popup = if is_preview { None } else { self.popup(&theme, cx) };
        let recording = self.extras.recording.read(cx).active().then(|| self.extras.recording.clone());
        let textarea = Textarea::new(&message)
            .readonly(is_preview)
            .token({
                let tint = theme.accent.opacity(0.15);
                move |token, _, _| InputToken::new(&token).bg(tint).border_color(tint)
            })
            .appearance(false)
            .disabled(!self.view.connected)
            .aria_label(pick(&self.view.locale, "Mensagem", "Message"))
            .with_size(ComponentSize::Small)
            .px(px(6.))
            .pt(px(8.))
            .pb(px(2.))
            .text_size(theme.text_md.size)
            .line_height(theme.text_md.line);
        let field = div()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(if focused { theme.accent.opacity(0.7) } else { theme.line })
            .bg(theme.surface)
            .when(!self.view.connected, |this| this.opacity(0.6))
            .on_drop(cx.listener(|this, paths: &ExternalPaths, window, cx| this.dropped(paths, window, cx)))
            .drag_over::<ExternalPaths>({
                let accent = theme.accent;
                move |style, _, _, _| style.border_dashed().border_color(accent)
            })
            .when(!is_preview, |field| Self::draft_actions(field, cx))
            .when(is_preview, |field| {
                field.capture_action(cx.listener(|this, enter: &Enter, window, cx| {
                    if !enter.shift && !enter.secondary {
                        this.dictate(window, cx);
                        cx.stop_propagation();
                    }
                }))
            })
            .children(recording)
            .children(chips)
            .child(div().relative().pb(self.prompt_overflow).child(textarea).child(Self::prompt_preview(cx)))
            .child(self.toolbar(filled, window, cx));

        div()
            .w_full()
            .flex_shrink_0()
            .px(px(COMPOSER_COLUMN_HORIZONTAL_PADDING))
            .pb(px(COMPOSER_COLUMN_BOTTOM_PADDING))
            .child(div().relative().children(popup).child(field))
    }
}

fn newline(key: &Keystroke) -> bool {
    let modifiers = key.modifiers;
    (key.key == "enter" && modifiers.alt && !modifiers.control && !modifiers.shift) || (key.key == "j" && modifiers.control && !modifiers.alt && !modifiers.shift)
}

fn icon(name: &str, size: Pixels) -> Icon {
    Icon::default()
        .path(kit::icon_path(name))
        .size(size)
        .flex_shrink_0()
}

fn truncated(label: String) -> Div {
    div().min_w_0().truncate().child(label)
}

fn chevrons(theme: &Theme) -> Glyph {
    kit::icon("ChevronsUpDown", theme.icon.xs, theme.subtle)
}

fn tip(label: &'static str) -> impl Fn(&mut Window, &mut App) -> AnyView {
    crate::design::key_badge::tooltip(label)
}

fn focus_toolbar_button(button: Stateful<Div>, theme: &Theme, background: Hsla) -> Stateful<Div> {
    button.tab_index(0).focus_visible(|style| style.bg(background).shadow(kit::focus_ring(theme)))
}

fn ghost_pill_button(id: &'static str, diameter: Pixels, theme: &Theme) -> Stateful<Div> {
    let (hover, foreground) = (theme.hover, theme.fg);
    pill(id, diameter, theme)
        .text_color(theme.muted)
        .hover(move |style| style.bg(hover).text_color(foreground))
}

fn pill(id: &'static str, diameter: Pixels, theme: &Theme) -> Stateful<Div> {
    div()
        .id(id)
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_center()
        .size(diameter)
        .rounded(theme.radius_pill)
}

#[cfg(test)]
mod tests {
    use super::{ComposerSnapshot, append_draft, models_scope, outgoing_command, queues_draft, read_snapshot, rejected_draft, toolkit_count};
    use crate::host::store::Store;
    use serde_json::json;

    fn ready() -> ComposerSnapshot {
        ComposerSnapshot {
            connected: true,
            is_principal_connected: true,
            ..ComposerSnapshot::default()
        }
    }

    #[test]
    fn input_growth_tracks_the_available_chat_height_and_zoom() {
        use gpui_kit::px;
        assert_eq!(super::input_row_limit(px(600.), px(20.)), 12);
        assert_eq!(super::input_row_limit(px(180.), px(20.)), 3);
        assert_eq!(super::input_row_limit(px(180.), px(28.)), 2);
        assert_eq!(super::input_row_limit(px(0.), px(28.)), 2);
    }

    #[test]
    fn alt_enter_and_ctrl_j_break_the_line() {
        let key = |text: &'static str| super::newline(&gpui_kit::Keystroke::parse(text).unwrap());
        assert!(key("alt-enter") && key("ctrl-j"));
        assert!(!key("enter") && !key("shift-enter") && !key("j"));
    }

    #[test]
    fn submitting_requires_a_connected_principal_except_for_sidebar_questions() {
        assert_eq!(outgoing_command(&ready(), "  \n", &[]), None);
        assert_eq!(
            outgoing_command(&ready(), "oi\n", &[]),
            Some(("submit", json!({"text": "oi\n", "attachments": []})))
        );
        let file = [json!({"id": "a"})];
        assert_eq!(
            outgoing_command(&ready(), "", &file).unwrap().1["attachments"],
            json!([{"id": "a"}])
        );
        for held in [
            ComposerSnapshot {
                connected: false,
                ..ready()
            },
            ComposerSnapshot {
                is_principal_connected: false,
                ..ready()
            },
            ComposerSnapshot {
                switching: true,
                ..ready()
            },
            ComposerSnapshot {
                dictation: Some("recording".into()),
                ..ready()
            },
        ] {
            assert_eq!(outgoing_command(&held, "oi", &[]), None);
        }
        let switching = ComposerSnapshot {
            switching: true,
            ..ready()
        };
        assert_eq!(
            outgoing_command(&switching, "/btw why?", &[]),
            Some(("askSideConversation", json!({"question": "why?"})))
        );
        assert_eq!(outgoing_command(&ready(), "/btwx", &[]).unwrap().0, "submit");
    }

    #[test]
    fn rejected_messages_preserve_original_text_and_attachments() {
        let sent = json!({"text": "oi", "attachments": [{"id": "a"}]});
        assert_eq!(rejected_draft("submit", &sent), Some(sent));
        let directed = json!({"text": "direcione"});
        assert_eq!(rejected_draft("steer", &directed), Some(directed));
        assert_eq!(rejected_draft("stopSessionWork", &json!(null)), None);
        assert_eq!(
            rejected_draft("askSideConversation", &json!({"question": "why?"})),
            Some(json!({"text": "/btw why?"}))
        );
    }

    #[test]
    fn busy_submission_queues_messages_and_attachments() {
        let busy = ComposerSnapshot { busy: true, ..ready() };
        assert!(queues_draft(&busy, "oi", &[]));
        assert!(queues_draft(&busy, "", &[json!({"id": "file"})]));
        assert!(!queues_draft(&busy, "/btw why?", &[]));
        assert!(!queues_draft(&busy, "/compact", &[]));
        assert!(!queues_draft(&ready(), "oi", &[]));
    }

    #[test]
    fn returned_message_joins_the_typed_one() {
        let mut held = vec![json!({"id": "a"})];
        let text = append_draft(
            "typed",
            &mut held,
            &json!({"text": "back", "attachments": [{"id": "a"}, {"id": "b"}]}),
        );
        assert_eq!(text, "typed\n\nback");
        assert_eq!(held.len(), 2);
        assert_eq!(append_draft("", &mut held, &json!({"text": "back"})), "back");
    }

    #[test]
    fn picker_shows_the_switch_target_and_scopes_the_catalogue_to_the_engine() {
        let mut store = Store::default();
        store
            .ready(json!({"snapshot": {
                "version": "1",
                "conversation": {"id": "c", "engine": "claude", "model": "opus", "mode": "code", "workspace": {"id": "w"}},
                "model": {"id": "opus", "name": "Opus", "efforts": ["low", "high"], "defaultEffort": "high"},
                "plugins": [{"id": "claude", "name": "Claude Code", "connected": true}, {"id": "codex", "name": "Codex", "connected": true}],
                "modelCatalogue": {"engine": "claude", "models": [{"id": "opus", "name": "Opus", "efforts": ["low", "high"]}]}
            }}))
            .unwrap();
        let now = read_snapshot(&store, None);
        assert_eq!(
            (now.model_name.as_deref(), now.effort.as_deref(), now.mode.as_str()),
            (Some("Opus"), Some("high"), "auto")
        );
        assert!(now.connected && now.is_principal_connected && now.ultracode_offered);
        assert_eq!(models_scope(&now), Some(("c".into(), "claude".into())));
        store
            .event(
                "snapshot",
                json!({"switching": true, "switchTarget": {"engine": "codex", "mode": "plan"}}),
            )
            .unwrap();
        let going = read_snapshot(&store, None);
        assert_eq!(
            (
                going.engine.as_str(),
                going.model_name,
                going.models.len(),
                going.efforts.len()
            ),
            ("codex", None, 0, 0)
        );
        assert_eq!(models_scope(&read_snapshot(&store, None)), None);
        store
            .event("snapshot", json!({"switching": false, "conversation": {"id": "c", "engine": "codex", "workspace": {"id": "w"}}}))
            .unwrap();
        assert_eq!(models_scope(&read_snapshot(&store, None)), Some(("c".into(), "codex".into())));
    }

    #[test]
    fn the_toolkit_counts_skills_commands_and_agents() {
        assert_eq!(toolkit_count(&json!(null)), 0);
        assert_eq!(
            toolkit_count(&json!({"skills": [1, 2], "commands": [3], "agents": [4, 5, 6],
                "mcp": [7], "instructions": [8], "particularities": [9]})),
            6
        );
    }
}
