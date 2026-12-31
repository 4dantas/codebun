use crate::design::WindowScope;
use crate::screens::extensions::ui::ButtonStyle;
use std::collections::{HashMap, HashSet};

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::ButtonVariant;
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::{i18n::pick, theme::Theme};
use crate::host::model::Model;

use super::hub_components::{form_input, items, text};
use super::{ExtensionsScreen, dialog, skeletons, ui};

#[derive(PartialEq)]
enum InstallStatus {
    Installing,
    CancelRequested,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentAction {
    Install,
    Update,
    Remove,
    Cancel,
    Unavailable,
}

impl AgentAction {
    fn label(self, locale: &str) -> &'static str {
        match self {
            Self::Install | Self::Unavailable => pick(locale, "Instalar", "Install"),
            Self::Update => pick(locale, "Atualizar", "Update"),
            Self::Remove => pick(locale, "Remover", "Remove"),
            Self::Cancel => pick(locale, "Cancelar", "Cancel"),
        }
    }

    fn command(self) -> Option<&'static str> {
        match self {
            Self::Install | Self::Update => Some("agentRegistryInstall"),
            Self::Remove => Some("agentRegistryRemove"),
            Self::Cancel => Some("agentRegistryCancel"),
            Self::Unavailable => None,
        }
    }
}

fn author_names(agent: &Value) -> String {
    agent["authors"].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(", ")
}

fn agent_actions(agent: &Value, is_install_pending: bool) -> &'static [AgentAction] {
    use AgentAction::*;
    if is_install_pending || agent["isInstalling"] == true {
        return &[Cancel];
    }
    let has_distribution = agent["distribution"].is_string();
    if agent["installedVersion"].is_string() {
        return if agent["hasUpdate"] == true && has_distribution {
            &[Update, Remove]
        } else {
            &[Remove]
        };
    }
    if has_distribution { &[Install] } else { &[Unavailable] }
}

pub(super) struct AgentRegistry {
    model: Entity<Model>,
    locale: String,
    search: Entity<InputState>,
    agents: Vec<Value>,
    error: Option<String>,
    load: Option<Task<()>>,
    installs: HashMap<String, InstallStatus>,
    pending_controls: HashSet<String>,
    errors: HashMap<String, String>,
    generation: u64,
    _search_changes: Subscription,
}

impl ExtensionsScreen {
    pub(super) fn open_agent_registry(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = &self.shown.locale;
        let registry = self
            .agent_registry
            .get_or_insert_with(|| cx.new(|cx| AgentRegistry::new(self.model.clone(), locale, window, cx)));
        registry.update(cx, |registry, cx| {
            registry.start_generation();
            registry.locale = locale.clone();
            registry.search.update(cx, |input, cx| {
                input.set_placeholder(pick(locale, "Buscar agentes", "Search agents"), window, cx)
            });
            registry.reload_agents(cx);
        });
        dialog(pick(locale, "Registro ACP", "ACP registry").into(), 620., registry.clone().into(), WindowScope { window, cx });
    }
}

impl AgentRegistry {
    fn new(model: Entity<Model>, locale: &str, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let search = form_input("", pick(locale, "Buscar agentes", "Search agents"), window, cx);
        let changes = cx.subscribe(&search, |registry: &mut Self, _, event, cx| {
            if matches!(event, InputEvent::Change) {
                registry.reload_agents(cx);
            }
        });
        Self {
            model,
            locale: locale.to_owned(),
            search,
            agents: Vec::new(),
            error: None,
            load: None,
            installs: HashMap::new(),
            pending_controls: HashSet::new(),
            errors: HashMap::new(),
            generation: 0,
            _search_changes: changes,
        }
    }

    fn start_generation(&mut self) {
        self.generation += 1;
        self.installs.clear();
        self.pending_controls.clear();
        self.errors.clear();
    }

