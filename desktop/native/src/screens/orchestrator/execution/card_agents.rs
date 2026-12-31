use gpui_kit::component::Disableable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::agents::Agents;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

use super::cards::{CardRenderContext, EnvironmentCard, find_machine};
use super::{Execution, installation, ui};

const AGENT_MARK_SIZE: f32 = 14.;
const ACCOUNT_DOT_SIZE: Pixels = px(6.);
const PILL_SPACING: Pixels = px(6.);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum PrincipalAgent {
    Ready,
    Unverified,
    Missing,
    SignedOut,
    Unsupported,
}

#[derive(Clone)]
pub(super) struct HostAgentLogin {
    pub(super) machine_id: String,
    pub(super) machine_name: String,
    pub(super) engine: String,
    pub(super) agent_name: String,
}

impl PrincipalAgent {
    pub(super) fn guidance(self, locale: &str) -> Option<&'static str> {
        match self {
            Self::Ready | Self::Unverified => None,
            Self::Missing => Some(pick(
                locale,
                "O agente principal desta conversa não está instalado nesta máquina. Clique em Preparar agentes ou abra Configurar.",
                "This conversation’s principal agent is not installed on this machine. Click Prepare agents or open Configure.",
            )),
            Self::SignedOut => Some(pick(
                locale,
                "O agente principal desta conversa está sem login nesta máquina. Clique no agente para entrar.",
                "This conversation’s principal agent is not signed in on this machine. Click the agent to sign in.",
            )),
            Self::Unsupported => Some(pick(
                locale,
                "O agente principal desta conversa não roda em tarefa direta. Use Codex, Claude Code ou OpenCode.",
                "This conversation’s principal agent cannot run a direct task. Use Codex, Claude Code or OpenCode.",
            )),
        }
    }
}

fn list_host_agents(machine: &Value) -> impl Iterator<Item = &Value> {
    machine["agentInventory"]["agents"].as_array().into_iter().flatten()
}

pub(super) fn read_principal_agent(settings: &Value, machine: &Value) -> PrincipalAgent {
    let Some(engine) = settings["principalEngine"].as_str().filter(|_| machine["agentInventory"].is_object()) else {
        return PrincipalAgent::Unverified;
    };
    let Some(agent) = list_host_agents(machine).find(|agent| agent["engine"] == engine) else {
        return PrincipalAgent::Unsupported;
    };
    if agent["installed"] != true {
        PrincipalAgent::Missing
    } else if agent["isSignedIn"] == false {
        PrincipalAgent::SignedOut
    } else {
        PrincipalAgent::Ready
    }
}

pub(super) fn is_rtk_pending(rtk: &Value) -> bool {
    let has_pending_agents = rtk["pendingEngines"].as_array().is_some_and(|engines| !engines.is_empty());
    rtk["isUsedHere"] == true && (rtk["installed"] != true || has_pending_agents)
}

pub(super) fn needs_preparation(machine: &Value) -> bool {
    let lacks_agent = list_host_agents(machine)
        .any(|agent| agent["isConnectedHere"] == true && agent["installed"] != true && agent["requiresNpm"] != true);
    lacks_agent || is_rtk_pending(&machine["agentInventory"]["rtk"])
}

pub(super) fn describe_account(agent: &Value, locale: &str) -> String {
    match agent["isSignedIn"].as_bool() {
        Some(true) => match agent["account"].as_str() {
            Some(account) => pick(locale, "Com login · {account}", "Signed in · {account}").replace("{account}", account),
            None => pick(locale, "Com login", "Signed in").to_owned(),
        },
        Some(false) => pick(locale, "Sem login. Clique para entrar.", "Not signed in. Click to sign in.").to_owned(),
        None => pick(locale, "Conta não verificada. Clique para entrar.", "Account not checked. Click to sign in.").to_owned(),
    }
}

fn describe_host_agent(agent: &Value, locale: &str) -> String {
    if agent["installed"] != true {
        return if agent["requiresNpm"] == true {
            pick(locale, "Não instalado. Requer npm na máquina.", "Not installed. Needs npm on the machine.").to_owned()
        } else {
            pick(locale, "Não instalado nesta máquina.", "Not installed on this machine.").to_owned()
        };
    }
    let version = agent["version"].as_str().map(|version| pick(locale, "Versão {version}", "Version {version}").replace("{version}", version));
    let update = agent["latest"]
        .as_str()
        .map(|latest| pick(locale, "Atualização {version} disponível", "Update {version} available").replace("{version}", latest));
    [version, update, Some(describe_account(agent, locale))].into_iter().flatten().collect::<Vec<_>>().join(" · ")
}

