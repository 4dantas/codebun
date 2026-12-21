use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, FocusableExt as _, Icon, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;

use super::card_agents::{self, HostAgentLogin};
use super::configure_dialog::{ConfigureEnvironmentDialog, DialogContext, build_alert_box, build_strip_box};
use super::installation;
use super::machines::messages;
use super::ui;

const AGENT_ICON_SIZE: f32 = 20.;
const RTK_ITEM: &str = "rtk";

#[derive(Default)]
pub(super) struct MachineAgents {
    report: Value,
    selection: Vec<String>,
    installation: Value,
    pub(super) is_pending: bool,
    has_inspected: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AgentState {
    Missing,
    RequiresNpm,
    Current,
    Unverified,
    Outdated,
}

fn read_agent_state(agent: &Value) -> AgentState {
    if agent["installed"] != true {
        return if agent["requiresNpm"] == true { AgentState::RequiresNpm } else { AgentState::Missing };
    }
    if agent["latest"].is_string() {
        AgentState::Outdated
    } else if agent["hasCheckedLatest"] == true {
        AgentState::Current
    } else {
        AgentState::Unverified
    }
}

fn list_agents(report: &Value) -> impl Iterator<Item = &Value> {
    report["agents"].as_array().into_iter().flatten()
}

fn choose_default_agents(report: &Value, principal_engine: Option<&str>) -> Vec<String> {
    let mut chosen: Vec<String> = list_agents(report)
        .filter(|agent| match read_agent_state(agent) {
            AgentState::Outdated => true,
            AgentState::Missing => agent["isConnectedHere"] == true || agent["engine"].as_str() == principal_engine,
            AgentState::Current | AgentState::Unverified | AgentState::RequiresNpm => false,
        })
        .filter_map(|agent| agent["engine"].as_str().map(str::to_owned))
        .collect();
    if card_agents::is_rtk_pending(&report["rtk"]) {
        chosen.push(RTK_ITEM.to_owned());
    }
    chosen
}

fn can_set_up_rtk(rtk: &Value) -> bool {
    rtk.is_object() && (rtk["installed"] != true || rtk["pendingEngines"].as_array().is_some_and(|engines| !engines.is_empty()))
}

fn describe_inventory(report: &Value, locale: &str) -> String {
    let installed_count = list_agents(report).filter(|agent| agent["installed"] == true).count();
    let outdated_count = list_agents(report).filter(|agent| read_agent_state(agent) == AgentState::Outdated).count();
    if installed_count == 0 {
        return pick(locale, "Nenhum agente instalado nesta máquina.", "No agent is installed on this machine.").to_owned();
    }
    let has_unverified = list_agents(report).any(|agent| read_agent_state(agent) == AgentState::Unverified);
    if outdated_count == 0 && has_unverified {
        return pick(locale, "Instalados: {installed}", "Installed: {installed}").replace("{installed}", &installed_count.to_string());
    }
    if outdated_count == 0 {
        return pick(locale, "Instalados: {installed} · Em dia", "Installed: {installed} · Up to date")
            .replace("{installed}", &installed_count.to_string());
    }
    pick(locale, "Instalados: {installed} · Com atualização: {outdated}", "Installed: {installed} · Update available: {outdated}")
        .replace("{installed}", &installed_count.to_string())
        .replace("{outdated}", &outdated_count.to_string())
}

fn describe_failure(status: &str, locale: &str) -> &'static str {
    match status {
        "installFailed" => pick(locale, "O comando de instalação falhou na máquina.", "The installation command failed on the machine."),
        "installTimedOut" => pick(locale, "A instalação passou de 10 minutos e foi interrompida.", "The installation ran past 10 minutes and was stopped."),
        "updateUnchanged" => pick(
            locale,
            "A atualização terminou, mas a versão continua a mesma. Atualize o agente pelo terminal da máquina.",
            "The update finished, but the version is still the same. Update the agent from a terminal on the machine.",
        ),
        "agentNotFound" => pick(
            locale,
            "A instalação terminou, mas o comando não apareceu no PATH do usuário SSH.",
            "The installation finished, but the command did not show up on the SSH user’s PATH.",
        ),
        "rtkFailed" => pick(
            locale,
            "A máquina não conseguiu baixar ou ativar o RTK. Confira o acesso dela ao GitHub e tente de novo.",
            "The machine could not download or switch on RTK. Check its access to GitHub and try again.",
        ),
        _ => messages::guidance(status, locale),
    }
}

