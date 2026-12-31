use crate::design::WindowScope;
use std::time::Duration;

use gpui_kit::*;
use serde_json::{Value, json};

use super::catalog::{self, Verb};
use super::{ExtensionsScreen, run_host_command};
use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};

const INSTALL_POLL_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Default)]
pub(super) struct LanguageServers {
    pub listed: Vec<Value>,
    pub(super) error: Option<String>,
    is_feature_on: Option<bool>,
    pending_load: Option<Task<()>>,
}

impl LanguageServers {
    pub(super) fn is_loading(&self) -> bool {
        self.pending_load.is_some() && self.listed.is_empty()
    }
}

fn is_server_notice(event: &ModelEvent) -> bool {
    matches!(event, ModelEvent::Other(name, payload) if name == "plugin" && payload["id"] == "lsp" && payload["name"] == "server")
}

impl ExtensionsScreen {
    pub(super) fn observe_language_servers(model: &Entity<Model>, cx: &mut Context<Self>) -> Subscription {
        cx.subscribe(model, |this: &mut Self, _, event: &ModelEvent, cx| {
            if is_server_notice(event) && this.language_servers.is_feature_on == Some(true) {
                this.reload_language_servers(Duration::ZERO, cx);
            }
        })
    }

    pub(super) fn follow_language_feature(&mut self, cx: &mut Context<Self>) {
        let is_feature_on = self.shown.features["lsp"] != false;
        if self.language_servers.is_feature_on.replace(is_feature_on) == Some(is_feature_on) {
            return;
        }
        if is_feature_on {
            self.reload_language_servers(Duration::ZERO, cx);
        } else {
            self.language_servers = LanguageServers { is_feature_on: Some(false), ..Default::default() };
            cx.notify();
        }
    }

    fn reload_language_servers(&mut self, delay: Duration, cx: &mut Context<Self>) {
        self.language_servers.error = None;
        self.language_servers.pending_load = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(delay).await;
            let Ok(answer) = this.update(cx, |this, cx| {
                this.model.read(cx).call("plugin", json!({ "id": "lsp", "name": "servers", "input": null }), cx)
            }) else {
                return;
            };
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| this.accept_language_servers(answer, cx));
        }));
        if self.language_servers.is_loading() {
            cx.notify();
        }
    }

    fn accept_language_servers(&mut self, answer: Result<Value, String>, cx: &mut Context<Self>) {
        self.language_servers.pending_load = None;
        self.language_servers.error = match answer {
            Ok(Value::Array(servers)) => {
                self.language_servers.listed = servers;
                None
            }
            Ok(_) => Some(pick(&self.shown.locale, "Lista de servidores indisponível.", "Server list unavailable.").into()),
            Err(error) => Some(error),
        };
        if self.language_servers.listed.iter().any(|server| server["installing"] == true) {
            self.reload_language_servers(INSTALL_POLL_INTERVAL, cx);
        }
        cx.notify();
    }

    pub(super) fn run_language_server_verb(&mut self, extension_id: &str, verb: Verb, window: &mut Window, cx: &mut Context<Self>) {
        let input = catalog::language_command(extension_id, verb);
        if verb == Verb::Install {
            let server_id = input["input"]["id"].clone();
            if let Some(server) = self.language_servers.listed.iter_mut().find(|server| server["id"] == server_id) {
                server["installing"] = Value::Bool(true);
            }
        }
        let answer = run_host_command(&self.model, "plugin", input, WindowScope { window, cx });
        if verb == Verb::Install {
            self.reload_language_servers(INSTALL_POLL_INTERVAL, cx);
        }
        cx.spawn(async move |this, cx| {
            answer.await;
            let _ = this.update(cx, |this, cx| this.reload_language_servers(Duration::ZERO, cx));
        })
        .detach();
        cx.notify();
    }
}