    fn reload_agents(&mut self, cx: &mut Context<Self>) {
        self.error = None;
        let query = self.search.read(cx).value().to_string();
        let listing = self.model.read(cx).call("agentRegistryList", json!({ "query": query }), cx);
        self.load = Some(cx.spawn(async move |registry, cx| {
            let listing = listing.await;
            let _ = registry.update(cx, |registry, cx| {
                match listing {
                    Ok(mut listing) => {
                        registry.error = listing["error"].as_str().map(str::to_owned);
                        registry.agents = items(listing["agents"].take());
                    }
                    Err(error) => registry.error = Some(error),
                }
                registry.load = None;
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn apply_action(&mut self, agent_id: String, action: AgentAction, cx: &mut Context<Self>) {
        let Some(command) = action.command() else { return };
        let is_install = matches!(action, AgentAction::Install | AgentAction::Update);
        if is_install {
            if self.installs.contains_key(&agent_id) {
                return;
            }
            self.installs.insert(agent_id.clone(), InstallStatus::Installing);
        } else if !self.pending_controls.insert(agent_id.clone()) {
            return;
        } else if action == AgentAction::Cancel
            && let Some(status) = self.installs.get_mut(&agent_id)
        {
            *status = InstallStatus::CancelRequested;
        }
        self.errors.remove(&agent_id);
        let model = self.model.clone();
        let generation = self.generation;
        let reply = model.read(cx).call(command, json!({ "id": agent_id }), cx);
        cx.spawn(async move |registry, cx| {
            let reply = reply.await;
            if action != AgentAction::Cancel {
                cx.update(|cx| model.read(cx).call("pluginsRefresh", Value::Null, cx).detach());
            }
            let _ = registry.update(cx, |registry, cx| {
                if registry.generation == generation {
                    registry.finish_action(agent_id, action, reply, cx);
                } else {
                    registry.reload_agents(cx);
                }
            });
        })
        .detach();
        cx.notify();
    }

    fn confirm_removal(&self, agent_id: String, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.locale.as_str();
        let name = self.agents.iter().find(|agent| agent["id"] == agent_id.as_str()).map_or_else(|| agent_id.clone(), |agent| text(agent, "name").to_string());
        let title = pick(locale, "Remover {name}?", "Remove {name}?").replace("{name}", &name);
        let description = pick(
            locale,
            "O agente sai do CodeBun e os arquivos baixados são apagados. Você pode instalar de novo depois.",
            "The agent leaves CodeBun and its downloaded files are deleted. You can install it again later.",
        );
        let (cancel, remove) = (pick(locale, "Cancelar", "Cancel"), pick(locale, "Remover", "Remove"));
        let registry = cx.weak_entity();
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let (registry, agent_id) = (registry.clone(), agent_id.clone());
            let buttons = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(cancel)
                .ok_text(remove)
                .ok_variant(ButtonVariant::Danger)
                .on_ok(move |_, _, cx| {
                    let _ = registry.update(cx, |registry, cx| registry.apply_action(agent_id.clone(), AgentAction::Remove, cx));
                    true
                });
            dialog.width(px(380.)).title(title.clone()).description(description).button_props(buttons)
        });
    }

    fn finish_action(&mut self, agent_id: String, action: AgentAction, reply: Result<Value, String>, cx: &mut Context<Self>) {
        let was_cancelled = match action {
            AgentAction::Install | AgentAction::Update => self.installs.remove(&agent_id) == Some(InstallStatus::CancelRequested),
            _ => {
                self.pending_controls.remove(&agent_id);
                false
            }
        };
        if !was_cancelled && let Err(error) = reply {
            if action == AgentAction::Cancel
                && let Some(status) = self.installs.get_mut(&agent_id)
            {
                *status = InstallStatus::Installing;
            }
            self.errors.insert(agent_id, error);
        }
        self.reload_agents(cx);
    }

    fn action_button(&self, agent_id: &str, action: AgentAction, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let agent_id = agent_id.to_owned();
        let is_disabled = action == AgentAction::Unavailable
            || self.pending_controls.contains(&agent_id)
            || (self.load.is_some() && action != AgentAction::Cancel)
            || (action == AgentAction::Cancel && self.installs.get(&agent_id) == Some(&InstallStatus::CancelRequested));
        let button = ui::button(
            SharedString::from(format!("{action:?}-{agent_id}")),
            action.label(&self.locale),
            ButtonStyle { variant: ui::Variant::Secondary, is_small: true, is_disabled, theme },
            cx.listener(move |registry, _, window, cx| match action {
                AgentAction::Remove => registry.confirm_removal(agent_id.clone(), window, cx),
                _ => registry.apply_action(agent_id.clone(), action, cx),
            }),
        );
        if action == AgentAction::Unavailable {
            button.tooltip(pick(
                &self.locale,
                "Sem distribuição para este sistema.",
                "No distribution for this system.",
            ))
        } else {
            button
        }
    }

    fn agent_row(&self, agent: &Value, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let agent_id = text(agent, "id");
        let actions = agent_actions(agent, self.installs.contains_key(&agent_id));
        let mut details = vec![
            text(agent, "version"),
            author_names(agent),
            text(agent, "distribution"),
        ];
        if let Some(version) = agent["installedVersion"].as_str() {
            details.push(format!("{} v{version}", pick(&self.locale, "Instalado", "Installed")));
        }
        if agent["hasUpdate"] == true {
            details.push(pick(&self.locale, "Atualização disponível", "Update available").into());
        }
        if actions == [AgentAction::Cancel] {
            details.push(pick(&self.locale, "Instalando…", "Installing…").into());
        }
        details.retain(|field| !field.is_empty());
        let error = self.errors.get(&agent_id).map(String::as_str).or(agent["installError"].as_str());
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .py(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(div().font_weight(FontWeight::SEMIBOLD).child(text(agent, "name")))
            .child(ui::line(details.join(" · "), theme.muted, theme))
            .child(ui::line(text(agent, "description"), theme.fg, theme))
            .children(error.map(|error| ui::line(error.to_owned(), theme.error, theme)))
            .child(
                div()
                    .flex()
                    .gap(px(8.))
                    .children(actions.iter().map(|action| self.action_button(&agent_id, *action, theme, cx))),
            )
    }
}

impl Render for AgentRegistry {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let has_no_results = self.agents.is_empty() && self.error.is_none();
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .children(self.error.as_ref().map(|error| ui::line(error.clone(), theme.error, &theme)))
            .child(Input::new(&self.search))
            .child(
                div()
                    .id("acp-registry-rows")
                    .max_h(px(420.))
                    .overflow_y_scroll()
                    .children((has_no_results && self.load.is_some()).then(|| skeletons::agents(&self.locale, &theme)))
                    .children((has_no_results && self.load.is_none()).then(|| {
                        ui::line(pick(&self.locale, "Nenhum agente encontrado.", "No agents found."), theme.muted, &theme)
                    }))
                    .children(self.agents.iter().map(|agent| self.agent_row(agent, &theme, cx))),
            )
    }
}

#[cfg(test)]
mod tests {
    use super::{AgentAction::*, agent_actions};
    use serde_json::json;

    #[test]
    fn registry_actions_follow_distribution_installation_and_pending_requests() {
        let available = json!({"distribution":"npx"});
        assert_eq!(agent_actions(&available, false), [Install]);
        assert_eq!(agent_actions(&available, true), [Cancel]);
        assert_eq!(agent_actions(&json!({}), false), [Unavailable]);
        let mut installed = json!({"installedVersion":"1", "distribution":"binary"});
        assert_eq!(agent_actions(&installed, false), [Remove]);
        installed["hasUpdate"] = true.into();
        assert_eq!(agent_actions(&installed, false), [Update, Remove]);
        installed["isInstalling"] = true.into();
        assert_eq!(agent_actions(&installed, false), [Cancel]);
    }
}