impl MachineAgents {
    fn status(&self) -> &str {
        self.report["status"].as_str().unwrap_or_default()
    }

    fn is_installing(&self) -> bool {
        installation::is_running(&self.installation)
    }

    pub(super) fn is_busy(&self) -> bool {
        self.is_pending || self.is_installing()
    }

    fn record_installation(&mut self, installation: Value) -> bool {
        if self.is_installing() && !installation::is_running(&installation) {
            self.has_inspected = false;
        }
        self.installation = installation;
        !self.has_inspected
    }

    fn apply_report(&mut self, report: Value, principal_engine: Option<&str>) {
        self.selection = choose_default_agents(&report, principal_engine);
        self.report = report;
    }

    fn is_selected(&self, engine: &str) -> bool {
        self.selection.iter().any(|selected| selected == engine)
    }

    fn select_agent(&mut self, engine: &str, is_selected: bool) {
        self.selection.retain(|selected| selected != engine);
        if is_selected {
            self.selection.push(engine.to_owned());
        }
    }

    fn selected_states(&self) -> Vec<AgentState> {
        list_agents(&self.report)
            .filter(|agent| agent["engine"].as_str().is_some_and(|engine| self.is_selected(engine)))
            .map(read_agent_state)
            .collect()
    }

    fn installs_rtk(&self) -> bool {
        self.is_selected(RTK_ITEM) && can_set_up_rtk(&self.report["rtk"])
    }

    fn selected_engines(&self) -> Vec<&str> {
        self.selection.iter().map(String::as_str).filter(|selected| *selected != RTK_ITEM).collect()
    }

    fn has_failed_rtk(&self) -> bool {
        self.installation["stage"] == RTK_ITEM && self.installation["failure"].is_object() && can_set_up_rtk(&self.report["rtk"])
    }

    fn failed_engine(&self) -> Option<&str> {
        let failure = &self.installation["failure"];
        let engine = failure["failedEngine"].as_str().filter(|_| self.installation["stage"] == "agent")?;
        let is_resolved = list_agents(&self.report)
            .any(|agent| agent["engine"] == engine && agent["installed"] == true && agent["latest"].is_null());
        (!is_resolved).then_some(engine)
    }

    fn action_label(&self, locale: &str) -> &'static str {
        let states = self.selected_states();
        let installs = states.contains(&AgentState::Missing) || self.installs_rtk();
        let updates = states.contains(&AgentState::Outdated);
        match (installs, updates) {
            (true, true) => pick(locale, "Instalar e atualizar", "Install and update"),
            (false, true) => pick(locale, "Atualizar", "Update"),
            _ => pick(locale, "Instalar", "Install"),
        }
    }
}

impl ConfigureEnvironmentDialog {
    pub(super) fn sync_machine_agents(&mut self, installation: Value, is_shown: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.machine_agents.record_installation(installation) && is_shown && !self.machine_agents.is_busy() {
            self.inspect_machine_agents(window, cx);
        }
    }

    fn inspect_machine_agents(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(machine_id) = self.target.machine_id().map(str::to_owned) else { return };
        if self.machine_agents.is_pending {
            return;
        }
        self.machine_agents.is_pending = true;
        self.machine_agents.has_inspected = true;
        ui::request(&self.model, "inspectMachineAgents", json!({ "id": machine_id }), window, cx, |dialog, answer, window, cx| {
            dialog.machine_agents.is_pending = false;
            match answer {
                Err(error) => {
                    ui::toast_error(error, window, cx);
                    dialog.machine_agents.report = json!({ "status": "offline" });
                }
                Ok(report) => dialog.apply_machine_agents(report, cx),
            }
        });
        cx.notify();
    }

    fn apply_machine_agents(&mut self, report: Value, cx: &mut Context<Self>) {
        let principal_engine = self.model.read(cx).store.snapshot["execution"]["principalEngine"].as_str().map(str::to_owned);
        self.machine_agents.apply_report(report, principal_engine.as_deref());
    }

