use gpui_kit::*;
use serde_json::Value;

use crate::design::format;
use crate::design::i18n::pick;
use crate::design::theme::Theme;

use super::card_agents::{PrincipalAgent, read_principal_agent};
use super::fields::MIB_PER_GIB;
use super::ui;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Isolation {
    NotConfigured,
    RequiredMissing,
    NeedsAccount,
    NeedsSetup,
    Configured,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Access {
    Verified,
    Failed,
    Untested,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum DirectTask {
    Available,
    Unreachable,
    NeedsPermissions,
    NeedsEnabling,
    NeedsAgent,
    NeedsSignIn,
    Unsupported,
}

pub(super) fn requires_remote_isolation(settings: &Value) -> bool {
    settings["effective"]["mode"] == "isolated" || settings["effective"]["isolateDelegates"] == true
}

pub(super) fn has_isolation_setup(machine: &Value) -> bool {
    machine["configured"] == true || machine["installed"].as_array().is_some_and(|engines| !engines.is_empty())
}

pub(super) fn is_isolation_optional(settings: &Value, machine: &Value) -> bool {
    machine["kind"] == "ssh" && !has_isolation_setup(machine) && !requires_remote_isolation(settings)
}

pub(super) fn lacks_remote_permission(settings: &Value) -> bool {
    settings["effective"]["internet"] != true || settings["effective"]["credentials"] != true
}

pub(super) fn is_offline(machine: &Value) -> bool {
    machine["health"]["status"] == "offline"
}

fn was_probed(health: &Value) -> bool {
    health["status"] == "online" || health["cpus"].is_u64() || health["freeMiB"].is_u64()
}

pub(super) fn can_prepare_runtime(report: &Value) -> bool {
    matches!(report["status"].as_str(), Some("bunMissing" | "runtimeDownloadFailed" | "runtimeInstallFailed"))
}

pub(super) fn is_current(machine: &Value, report: &Value) -> bool {
    if is_offline(machine) && (can_prepare_runtime(report) || report["status"] == "runtimeUnsupported") {
        return true;
    }
    report["checkedAt"].as_u64().is_none_or(|checked| machine["health"]["checkedAt"].as_u64().is_none_or(|latest| latest <= checked))
}

pub(super) fn read_access(machine: &Value, report: Option<&Value>) -> Access {
    match report.and_then(|reply| reply["status"].as_str()) {
        Some("connected") => Access::Verified,
        Some(_) => Access::Failed,
        None if is_offline(machine) => Access::Failed,
        None if was_probed(&machine["health"]) => Access::Verified,
        None => Access::Untested,
    }
}

pub(super) fn read_direct_task(settings: &Value, machine: &Value, access: Access) -> DirectTask {
    let is_enabled = settings["effective"]["remoteTargets"]
        .as_array()
        .is_some_and(|targets| targets.contains(&machine["id"]));
    if access == Access::Failed {
        DirectTask::Unreachable
    } else if lacks_remote_permission(settings) {
        DirectTask::NeedsPermissions
    } else if !is_enabled {
        DirectTask::NeedsEnabling
    } else {
        match read_principal_agent(settings, machine) {
            PrincipalAgent::Missing => DirectTask::NeedsAgent,
            PrincipalAgent::SignedOut => DirectTask::NeedsSignIn,
            PrincipalAgent::Unsupported => DirectTask::Unsupported,
            PrincipalAgent::Ready | PrincipalAgent::Unverified => DirectTask::Available,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct Metric {
    pub(super) caption: &'static str,
    pub(super) reading: String,
}

fn describe_memory(mebibytes: u64, locale: &str) -> String {
    if mebibytes < MIB_PER_GIB {
        return format!("{mebibytes} MiB");
    }
    format!("{} GiB", format::decimal_tenth(mebibytes as f64 / MIB_PER_GIB as f64, locale))
}

pub(super) fn read_metrics(machine: &Value, report: Option<&Value>, locale: &str) -> Vec<Metric> {
    let health = &machine["health"];
    let Some(source) = report
        .filter(|reply| ["latencyMs", "cpus", "freeMiB"].iter().any(|key| reply[*key].is_u64()))
        .or_else(|| was_probed(health).then_some(health))
    else {
        return Vec::new();
    };
    [
        (pick(locale, "Latência", "Latency"), source["latencyMs"].as_u64().map(|latency| format!("{latency} ms"))),
        (pick(locale, "CPU", "CPU"), source["cpus"].as_u64().map(|cores| cores.to_string())),
        (pick(locale, "RAM livre", "Free RAM"), source["freeMiB"].as_u64().map(|memory| describe_memory(memory, locale))),
    ]
    .into_iter()
    .filter_map(|(caption, reading)| reading.map(|reading| Metric { caption, reading }))
    .collect()
}

impl Access {
    pub(super) fn describe(self, locale: &str) -> &'static str {
        match self {
            Self::Verified => pick(locale, "Conexão verificada", "Connection verified"),
            Self::Failed => pick(locale, "Sem conexão", "Offline"),
            Self::Untested => pick(locale, "Ainda não testado", "Not tested yet"),
        }
    }
}

impl DirectTask {
    pub(super) fn describe(self, locale: &str) -> &'static str {
        match self {
            Self::Available => pick(locale, "Disponível", "Available"),
            Self::Unreachable => pick(locale, "Sem conexão", "Offline"),
            Self::NeedsPermissions => pick(locale, "Permita Internet e Credenciais", "Allow Internet and Credentials"),
            Self::NeedsEnabling => pick(locale, "Ative “Recebe tarefas”", "Turn on “Receives tasks”"),
            Self::NeedsAgent => pick(locale, "Instale o agente principal", "Install the principal agent"),
            Self::NeedsSignIn => pick(locale, "Entre na conta do agente principal", "Sign in to the principal agent"),
            Self::Unsupported => pick(locale, "O agente principal não roda aqui", "The principal agent cannot run here"),
        }
    }
}

impl Isolation {
    pub(super) fn is_set_up(self) -> bool {
        matches!(self, Self::NeedsAccount | Self::NeedsSetup | Self::Configured)
    }

    pub(super) fn describe(self, locale: &str) -> &'static str {
        match self {
            Self::NotConfigured => pick(locale, "Não configurados (opcional)", "Not set up (optional)"),
            Self::RequiredMissing => pick(locale, "Exigidos e não configurados", "Required and not set up"),
            Self::NeedsSetup => pick(locale, "Verifique o ambiente isolado", "Check the isolated environment"),
            Self::NeedsAccount => pick(locale, "Sem conta do agente principal", "No principal agent account"),
            Self::Configured => pick(locale, "Configurados", "Isolation set up"),
        }
    }

    pub(super) fn color(self, theme: &Theme) -> Hsla {
        match self {
            Self::NotConfigured => theme.muted,
            Self::RequiredMissing | Self::NeedsAccount | Self::NeedsSetup => theme.warning,
            Self::Configured => theme.success,
        }
    }
}

pub(super) fn build_fact(label: &'static str, fact: impl Into<SharedString>, color: Hsla, theme: &Theme) -> Div {
    div()
        .flex()
        .flex_wrap()
        .items_center()
        .gap_x(px(6.))
        .child(ui::note(label, theme))
        .child(ui::note(fact.into(), theme).text_color(color))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{Access, DirectTask, is_isolation_optional, read_access, read_direct_task, read_metrics};

    #[test]
    fn isolation_is_optional_only_for_a_plain_ssh_machine_outside_remote_only_work() {
        let machine = json!({"id":"vps","kind":"ssh","configured":false,"installed":[]});
        let hybrid = json!({"effective":{"mode":"auto"}});
        assert!(is_isolation_optional(&hybrid, &machine));
        for required in [json!({"effective":{"mode":"isolated"}}), json!({"effective":{"isolateDelegates":true}})] {
            assert!(!is_isolation_optional(&required, &machine));
        }
        assert!(!is_isolation_optional(&hybrid, &json!({"kind":"ssh","installed":["codex"]})));
        assert!(!is_isolation_optional(&hybrid, &json!({"kind":"tls"})));
    }

    #[test]
    fn direct_task_needs_a_reachable_enabled_machine_with_permissions() {
        let machine = json!({"id":"vps"});
        let mut settings = json!({"effective":{"remoteTargets":["vps"],"internet":true,"credentials":true}});
        assert_eq!(read_direct_task(&settings, &machine, Access::Untested), DirectTask::Available);
        assert_eq!(read_direct_task(&settings, &machine, Access::Failed), DirectTask::Unreachable);
        settings["effective"]["remoteTargets"] = json!([]);
        assert_eq!(read_direct_task(&settings, &machine, Access::Verified), DirectTask::NeedsEnabling);
        settings["effective"]["internet"] = json!(false);
        assert_eq!(read_direct_task(&settings, &machine, Access::Verified), DirectTask::NeedsPermissions);
        let mut settings = json!({"principalEngine":"codex","effective":{"remoteTargets":["vps"],"internet":true,"credentials":true}});
        let mut machine = json!({"id":"vps","agentInventory":{"agents":[{"engine":"codex","installed":false}]}});
        assert_eq!(read_direct_task(&settings, &machine, Access::Verified), DirectTask::NeedsAgent);
        machine["agentInventory"]["agents"][0] = json!({"engine":"codex","installed":true,"isSignedIn":false});
        assert_eq!(read_direct_task(&settings, &machine, Access::Verified), DirectTask::NeedsSignIn);
        machine["agentInventory"]["agents"][0]["isSignedIn"] = json!(true);
        assert_eq!(read_direct_task(&settings, &machine, Access::Verified), DirectTask::Available);
        settings["principalEngine"] = json!("cursor");
        assert_eq!(read_direct_task(&settings, &machine, Access::Verified), DirectTask::Unsupported);
    }

    #[test]
    fn a_failed_probe_keeps_runtime_guidance_until_a_successful_probe_supersedes_it() {
        let offline = json!({"health":{"status":"offline","checkedAt":20}});
        let recovered = json!({"health":{"status":"setup","cpus":2,"checkedAt":30}});
        for status in ["bunMissing", "runtimeDownloadFailed", "runtimeInstallFailed", "runtimeUnsupported"] {
            let report = json!({"status":status, "checkedAt":10});
            assert_eq!(super::can_prepare_runtime(&report), status != "runtimeUnsupported");
            assert!(super::is_current(&offline, &report));
            assert!(!super::is_current(&recovered, &report));
        }
        assert!(!super::is_current(&offline, &json!({"status":"connected","checkedAt":10})));
        assert!(!super::can_prepare_runtime(&json!({"status":"denied"})));
    }

    #[test]
    fn metrics_are_shown_only_when_the_machine_was_really_probed() {
        let unprobed = json!({"health":{"status":"setup","latencyMs":0}});
        let list_readings = |machine, report, locale| -> Vec<String> {
            read_metrics(machine, report, locale).into_iter().map(|metric| format!("{} {}", metric.caption, metric.reading)).collect()
        };
        assert!(read_metrics(&unprobed, None, "en").is_empty());
        assert_eq!(read_access(&unprobed, None), Access::Untested);
        let probed = json!({"health":{"status":"online","latencyMs":35,"cpus":8,"freeMiB":17601}});
        assert_eq!(list_readings(&probed, None, "en"), ["Latency 35 ms", "CPU 8", "Free RAM 17.2 GiB"]);
        assert_eq!(list_readings(&probed, None, "pt")[2], "RAM livre 17,2 GiB");
        let report = json!({"status":"connected","latencyMs":12,"freeMiB":512});
        assert_eq!(list_readings(&unprobed, Some(&report), "en"), ["Latency 12 ms", "Free RAM 512 MiB"]);
        assert_eq!(read_access(&probed, Some(&json!({"status":"denied"}))), Access::Failed);
    }
}
