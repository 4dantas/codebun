use super::*;

pub(super) fn read_agent_state(agent: &Value) -> AgentState {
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

pub(super) fn list_agents(report: &Value) -> impl Iterator<Item = &Value> {
    report["agents"].as_array().into_iter().flatten()
}

pub(super) fn choose_default_agents(report: &Value, principal_engine: Option<&str>) -> Vec<String> {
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

pub(super) fn can_set_up_rtk(rtk: &Value) -> bool {
    rtk.is_object() && (rtk["installed"] != true || rtk["pendingEngines"].as_array().is_some_and(|engines| !engines.is_empty()))
}

pub(super) fn describe_inventory(report: &Value, locale: &str) -> String {
    let installed_count = list_agents(report).filter(|agent| agent["installed"] == true).count();
    let outdated_count = list_agents(report).filter(|agent| read_agent_state(agent) == AgentState::Outdated).count();
    if installed_count == 0 {
        return pick(locale, "Nenhum agente instalado nesta máquina.", "No agent is installed on this machine.").to_owned();
    }
    let has_unverified = list_agents(report).any(|agent| read_agent_state(agent) == AgentState::Unverified);
    if outdated_count == 0 && has_unverified {
        return pick(locale, "Instalados: {installed}", "Installed: {installed}")
            .replace("{installed}", &installed_count.to_string());
    }
    if outdated_count == 0 {
        return pick(locale, "Instalados: {installed} · Em dia", "Installed: {installed} · Up to date")
            .replace("{installed}", &installed_count.to_string());
    }
    pick(locale, "Instalados: {installed} · Com atualização: {outdated}", "Installed: {installed} · Update available: {outdated}")
        .replace("{installed}", &installed_count.to_string())
        .replace("{outdated}", &outdated_count.to_string())
}

pub(super) fn describe_failure(status: &str, locale: &str) -> &'static str {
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