    fn install_machine_agents(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(machine_id) = self.target.machine_id().map(str::to_owned) else { return };
        let (engines, installs_rtk) = (self.machine_agents.selected_engines(), self.machine_agents.installs_rtk());
        if self.machine_agents.is_busy() || (engines.is_empty() && !installs_rtk) {
            return;
        }
        let request = json!({ "id": machine_id, "engines": engines, "installsRtk": installs_rtk });
        self.machine_agents.is_pending = true;
        ui::request(&self.model, "installMachineAgents", request, window, cx, |dialog, answer, window, cx| {
            dialog.machine_agents.is_pending = false;
            match answer {
                Err(error) => ui::toast_error(error, window, cx),
                Ok(report) if report["status"] == "ready" => dialog.apply_machine_agents(report, cx),
                Ok(_) => dialog.inspect_machine_agents(window, cx),
            }
        });
        cx.notify();
    }

    pub(super) fn build_machine_agents_strip(&self, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme) = (view.locale, view.theme);
        let agents = &self.machine_agents;
        if agents.is_installing() {
            return build_strip_box(theme).child(installation::build_progress(&agents.installation, view.agents, locale, theme));
        }
        let has_outdated = list_agents(&agents.report).any(|agent| read_agent_state(agent) == AgentState::Outdated);
        let has_installed = list_agents(&agents.report).any(|agent| agent["installed"] == true);
        let (glyph, color, message) = match agents.status() {
            _ if agents.is_pending => (
                "Clock",
                theme.muted,
                pick(locale, "Verificando os agentes na máquina…", "Checking the agents on the machine…").to_owned(),
            ),
            "ready" if has_outdated => ("Download", theme.info, describe_inventory(&agents.report, locale)),
            "ready" if has_installed => ("CheckCircle2", theme.success, describe_inventory(&agents.report, locale)),
            "ready" => ("Layers", theme.muted, describe_inventory(&agents.report, locale)),
            status => ("TriangleAlert", theme.warning, messages::guidance(status, locale).to_owned()),
        };
        build_strip_box(theme)
            .child(kit::icon(glyph, theme.icon.md, color))
            .child(div().flex_1().min_w(px(180.)).text_size(theme.text_sm.size).text_color(theme.fg).child(message))
            .child(
                ui::button("configure-agents-refresh", pick(locale, "Verificar", "Check"))
                    .icon(Icon::default().path(kit::icon_path("RefreshCw")))
                    .disabled(agents.is_busy())
                    .on_click(cx.listener(|dialog, _, window, cx| dialog.inspect_machine_agents(window, cx))),
            )
    }

    fn start_host_login(&mut self, login: HostAgentLogin, window: &mut Window, cx: &mut Context<Self>) {
        let execution = self.execution.clone();
        window.close_dialog(cx);
        let _ = execution.update(cx, |view, cx| view.start_host_agent_login(login, window, cx));
    }

    pub(super) fn build_machine_agents_failure(&self, view: &DialogContext) -> Option<Div> {
        let (locale, theme) = (view.locale, view.theme);
        let failure = &self.machine_agents.installation["failure"];
        let failed_name = if self.machine_agents.has_failed_rtk() {
            SharedString::from("RTK")
        } else {
            view.agents.product_label(self.machine_agents.failed_engine()?)
        };
        let title = pick(locale, "{agent} não foi instalado.", "{agent} was not installed.").replace("{agent}", &failed_name);
        let explanation = describe_failure(failure["status"].as_str().unwrap_or_default(), locale);
        Some(
            build_alert_box(theme.warning, theme).child(
                div()
                    .flex_1()
                    .min_w(px(0.))
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(div().text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM).child(title))
                    .child(ui::note(explanation, theme))
                    .children(failure["detail"].as_str().map(|detail| ui::mono(detail.to_owned(), theme))),
            ),
        )
    }

    pub(super) fn build_machine_agents_section(&self, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let (locale, theme) = (view.locale, view.theme);
        if self.machine_agents.status() != "ready" {
            return None;
        }
        let mut rows: Vec<Div> = list_agents(&self.machine_agents.report)
            .enumerate()
            .filter_map(|(index, agent)| self.build_machine_agent_row(index, agent, view, cx))
            .collect();
        rows.extend(self.build_rtk_row(rows.len(), view, cx));
        let lacks_npm = list_agents(&self.machine_agents.report).any(|agent| read_agent_state(agent) == AgentState::RequiresNpm);
        Some(
            div()
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(div().rounded(theme.radius_xl).border_1().border_color(theme.line).bg(theme.surface).overflow_hidden().children(rows))
                .when(lacks_npm, |section| {
                    section.child(ui::note_with_icon(
                        "TriangleAlert",
                        pick(
                            locale,
                            "Alguns agentes são instalados pelo npm. Instale o Node.js na máquina e clique em Verificar.",
                            "Some agents are installed through npm. Install Node.js on the machine and click Check.",
                        ),
                        theme.warning,
                        theme,
                    ))
                })
                .child(ui::note_with_icon(
                    "Info",
                    pick(
                        locale,
                        "Os agentes rodam com o usuário SSH, sem contêiner. Depois de instalar, clique em Entrar: o login abre num terminal ligado à máquina.",
                        "Agents run as the SSH user, with no container. After installing, click Sign in: the login opens in a terminal connected to the machine.",
                    ),
                    theme.muted,
                    theme,
                )),
        )
    }

    fn build_machine_agent_row(&self, index: usize, agent: &Value, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let theme = view.theme;
        let engine = agent["engine"].as_str()?;
        let state = read_agent_state(agent);
        let is_selected = self.machine_agents.is_selected(engine);
        let agent_name = view.agents.product_label(engine);
        let toggled = engine.to_owned();
        let can_change = matches!(state, AgentState::Missing | AgentState::Outdated);
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(12.))
                .px(px(14.))
                .py(px(11.))
                .when(index > 0, |row| row.border_t_1().border_color(theme.line_subtle))
                .child(ui::engine(engine, AGENT_ICON_SIZE, theme))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.))
                        .flex()
                        .items_center()
                        .flex_wrap()
                        .gap(px(8.))
                        .child(div().font_weight(FontWeight::MEDIUM).child(agent_name.clone()))
                        .children(self.build_machine_agent_badges(agent, state, is_selected, view)),
                )
                .children(self.build_host_login_button(index, agent, view, cx))
                .when(can_change, |row| {
                    row.child(
                        Switch::new(("configure-machine-agent-switch", index))
                            .checked(is_selected)
                            .disabled(self.machine_agents.is_busy())
                            .focus_ring(view.shows_focus_ring)
                            .accessibility_label(agent_name)
                            .on_click(cx.listener(move |dialog, checked: &bool, _, cx| {
                                dialog.machine_agents.select_agent(&toggled, *checked);
                                cx.notify();
                            })),
                    )
                }),
        )
    }

    fn build_host_login_button(&self, index: usize, agent: &Value, view: &DialogContext, cx: &mut Context<Self>) -> Option<AnyElement> {
        if agent["installed"] != true {
            return None;
        }
        let engine = agent["engine"].as_str()?;
        let login = HostAgentLogin {
            machine_id: self.target.machine_id()?.to_owned(),
            machine_name: view.environment_name.clone(),
            engine: engine.to_owned(),
            agent_name: view.agents.product_label(engine).to_string(),
        };
        let is_blocked = self.is_busy() || self.has_active_login(cx);
        let start_login = cx.listener(move |dialog, _, window, cx| dialog.start_host_login(login.clone(), window, cx));
        if agent["isSignedIn"] == true {
            let label = pick(view.locale, "Trocar conta", "Switch account");
            return Some(ui::icon_action(("configure-host-login", index), "ArrowRightLeft", label, is_blocked, view.theme, start_login).into_any_element());
        }
        Some(
            ui::button_with_icon(("configure-host-login", index), "LogIn", pick(view.locale, "Entrar", "Sign in"))
                .disabled(is_blocked)
                .on_click(start_login)
                .into_any_element(),
        )
    }

    fn build_account_badge(agent: &Value, view: &DialogContext) -> Option<Div> {
        let (locale, theme) = (view.locale, view.theme);
        if agent["installed"] != true {
            return None;
        }
        match agent["isSignedIn"].as_bool()? {
            true => {
                let account = agent["account"].as_str().unwrap_or(pick(locale, "Com login", "Signed in")).to_owned();
                Some(ui::icon_badge("CheckCircle2", account, theme.success, theme))
            }
            false => Some(ui::badge(pick(locale, "Sem login", "Not signed in"), theme.warning, theme)),
        }
    }

    fn build_rtk_badges(&self, rtk: &Value, view: &DialogContext) -> Vec<Div> {
        let (locale, theme) = (view.locale, view.theme);
        let is_selected = self.machine_agents.is_selected(RTK_ITEM);
        if self.machine_agents.has_failed_rtk() {
            return vec![ui::icon_badge("TriangleAlert", pick(locale, "Falha na instalação", "Installation failed"), theme.warning, theme)];
        }
        if rtk["installed"] != true {
            return vec![if is_selected {
                ui::icon_badge("Plus", pick(locale, "Será instalado", "Will be installed"), theme.info, theme)
            } else {
                ui::badge(pick(locale, "Não instalado", "Not installed"), theme.muted, theme)
            }];
        }
        let installed = ui::icon_badge("Check", card_agents::describe_rtk(rtk, view.agents, locale), theme.muted, theme);
        if can_set_up_rtk(rtk) && is_selected {
            return vec![installed, ui::icon_badge("Plus", pick(locale, "Será ativado nos agentes", "Will be switched on in the agents"), theme.info, theme)];
        }
        vec![installed]
    }

    fn build_rtk_row(&self, index: usize, view: &DialogContext, cx: &mut Context<Self>) -> Option<Div> {
        let theme = view.theme;
        let rtk = &self.machine_agents.report["rtk"];
        if !rtk.is_object() {
            return None;
        }
        let description = pick(view.locale, "Resume a saída dos comandos para o agente gastar menos tokens.", "Condenses command output so the agent spends fewer tokens.");
        Some(
            div()
                .flex()
                .items_center()
                .gap(px(12.))
                .px(px(14.))
                .py(px(11.))
                .when(index > 0, |row| row.border_t_1().border_color(theme.line_subtle))
                .child(kit::icon("Zap", px(AGENT_ICON_SIZE), theme.muted))
                .child(
                    div()
                        .flex_1()
                        .min_w(px(0.))
                        .flex()
                        .flex_col()
                        .gap(px(4.))
                        .child(
                            div()
                                .flex()
                                .items_center()
                                .flex_wrap()
                                .gap(px(8.))
                                .child(div().font_weight(FontWeight::MEDIUM).child("RTK"))
                                .children(self.build_rtk_badges(rtk, view)),
                        )
                        .child(ui::note(description, theme)),
                )
                .when(can_set_up_rtk(rtk), |row| row.child(self.build_rtk_switch(view, cx))),
        )
    }

    fn build_rtk_switch(&self, view: &DialogContext, cx: &mut Context<Self>) -> Switch {
        Switch::new("configure-machine-rtk-switch")
            .checked(self.machine_agents.is_selected(RTK_ITEM))
            .disabled(self.machine_agents.is_busy())
            .focus_ring(view.shows_focus_ring)
            .accessibility_label("RTK")
            .on_click(cx.listener(|dialog, checked: &bool, _, cx| {
                dialog.machine_agents.select_agent(RTK_ITEM, *checked);
                cx.notify();
            }))
    }

    fn build_machine_agent_badges(&self, agent: &Value, state: AgentState, is_selected: bool, view: &DialogContext) -> Vec<Div> {
        let mut badges = self.build_version_badges(agent, state, is_selected, view);
        badges.extend(Self::build_account_badge(agent, view));
        badges
    }

    fn build_version_badges(&self, agent: &Value, state: AgentState, is_selected: bool, view: &DialogContext) -> Vec<Div> {
        let (locale, theme) = (view.locale, view.theme);
        let has_failed = self.machine_agents.failed_engine() == agent["engine"].as_str();
        let installed_label = match agent["version"].as_str() {
            Some(version) => pick(locale, "Instalado · {version}", "Installed · {version}").replace("{version}", version),
            None => pick(locale, "Instalado", "Installed").to_owned(),
        };
        let latest = agent["latest"].as_str().unwrap_or_default();
        match state {
            AgentState::Current => vec![ui::icon_badge("Check", installed_label, theme.muted, theme)],
            AgentState::Unverified => vec![
                ui::icon_badge("Check", installed_label, theme.muted, theme),
                ui::badge(pick(locale, "Atualização não verificada", "Update not checked"), theme.muted, theme),
            ],
            AgentState::Outdated if has_failed => vec![
                ui::icon_badge("Check", installed_label, theme.muted, theme),
                ui::icon_badge("TriangleAlert", pick(locale, "Falha na atualização", "Update failed"), theme.warning, theme),
            ],
            AgentState::Outdated if is_selected => vec![
                ui::icon_badge("Check", installed_label, theme.muted, theme),
                ui::icon_badge(
                    "Download",
                    pick(locale, "Será atualizado para {version}", "Will update to {version}").replace("{version}", latest),
                    theme.info,
                    theme,
                ),
            ],
            AgentState::Outdated => vec![
                ui::icon_badge("Check", installed_label, theme.muted, theme),
                ui::icon_badge(
                    "Info",
                    pick(locale, "Atualização {version} disponível", "Update {version} available").replace("{version}", latest),
                    theme.warning,
                    theme,
                ),
            ],
            AgentState::RequiresNpm => vec![ui::icon_badge(
                "TriangleAlert",
                pick(locale, "Requer npm na máquina", "Needs npm on the machine"),
                theme.warning,
                theme,
            )],
            AgentState::Missing if has_failed => {
                vec![ui::icon_badge("TriangleAlert", pick(locale, "Falha na instalação", "Installation failed"), theme.warning, theme)]
            }
            AgentState::Missing if is_selected => {
                vec![ui::icon_badge("Plus", pick(locale, "Será instalado", "Will be installed"), theme.info, theme)]
            }
            AgentState::Missing => vec![ui::badge(pick(locale, "Não instalado", "Not installed"), theme.muted, theme)],
        }
    }

    pub(super) fn build_machine_agents_footer(&self, view: &DialogContext, cx: &mut Context<Self>) -> Div {
        let (locale, theme) = (view.locale, view.theme);
        let agents = &self.machine_agents;
        let is_installing = agents.is_installing();
        let close_label = if is_installing {
            pick(locale, "Continuar em segundo plano", "Continue in background")
        } else {
            pick(locale, "Fechar", "Close")
        };
        let can_install = agents.status() == "ready" && (!agents.selected_states().is_empty() || agents.installs_rtk());
        div()
            .pt(px(12.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .flex()
            .items_center()
            .flex_wrap()
            .gap(px(8.))
            .child(div().flex_1())
            .child(
                ui::button("configure-close", close_label)
                    .when(!is_installing, |button| button.ghost())
                    .on_click(|_, window, cx| window.close_dialog(cx)),
            )
            .when(agents.status() == "ready" && !is_installing, |footer| {
                footer.child(
                    ui::button_with_icon("configure-agents-apply", "Download", agents.action_label(locale))
                        .primary()
                        .disabled(self.is_busy() || !can_install)
                        .on_click(cx.listener(|dialog, _, window, cx| dialog.install_machine_agents(window, cx))),
                )
            })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{AgentState, MachineAgents, choose_default_agents, describe_inventory, read_agent_state};

    fn inventory() -> serde_json::Value {
        json!({"status": "ready", "agents": [
            {"engine": "codex", "installed": false, "requiresNpm": true},
            {"engine": "claude", "installed": true, "version": "2.1.0", "latest": "2.5.0"},
            {"engine": "opencode", "installed": false},
        ]})
    }

    #[test]
    fn each_agent_reads_as_missing_outdated_current_or_blocked_by_npm() {
        let report = inventory();
        let states: Vec<AgentState> = report["agents"].as_array().unwrap().iter().map(read_agent_state).collect();
        assert_eq!(states, [AgentState::RequiresNpm, AgentState::Outdated, AgentState::Missing]);
        assert_eq!(read_agent_state(&json!({"engine": "claude", "installed": true, "version": "2.5.0"})), AgentState::Unverified);
        let current = json!({"engine": "claude", "installed": true, "version": "2.5.0", "hasCheckedLatest": true});
        assert_eq!(read_agent_state(&current), AgentState::Current);
        assert_eq!(describe_inventory(&json!({"agents": [current.clone()]}), "pt"), "Instalados: 1 · Em dia");
        assert_eq!(describe_inventory(&json!({"agents": [current, {"engine": "codex", "installed": true}]}), "pt"), "Instalados: 2");
    }

    #[test]
    fn the_first_selection_updates_what_is_outdated_and_installs_only_the_principal_agent() {
        let report = inventory();
        assert_eq!(choose_default_agents(&report, Some("opencode")), ["claude", "opencode"]);
        assert_eq!(choose_default_agents(&report, Some("codex")), ["claude"]);
        assert_eq!(choose_default_agents(&report, None), ["claude"]);
    }

    #[test]
    fn what_this_computer_uses_and_the_machine_lacks_comes_selected_rtk_included() {
        let mut report = inventory();
        report["agents"][2]["isConnectedHere"] = json!(true);
        report["rtk"] = json!({"installed": false, "isUsedHere": true});
        assert_eq!(choose_default_agents(&report, None), ["claude", "opencode", "rtk"]);
        let mut agents = MachineAgents::default();
        agents.apply_report(report, None);
        assert!(agents.installs_rtk());
        assert_eq!(agents.selected_engines(), ["claude", "opencode"]);
        agents.select_agent("claude", false);
        agents.select_agent("opencode", false);
        assert_eq!(agents.action_label("pt"), "Instalar");
        agents.report["rtk"] = json!({"installed": true, "version": "1.2.0", "isUsedHere": true});
        assert!(!agents.installs_rtk());
        agents.report["rtk"]["pendingEngines"] = json!(["claude"]);
        assert!(agents.installs_rtk());
    }

    #[test]
    fn an_rtk_failure_is_shown_until_rtk_is_ready_on_the_machine() {
        let mut agents = MachineAgents::default();
        agents.installation = json!({"target": "vps", "stage": "rtk", "failure": {"status": "rtkFailed"}});
        agents.report = json!({"status": "ready", "agents": [], "rtk": {"installed": false}});
        assert!(agents.has_failed_rtk());
        agents.report["rtk"] = json!({"installed": true, "version": "1.2.0"});
        assert!(!agents.has_failed_rtk());
    }

    #[test]
    fn the_action_names_what_the_selection_will_do() {
        let mut agents = MachineAgents::default();
        agents.apply_report(inventory(), Some("opencode"));
        assert_eq!(agents.action_label("pt"), "Instalar e atualizar");
        agents.select_agent("opencode", false);
        assert_eq!(agents.action_label("pt"), "Atualizar");
        agents.select_agent("claude", false);
        agents.select_agent("opencode", true);
        assert_eq!(agents.action_label("pt"), "Instalar");
        assert_eq!(describe_inventory(&agents.report, "pt"), "Instalados: 1 · Com atualização: 1");
    }

    #[test]
    fn a_failure_stops_being_shown_once_the_agent_is_installed_and_current() {
        let mut agents = MachineAgents::default();
        agents.installation = json!({"target": "vps", "stage": "agent", "failure": {"status": "installFailed", "failedEngine": "opencode"}});
        agents.apply_report(inventory(), None);
        assert_eq!(agents.failed_engine(), Some("opencode"));
        agents.apply_report(json!({"status": "ready", "agents": [{"engine": "opencode", "installed": true, "version": "1.0.0"}]}), None);
        assert_eq!(agents.failed_engine(), None);
        agents.installation = json!({"target": "vps", "stage": "test", "failure": {"status": "testFailed", "failedEngine": "claude"}});
        assert_eq!(agents.failed_engine(), None);
    }

    #[test]
    fn the_inventory_is_read_again_after_an_installation_ends_even_on_another_tab() {
        let mut agents = MachineAgents { has_inspected: true, ..Default::default() };
        assert!(!agents.record_installation(json!({"target": "vps", "stage": "agent", "engine": "claude"})));
        assert!(agents.is_busy());
        assert!(agents.record_installation(serde_json::Value::Null));
        assert!(!agents.is_busy());
    }
}
