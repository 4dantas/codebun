use futures::StreamExt as _;
use futures::channel::mpsc::UnboundedReceiver;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;

use super::session_lists::SessionLists;
use crate::host::bridge::{Bridge, Inbound};
use crate::host::store::{Changed, Store};
use crate::design::icon_pack::select_icon_pack;
use crate::design::theme::{Theme, ThemeCatalog};

pub enum ModelEvent {
    Changed(Changed),
    SessionListsChanged,
    Window(String),
    Other(String, Value),
}

#[derive(Default, Deserialize)]
pub struct SlashCommandCatalog {
    pub group: SlashCommandText,
    pub commands: Vec<SlashCommand>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SlashCommand {
    pub name: String,
    pub description: SlashCommandText,
    pub argument_hint: SlashCommandText,
    pub opens_menu: bool,
    pub show_in_palette: bool,
}

#[derive(Default, Deserialize)]
pub struct SlashCommandText {
    pt: String,
    en: String,
    es: Option<String>,
    fr: Option<String>,
    de: Option<String>,
}

impl SlashCommandText {
    pub fn for_locale(&self, locale: &str) -> &str {
        match locale {
            "pt" => &self.pt,
            "es" => self.es.as_deref().unwrap_or(&self.en),
            "fr" => self.fr.as_deref().unwrap_or(&self.en),
            "de" => self.de.as_deref().unwrap_or(&self.en),
            _ => &self.en,
        }
    }
}

#[derive(Clone, Copy)]
pub enum DeliveryTab {
    Changes,
    Review,
}

pub struct Model {
    pub pending_delivery: Option<(String, DeliveryTab)>,
    pub store: Store,
    bridge: Bridge,
    themes: ThemeCatalog,
    pub catalog: Value,
    pub slash_commands: SlashCommandCatalog,
    pub ready: bool,
    pub(super) session_lists: SessionLists,
}

impl EventEmitter<ModelEvent> for Model {}

impl Model {
    pub fn new(bridge: Bridge, inbound: UnboundedReceiver<Inbound>, cx: &mut Context<Self>) -> Self {
        cx.spawn(async move |weak_model, cx| {
            let mut inbound = inbound;
            while let Some(first_message) = inbound.next().await {
                let mut messages = vec![first_message];
                while let Ok(message) = inbound.try_recv() {
                    messages.push(message);
                }
                let mut messages = messages.into_iter().peekable();
                while messages.peek().is_some() {
                    if weak_model.update(cx, |model, cx| model.apply_inbound_batch(&mut messages, cx)).is_err() {
                        return;
                    }
                }
            }
        })
        .detach();
        Self {
            store: Store::default(),
            pending_delivery: None,
            bridge,
            themes: ThemeCatalog::new(cx.try_global::<Theme>().cloned().unwrap_or_default()),
            catalog: Value::Null,
            slash_commands: SlashCommandCatalog::default(),
            ready: false,
            session_lists: SessionLists::default(),
        }
    }

    fn apply_inbound_batch(&mut self, messages: impl Iterator<Item = Inbound>, cx: &mut Context<Self>) {
        let mut changes = Changed::default();
        for message in messages {
            match message {
                Inbound::Ready(reply) => self.apply_ready_reply(reply, &mut changes, cx),
                Inbound::Event(event_name, payload) if is_store_event(&event_name) => {
                    self.apply(&event_name, payload, &mut changes, cx);
                }
                Inbound::Event(event_name, payload) => {
                    emit_changes(std::mem::take(&mut changes), cx);
                    self.apply(&event_name, payload, &mut changes, cx);
                    break;
                }
                Inbound::Closed => cx.quit(),
            }
        }
        emit_changes(changes, cx);
    }

    fn apply_ready_reply(&mut self, reply: Result<Value, String>, changes: &mut Changed, cx: &mut Context<Self>) {
        let applied = reply.and_then(|payload| self.store.ready(payload).map_err(|error| {
            eprintln!("codebun-ui: unreadable ready: {error}");
            crate::design::i18n::pick(self.store.locale(), "O aplicativo recebeu dados inválidos. Tente novamente.", "The app received invalid data. Try again.").to_owned()
        }));
        match applied {
            Ok(initial_changes) => {
                self.ready = true;
                changes.add(initial_changes);
                self.select_appearance(cx);
                cx.emit(ModelEvent::Other("$ready".into(), Value::Null));
            }
            Err(error) => {
                eprintln!("codebun-ui: ready failed: {error}");
                cx.emit(ModelEvent::Other("$readyFailed".into(), error.into()));
            }
        }
    }

