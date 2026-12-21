use gpui_kit::component::Sizable as _;
use gpui_kit::component::progress::Progress;
use gpui_kit::component::spinner::Spinner;
use gpui_kit::*;
use serde_json::Value;

use crate::design::agents::Agents;
use crate::design::i18n::pick;
use crate::design::theme::Theme;

use super::cards::EnvironmentTarget;
use super::ui;

pub(super) fn find_installation(settings: &Value, target: &EnvironmentTarget) -> Value {
    settings["installations"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|installation| installation["target"] == target.machine_id().unwrap_or("local"))
        .cloned()
        .unwrap_or_default()
}

pub(super) fn is_running(installation: &Value) -> bool {
    installation.is_object() && installation["failure"].is_null()
}

pub(super) fn has_failed(installation: &Value) -> bool {
    installation["failure"].is_object()
}

pub(super) fn concerns_host_agents(installation: &Value) -> bool {
    matches!(installation["stage"].as_str(), Some("agent" | "rtk"))
}

fn describe_stage(installation: &Value, agents: &Agents, locale: &str) -> String {
    match installation["stage"].as_str() {
        Some("podman") => pick(locale, "Instalando o Podman…", "Installing Podman…").to_owned(),
        Some("test") => pick(locale, "Testando {agent}…", "Testing {agent}…")
            .replace("{agent}", &agents.product_label(installation["engine"].as_str().unwrap_or_default())),
        Some("agent") => pick(locale, "Instalando {agent} na máquina…", "Installing {agent} on the machine…")
            .replace("{agent}", &agents.product_label(installation["engine"].as_str().unwrap_or_default())),
        Some("rtk") => pick(locale, "Instalando o RTK na máquina…", "Installing RTK on the machine…").to_owned(),
        _ => pick(locale, "Baixando e criando a imagem…", "Downloading and building the image…").to_owned(),
    }
}

pub(super) fn build_progress(installation: &Value, agents: &Agents, locale: &str, theme: &Theme) -> Div {
    div()
        .w_full()
        .flex()
        .flex_col()
        .gap(px(8.))
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .child(Spinner::new().small().color(theme.accent))
                .child(
                    div()
                        .text_size(theme.text_sm.size)
                        .line_height(theme.text_sm.line)
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.fg)
                        .child(describe_stage(installation, agents, locale)),
                ),
        )
        .child(Progress::new("installation-progress").loading(true))
        .child(ui::note(
            pick(
                locale,
                "Você pode continuar trabalhando. O CodeBun avisa quando terminar.",
                "You can keep working. CodeBun tells you when it is done.",
            ),
            theme,
        ))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::{describe_stage, find_installation, has_failed, is_running};
    use crate::design::agents::Agents;
    use crate::screens::orchestrator::execution::cards::EnvironmentTarget;

    #[test]
    fn each_environment_reads_its_own_installation() {
        let settings = json!({"installations": [
            {"target": "local", "stage": "image", "engines": ["claude"]},
            {"target": "worker", "stage": "test", "engine": "codex", "failure": {"status": "testFailed"}},
        ]});
        let local = find_installation(&settings, &EnvironmentTarget::DefaultLocal);
        let worker = find_installation(&settings, &EnvironmentTarget::Machine("worker".into()));
        assert!(is_running(&local) && !has_failed(&local));
        assert!(!is_running(&worker) && has_failed(&worker));
        assert_eq!(find_installation(&settings, &EnvironmentTarget::Machine("other".into())), Value::Null);
        assert!(!is_running(&Value::Null));
    }

    #[test]
    fn the_stage_names_the_agent_under_test() {
        let agents = Agents::read(&json!([{"id": "claude", "name": "Claude Code"}]));
        assert_eq!(describe_stage(&json!({"stage": "test", "engine": "claude"}), &agents, "pt"), "Testando Claude Code…");
        assert_eq!(describe_stage(&json!({"stage": "image"}), &agents, "pt"), "Baixando e criando a imagem…");
        assert_eq!(describe_stage(&json!({"stage": "agent", "engine": "claude"}), &agents, "pt"), "Instalando Claude Code na máquina…");
        assert_eq!(describe_stage(&json!({"stage": "rtk"}), &agents, "pt"), "Instalando o RTK na máquina…");
    }
}