pub(super) fn describe_rtk(rtk: &Value, agents: &Agents, locale: &str) -> String {
    if rtk["installed"] != true {
        return pick(locale, "RTK não instalado nesta máquina.", "RTK is not installed on this machine.").to_owned();
    }
    let version = rtk["version"].as_str().unwrap_or_default();
    let pending: Vec<String> = rtk["pendingEngines"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(|engine| agents.product_label(engine).to_string())
        .collect();
    if pending.is_empty() {
        return pick(locale, "RTK {version} · Ativo", "RTK {version} · Active").replace("{version}", version);
    }
    pick(locale, "RTK {version} · Falta ativar em {agents}", "RTK {version} · Not active yet in {agents}")
        .replace("{version}", version)
        .replace("{agents}", &pending.join(", "))
}

fn build_pill(id: SharedString, tooltip: String, theme: &Theme) -> Stateful<Div> {
    div()
        .id(id)
        .tooltip(ui::wrapped_tooltip(tooltip, theme))
        .flex()
        .items_center()
        .gap(px(6.))
        .px(px(8.))
        .py(px(4.))
        .rounded(theme.radius_pill)
        .bg(theme.surface)
        .border_1()
        .border_color(theme.line_subtle)
}

fn build_pill_label(text: impl Into<SharedString>, color: Hsla, theme: &Theme) -> Div {
    div()
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .font_weight(FontWeight::MEDIUM)
        .text_color(color)
        .child(text.into())
}

fn build_account_dot(theme: &Theme) -> Div {
    div().size(ACCOUNT_DOT_SIZE).flex_shrink_0().rounded_full().bg(theme.success)
}

struct AgentPill<'a> {
    card_index: usize,
    agent: &'a Value,
    card: &'a EnvironmentCard,
}

fn build_host_agent_pill(
    AgentPill { card_index, agent, card }: AgentPill<'_>,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> Option<Stateful<Div>> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let engine = agent["engine"].as_str()?;
    let is_installed = agent["installed"] == true;
    if !is_installed && agent["isConnectedHere"] != true {
        return None;
    }
    let agent_name = grid.agents.product_label(engine);
    let id = SharedString::from(format!("host-agent-{card_index}-{engine}"));
    let pill = build_pill(id, describe_host_agent(agent, locale), theme).child(ui::engine(engine, AGENT_MARK_SIZE, theme));
    if !is_installed {
        return Some(
            pill.child(build_pill_label(agent_name, theme.muted, theme))
                .child(kit::icon("CircleDashed", theme.icon.xs, theme.muted)),
        );
    }
    let pill = pill.child(build_pill_label(agent_name.clone(), theme.fg, theme));
    if agent["isSignedIn"] == true {
        return Some(pill.child(build_account_dot(theme)));
    }
    let login = HostAgentLogin {
        machine_id: card.target.machine_id()?.to_owned(),
        machine_name: card.name.clone(),
        engine: engine.to_owned(),
        agent_name: agent_name.to_string(),
    };
    Some(
        pill.when(agent["isSignedIn"] == false, |pill| {
            pill.child(build_pill_label(pick(locale, "Entrar", "Sign in"), theme.warning, theme))
        })
        .when(grid.can_change_target(), |pill| {
            pill.cursor_pointer()
                .hover(|style| style.bg(theme.line_subtle))
                .on_click(cx.listener(move |view, _, window, cx| view.start_host_agent_login(login.clone(), window, cx)))
        }),
    )
}

fn build_rtk_pill(card_index: usize, rtk: &Value, grid: &CardRenderContext) -> Option<Stateful<Div>> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let is_installed = rtk["installed"] == true;
    if !is_installed && rtk["isUsedHere"] != true {
        return None;
    }
    let is_active = is_installed && rtk["pendingEngines"].as_array().is_none_or(Vec::is_empty);
    let color = if is_installed { theme.fg } else { theme.muted };
    Some(
        build_pill(SharedString::from(format!("host-rtk-{card_index}")), describe_rtk(rtk, grid.agents, locale), theme)
            .child(kit::icon("Zap", theme.icon.xs, color))
            .child(build_pill_label("RTK", color, theme))
            .when(is_active, |pill| pill.child(build_account_dot(theme)))
            .when(!is_installed, |pill| pill.child(kit::icon("CircleDashed", theme.icon.xs, theme.muted))),
    )
}

pub(super) fn build_host_agents(
    card_index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> Option<Div> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let machine = find_machine(grid.page.settings, card.target.machine_id()?)?;
    let inventory = &machine["agentInventory"];
    if !inventory.is_object() {
        let unchecked = pick(locale, "Ainda não verificados. Teste a conexão.", "Not checked yet. Test the connection.");
        return Some(ui::note(unchecked, theme));
    }
    let mut pills: Vec<Stateful<Div>> = list_host_agents(machine)
        .filter_map(|agent| build_host_agent_pill(AgentPill { card_index, agent, card }, grid, cx))
        .collect();
    pills.extend(build_rtk_pill(card_index, &inventory["rtk"], grid));
    if pills.is_empty() {
        let empty = pick(locale, "Nenhum instalado. Abra Configurar.", "None installed. Open Configure.");
        return Some(ui::note(empty, theme).text_color(theme.warning));
    }
    Some(build_pill_row().children(pills))
}