    pub fn apply(&mut self, event_name: &str, payload: Value, changed: &mut Changed, cx: &mut Context<Self>) {
        if event_name == "snapshot" {
            self.session_lists.remember_departing_project(&self.store, &payload);
        }
        match event_name {
            "themes" => match serde_json::from_value(payload.clone()) {
                Ok(definitions) => {
                    self.catalog = payload;
                    self.themes.replace(definitions);
                    self.select_theme(cx);
                }
                Err(error) => eprintln!("codebun-ui: unreadable themes: {error}"),
            },
            "slashCommands" => match serde_json::from_value(payload) {
                Ok(catalog) => self.slash_commands = catalog,
                Err(error) => eprintln!("codebun-ui: unreadable slash commands: {error}"),
            },
            _ if is_store_event(event_name) => match self.store.event(event_name, payload) {
                Ok(mut store_changes) => {
                    if std::mem::take(&mut store_changes.transcript_resync) {
                        self.resync_transcript(cx);
                    }
                    if store_changes.snapshot {
                        self.select_appearance(cx);
                    }
                    changed.add(store_changes);
                }
                Err(error) => eprintln!("codebun-ui: unreadable {event_name}: {error}"),
            },
            "$window" => cx.emit(ModelEvent::Window(payload.as_str().unwrap_or_default().to_owned())),
            _ => cx.emit(ModelEvent::Other(event_name.to_owned(), payload)),
        }
    }

    fn resync_transcript(&self, cx: &mut Context<Self>) {
        let reply = self.bridge.call("$resyncTranscript", Value::Null);
        cx.spawn(async move |weak_model, cx| {
            if let Err(error) = reply.await {
                eprintln!("codebun-ui: transcript resync failed: {error}");
                let _ = weak_model.update(cx, |model, _| {
                    model.store.is_transcript_resync_pending = false;
                });
            }
        }).detach();
    }

    pub fn set_ui(&mut self, cx: &mut Context<Self>, change: impl FnOnce(&mut crate::host::store::Ui)) {
        let previous_ui = self.store.ui.clone();
        change(&mut self.store.ui);
        if self.store.ui != previous_ui {
            cx.emit(ModelEvent::Changed(Changed { ui: true, ..Changed::default() }));
        }
    }

    pub fn navigate(&mut self, view: &str, cx: &mut Context<Self>) {
        self.set_ui(cx, |ui| ui.view = view.to_owned());
    }

    pub fn themes(&self) -> &[crate::design::theme::ThemeDefinition] {
        self.themes.definitions()
    }

    pub fn set_appearance(&mut self, appearance: crate::design::theme::AppearancePreferences, cx: &mut App) {
        self.themes.set_appearance(appearance, cx);
    }

    fn select_appearance(&mut self, cx: &mut App) {
        select_icon_pack(self.store.snapshot.pointer("/iconPacks/active").and_then(Value::as_str), cx);
        self.select_theme(cx);
    }

    fn select_theme(&mut self, cx: &mut App) {
        if cx.try_global::<Theme>().is_some_and(|theme| !Arc::ptr_eq(&theme.agents, &self.store.agents)) {
            cx.global_mut::<Theme>().agents = self.store.agents.clone();
            cx.refresh_windows();
        }
        self.themes.select(self.store.active_theme(), cx);
    }

    pub fn call_with_error_code(&self, command: &str, input: Value, cx: &App) -> Task<Result<Value, super::bridge::RequestError>> {
        let reply = self.bridge.call_with_error_code(command, input);
        cx.spawn(async move |_| reply.await)
    }

    pub fn call(&self, command: &str, input: Value, cx: &App) -> Task<Result<Value, String>> {
        let reply = self.bridge.call(command, input);
        cx.spawn(async move |_| reply.await)
    }
}

fn is_store_event(event_name: &str) -> bool {
    matches!(event_name, "snapshot" | "transcript" | "sessions" | "hostPressure")
}

fn emit_changes(changed: Changed, cx: &mut Context<Model>) {
    if changed != Changed::default() {
        cx.emit(ModelEvent::Changed(changed));
    }
}

#[cfg(test)]
#[path = "model/tests.rs"]
mod tests;

#[cfg(test)]
#[path = "model/icon_pack_tests.rs"]
mod icon_pack_tests;
