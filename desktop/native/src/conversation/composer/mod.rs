mod refresh;
mod drafts;
use drafts::{outgoing_command, queues_draft, append_draft, rejected_draft};
mod sending;
mod model_selection;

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
use crate::conversation::agent::context::{field, is_same_attachment};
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

    pub fn is_empty(&self, cx: &App) -> bool {
        self.input.read(cx).value().is_empty() && self.attachments.is_empty() && self.extras.pending.is_empty()
    }

    pub(crate) fn is_empty_field_focused(&self, window: &Window, cx: &App) -> bool {
        self.input.focus_handle(cx).is_focused(window) && self.view.dictation.is_none() && self.is_empty(cx)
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
            .token(|token, _, cx| extras::mention_token(token, Theme::global(cx)))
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
    !modifiers.shift
        && matches!((key.key.as_str(), modifiers.alt, modifiers.control), ("enter", true, false) | ("j", false, true))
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
mod tests;