pub(super) fn build_pill_row() -> Div {
    div().flex().flex_wrap().items_center().gap(PILL_SPACING)
}

pub(super) fn build_isolated_agent_pill(engine: &str, card: &EnvironmentCard, grid: &CardRenderContext) -> Stateful<Div> {
    let (theme, locale) = (grid.page.theme, grid.page.locale);
    let is_signed_in = card.accounts.iter().any(|account| account == engine);
    let account = if is_signed_in { pick(locale, "Com login", "Signed in") } else { pick(locale, "Sem login", "Not signed in") };
    build_pill(SharedString::from(format!("agent-pill-{}-{engine}", card.target.preference_value())), account.to_owned(), theme)
        .child(ui::engine(engine, AGENT_MARK_SIZE, theme))
        .child(build_pill_label(grid.agents.product_label(engine), theme.fg, theme))
        .when(is_signed_in, |pill| pill.child(build_account_dot(theme)))
}

pub(super) fn build_prepare_agents_action(
    card_index: usize,
    card: &EnvironmentCard,
    grid: &CardRenderContext,
    cx: &mut Context<Execution>,
) -> Option<AnyElement> {
    let locale = grid.page.locale;
    let machine_id = card.target.machine_id()?.to_owned();
    let machine = find_machine(grid.page.settings, &machine_id)?;
    let installation = installation::find_installation(grid.page.settings, &card.target);
    if !needs_preparation(machine) || installation::is_running(&installation) {
        return None;
    }
    Some(
        ui::button_with_icon(("env-prepare-agents", card_index), "Download", pick(locale, "Preparar agentes", "Prepare agents"))
            .tooltip(pick(
                locale,
                "Instala nesta máquina os agentes que você usa aqui e o RTK, na conta do usuário SSH, sem sudo.",
                "Installs on this machine the agents you use here and RTK, in the SSH user’s account, with no sudo.",
            ))
            .disabled(!grid.can_change_target())
            .on_click(cx.listener(move |view, _, window, cx| view.prepare_machine_agents(machine_id.clone(), window, cx)))
            .into_any_element(),
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{PrincipalAgent, describe_account, describe_host_agent, is_rtk_pending, needs_preparation, read_principal_agent};

    fn machine() -> serde_json::Value {
        json!({"id": "vps", "agentInventory": {"checkedAt": 1, "agents": [
            {"engine": "codex", "installed": true, "version": "0.50.0", "isSignedIn": false, "isConnectedHere": true},
            {"engine": "claude", "installed": true, "version": "2.1.0", "latest": "2.5.0", "isSignedIn": true, "account": "dev@example.test"},
            {"engine": "opencode", "installed": false},
        ]}})
    }

    #[test]
    fn the_principal_agent_is_ready_only_when_installed_and_not_signed_out() {
        let machine = machine();
        let principal = |engine: &str| read_principal_agent(&json!({"principalEngine": engine}), &machine);
        assert_eq!(principal("claude"), PrincipalAgent::Ready);
        assert_eq!(principal("codex"), PrincipalAgent::SignedOut);
        assert_eq!(principal("opencode"), PrincipalAgent::Missing);
        assert_eq!(principal("cursor"), PrincipalAgent::Unsupported);
        assert_eq!(read_principal_agent(&json!({"principalEngine": "codex"}), &json!({"id": "vps"})), PrincipalAgent::Unverified);
    }

    #[test]
    fn preparation_is_offered_for_what_this_computer_uses_and_the_machine_lacks() {
        let mut machine = machine();
        assert!(!needs_preparation(&machine));
        machine["agentInventory"]["agents"][2]["isConnectedHere"] = json!(true);
        assert!(needs_preparation(&machine));
        machine["agentInventory"]["agents"][2]["requiresNpm"] = json!(true);
        assert!(!needs_preparation(&machine));
        machine["agentInventory"]["rtk"] = json!({"installed": false});
        assert!(!needs_preparation(&machine));
        machine["agentInventory"]["rtk"]["isUsedHere"] = json!(true);
        assert!(needs_preparation(&machine));
        assert!(is_rtk_pending(&json!({"installed": true, "isUsedHere": true, "pendingEngines": ["codex"]})));
        assert!(!is_rtk_pending(&json!({"installed": true, "isUsedHere": true})));
    }

    #[test]
    fn each_agent_says_its_version_update_and_account() {
        let machine = machine();
        let agents = machine["agentInventory"]["agents"].as_array().unwrap();
        assert_eq!(describe_host_agent(&agents[0], "pt"), "Versão 0.50.0 · Sem login. Clique para entrar.");
        assert_eq!(describe_host_agent(&agents[1], "pt"), "Versão 2.1.0 · Atualização 2.5.0 disponível · Com login · dev@example.test");
        assert_eq!(describe_host_agent(&agents[2], "pt"), "Não instalado nesta máquina.");
        assert_eq!(describe_account(&json!({"installed": true}), "pt"), "Conta não verificada. Clique para entrar.");
    }
}
