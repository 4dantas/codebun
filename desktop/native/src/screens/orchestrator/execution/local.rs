pub(super) mod automatic;
pub(super) mod manual;

use crate::screens::settings::ui::SettingsRequest;
use super::cards::EnvironmentTarget;
use super::configure_dialog::ConfigureEnvironmentDialog;
use super::installation;
use super::*;

#[derive(Default)]
pub(super) struct ExecutorSetup {
    pub(super) context: Value,
    pub(super) selection: Option<Vec<String>>,
    pub(super) manual_engine: String,
    pub(super) manual_report: Value,
    pub(super) allow_shared_kernel: bool,
    pub(super) progress: Option<&'static str>,
    pub(super) report: Value,
    pub(super) failure: Value,
    pub(super) choices: Value,
    pub(super) is_open: bool,
    pub(super) is_pending: bool,
    pub(super) is_building: bool,
    pub(super) build_failed: bool,
    pub(super) revision: usize,
    pub(super) installation: Value,
}

pub(super) fn setup_context_for_target(snapshot: &Value, target: &EnvironmentTarget) -> Value {
    let settings = &snapshot["execution"];
    if settings.is_null() {
        return Value::Null;
    }
    let effective = &settings["effective"];
    let uses_isolation = matches!(effective["mode"].as_str(), Some("auto" | "isolated"));
    let mut context = json!({
        "projectId": settings["projectId"],
        "conversationId": settings["conversationId"],
        "internet": effective["internet"],
        "lan": effective["lan"],
        "credentials": effective["credentials"],
        "cpu": effective["cpu"],
        "memoryMiB": effective["memoryMiB"],
        "diskGiB": effective["diskGiB"],
    });
    if let Some(id) = target.machine_id() {
        context["target"] = json!(id);
    }
    if !(uses_isolation && target.is_active_in(effective)) {
        context["localSetupFor"] = effective["target"].clone();
    }
    context
}

impl ConfigureEnvironmentDialog {
    pub(super) fn sync_executor(&mut self, context: Value, window: &mut Window, cx: &mut Context<Self>) {
        if context == self.executor.context {
            return;
        }
        let same_destination = ["projectId", "conversationId", "target"]
            .iter()
            .all(|key| context[*key] == self.executor.context[*key]);
        let selection = same_destination.then(|| self.executor.selection.take()).flatten();
        self.executor = ExecutorSetup {
            context,
            selection,
            is_open: self.executor.is_open,
            manual_engine: if same_destination { std::mem::take(&mut self.executor.manual_engine) } else { String::new() },
            choices: if same_destination { std::mem::take(&mut self.executor.choices) } else { Value::Null },
            revision: self.executor.revision + 1,
            ..Default::default()
        };
        if !self.executor.context.is_null() {
            self.inspect_executor(window, cx);
        }
    }

    pub(super) fn sync_installation(&mut self, installation: Value, window: &mut Window, cx: &mut Context<Self>) {
        let has_finished = installation::is_running(&self.executor.installation) && !installation::is_running(&installation);
        self.executor.installation = installation;
        let is_inspecting = self.executor.progress == Some("pending");
        if has_finished && (is_inspecting || !self.executor.is_pending) {
            self.executor.revision += 1;
            self.executor.is_pending = false;
            self.inspect_executor(window, cx);
        }
    }

    pub(super) fn inspect_executor(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.executor.open_manual_engine().is_some() {
            self.inspect_manual(window, cx);
            return;
        }
        let mut input = json!({ "localSetup": self.executor.context["localSetupFor"].is_string() });
        if let Some(target) = self.executor.context.get("target") {
            input["target"] = target.clone();
        }
        self.request_executor("inspectLocalExecutor", input, window, cx);
    }

    pub(super) fn request_executor(
        &mut self,
        command: &'static str,
        input: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.executor.is_pending {
            return;
        }
        self.executor.is_pending = true;
        let revision = self.executor.revision;
        let requested_manual_engine = self.executor.open_manual_engine();
        self.executor.failure = Value::Null;
        self.executor.progress = Some(match command {
            "installEnvironment" => "preparing",
            "loginEnvironment" => "signingIn",
            "installLocalPodman" => "installing",
            _ => "pending",
        });
        ui::request(SettingsRequest { model: &self.model, command, input }, window, cx, move |dialog, answer, window, cx| {
            if dialog.executor.revision != revision {
                return;
            }
            dialog.executor.is_pending = false;
            dialog.executor.progress = None;
            match answer {
                Err(error) => {
                    ui::toast_error(error, window, cx);
                    dialog.executor.failure = json!({ "status": "error" });
                }
                Ok(response) => {
                    let is_ready = response["status"] == "ready";
                    if matches!(command, "installEnvironment" | "saveLocalExecutor") && is_ready {
                        dialog.executor.manual_engine.clear();
                        dialog.executor.selection = None;
                        dialog.inspect_executor(window, cx);
                    } else if command == "installEnvironment" {
                        dialog.executor.failure = response;
                    } else {
                        dialog.executor.apply_response(response, requested_manual_engine.as_deref());
                        if dialog.executor.open_manual_engine() != requested_manual_engine {
                            dialog.inspect_executor(window, cx);
                        }
                    }
                }
            }
        });
        cx.notify();
    }
}

pub(super) fn status_message(status: &str, locale: &str) -> &'static str {
    match status {
        "missing" => pick(locale, "Escolha os agentes para instalar.", "Choose the agents to install."),
        "invalid" => pick(locale, "Confira o formato e as permissões de executor.json. O arquivo foi preservado.",
            "Check the format and permissions of executor.json. The file was preserved."),
        "podman" => pick(locale, "Verifique se o Podman está instalado e funcionando sem root.", "Check that rootless Podman is installed and running."),
        "runtime" => pick(locale, "Confira o Podman sem root e o runtime escolhido (krun ou crun).", "Check rootless Podman and the selected runtime (krun or crun)."),
        "image" => pick(locale, "Confira a imagem deste agente em executor.json e no Podman.", "Check this agent’s image in executor.json and Podman."),
        "network" => pick(locale, "Confira a rede em executor.json e no Podman. Revise as permissões de Internet e rede local.",
            "Check the network in executor.json and Podman. Review internet and LAN permissions."),
        "secret" => pick(locale, "Confira o nome do segredo em executor.json e no Podman.", "Check the secret name in executor.json and Podman."),
        "permissions" => pick(locale, "Este agente precisa de Internet e credenciais. Confira as permissões do projeto.",
            "This agent requires internet and credentials. Check project permissions."),
        "ready" => pick(locale, "Ambiente instalado.", "Environment installed."),
        "building" => pick(locale, "Preparando a imagem do Codex…", "Preparing the Codex image…"),
        "pending" => pick(locale, "Verificando o executor…", "Checking the executor…"),
        _ => automatic::guidance(status, locale),
    }
}

impl ExecutorSetup {
    pub(super) fn set_aside(&mut self, installation: Value) {
        let has_finished = installation::is_running(&self.installation) && !installation::is_running(&installation);
        if has_finished {
            *self = Self { revision: self.revision + 1, is_open: self.is_open, ..Default::default() };
        }
        self.installation = installation;
    }

    pub(super) fn set_advanced(&mut self, is_open: bool) {
        self.is_open = is_open;
        self.manual_engine.clear();
        self.manual_report = Value::Null;
    }

    pub(super) fn open_manual_engine(&self) -> Option<String> {
        (self.is_open && !self.manual_engine.is_empty()).then(|| self.manual_engine.clone())
    }

    fn apply_response(&mut self, response: Value, requested_manual_engine: Option<&str>) {
        match requested_manual_engine {
            None => self.apply_report(response),
            Some(engine) if self.open_manual_engine().as_deref() == Some(engine) => {
                self.manual_report = response;
                self.reconcile_choices();
            }
            Some(_) => {}
        }
    }

    pub(super) fn contains(&self, field: &str, engine: &str) -> bool {
        self.report[field].as_array().is_some_and(|engines| engines.iter().any(|name| name == engine))
    }

    pub(super) fn apply_report(&mut self, report: Value) {
        self.allow_shared_kernel = false;
        if let Some(agents) = report["agents"].as_array() {
            let unchanged = self.report["installed"].is_null() || self.report["installed"] == report["installed"];
            let requested = Some(&self.installation["engines"]).filter(|engines| engines.as_array().is_some_and(|list| !list.is_empty()));
            let selected = self.selection.take().filter(|_| unchanged).unwrap_or_else(|| {
                requested
                    .unwrap_or(&report["installed"])
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                    .map(String::from)
                    .collect()
            });
            self.selection = Some(selected.into_iter().filter(|engine| agents.iter().any(|name| name == engine)).collect());
        }
        self.report = report;
    }

    pub(super) fn is_installing(&self) -> bool {
        installation::is_running(&self.installation) || matches!(self.progress, Some("preparing" | "installing"))
    }

    pub(super) fn last_failure(&self) -> &Value {
        if self.failure.is_null() { &self.installation["failure"] } else { &self.failure }
    }

    pub(super) fn status(&self) -> &str {
        if self.is_building {
            return "building";
        }
        self.progress
            .or_else(|| self.last_failure()["status"].as_str())
            .or_else(|| self.report["status"].as_str())
            .unwrap_or_default()
    }

    pub(super) fn message(&self, locale: &str) -> &'static str {
        let status = self.status();
        match status {
            "connection" => super::machines::connection_guidance(&self.report, locale),
            "install" if self.context["target"].is_string() => {
                pick(locale, "Instale o Podman na máquina selecionada e clique em Verificar.", "Install Podman on the selected machine and click Check.")
            }
            "missing" if self.report["requiresUpdate"] == true => {
                pick(locale, "Atualize o ambiente dos agentes selecionados para a versão atual.", "Update the environment of the selected agents to the current version.")
            }
            "missing" if self.report["agents"].as_array().is_some_and(Vec::is_empty) => {
                pick(locale, "Nenhum agente disponível para instalação automática.", "No agents are available for automatic installation.")
            }
            "image" => automatic::guidance("imageMissing", locale),
            _ => status_message(status, locale),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::cards::EnvironmentTarget;
    use super::{ExecutorSetup, setup_context_for_target};
    use serde_json::json;

    #[test]
    fn an_installation_that_ends_while_set_aside_makes_the_executor_be_read_again() {
        let mut executor = ExecutorSetup {
            context: json!({"target": "vps"}),
            report: json!({"status": "missing"}),
            installation: json!({"target": "vps", "stage": "image"}),
            revision: 3,
            ..Default::default()
        };
        executor.set_aside(json!({"target": "vps", "stage": "test", "engine": "claude"}));
        assert_eq!((executor.report["status"].as_str(), executor.revision), (Some("missing"), 3));
        executor.set_aside(serde_json::Value::Null);
        assert!(executor.context.is_null() && executor.report.is_null() && !executor.is_installing());
        assert_eq!(executor.revision, 4);
    }

    #[test]
    fn a_late_answer_only_updates_the_panel_that_asked_for_it() {
        let mut executor = ExecutorSetup { report: json!({"status":"ready"}), ..Default::default() };
        executor.is_open = true;
        executor.manual_engine = "codex".into();
        executor.apply_response(json!({"status":"missing"}), Some("codex"));
        assert_eq!(executor.manual_report["status"], "missing");
        executor.set_advanced(false);
        executor.apply_response(json!({"status":"secret"}), Some("codex"));
        assert_eq!((&executor.report["status"], executor.manual_report.is_null()), (&json!("ready"), true));
        executor.apply_response(json!({"status":"image"}), None);
        assert_eq!(executor.report["status"], "image");
    }

    #[test]
    fn setup_context_supports_default_virtual_and_ssh_targets() {
        let mut snapshot = json!({"principal":{"engine":"codex"},"execution":{"effective":{"mode":"standard","target":"auto","internet":true}}});
        let standard_local = setup_context_for_target(&snapshot, &EnvironmentTarget::DefaultLocal);
        assert_eq!(standard_local["localSetupFor"], "auto");
        assert!(standard_local.get("target").is_none());

        snapshot["execution"]["effective"] = json!({"mode":"isolated","target":"auto","internet":true});
        let active_local = setup_context_for_target(&snapshot, &EnvironmentTarget::DefaultLocal);
        assert!(active_local.get("localSetupFor").is_none());
        assert!(active_local.get("target").is_none());

        let inactive_virtual = setup_context_for_target(&snapshot, &EnvironmentTarget::Machine("virtual-1".into()));
        assert_eq!(inactive_virtual["target"], "virtual-1");
        assert_eq!(inactive_virtual["localSetupFor"], "auto");

        snapshot["execution"]["effective"] = json!({"mode":"auto","target":"virtual-1"});
        let active_virtual = setup_context_for_target(&snapshot, &EnvironmentTarget::Machine("virtual-1".into()));
        assert_eq!(active_virtual["target"], "virtual-1");
        assert!(active_virtual.get("localSetupFor").is_none());

        snapshot["execution"]["effective"] = json!({"mode":"isolated","target":"worker"});
        let active_ssh = setup_context_for_target(&snapshot, &EnvironmentTarget::Machine("worker".into()));
        assert_eq!(active_ssh["target"], "worker");
        assert!(active_ssh.get("localSetupFor").is_none());
    }

    #[test]
    fn setup_distinguishes_local_selection_from_remote_target_membership() {
        let mut snapshot = json!({"execution":{"effective":{"mode":"isolated","target":"local","remoteTargets":["worker"]}}});
        let worker = EnvironmentTarget::Machine("worker".into());
        assert!(setup_context_for_target(&snapshot, &EnvironmentTarget::DefaultLocal).get("localSetupFor").is_none());
        assert!(setup_context_for_target(&snapshot, &worker).get("localSetupFor").is_none());

        snapshot["execution"]["effective"] = json!({"mode":"isolated","target":"worker","remoteTargets":["local"]});
        assert_eq!(setup_context_for_target(&snapshot, &EnvironmentTarget::DefaultLocal)["localSetupFor"], "worker");
    }

    #[test]
    fn setup_requires_explicit_available_resources_and_preserves_valid_choices() {
        let mut setup = ExecutorSetup {
            context: json!({"internet":true,"credentials":false}),
            manual_report: json!({"status":"missing","images":["localhost/codebun-codex:1","offline"],"runtimes":["crun"],"networks":["egress"]}),
            ..Default::default()
        };
        setup.reconcile_choices();
        assert!(!setup.can_save());
        setup.choices = json!({"runtime":"crun","image":"localhost/codebun-codex:1","network":"egress"});
        assert!(!setup.can_save());
        setup.choices["image"] = json!("offline");
        assert!(setup.can_save());
        setup.manual_report["networks"] = json!([]);
        setup.reconcile_choices();
        assert_eq!(setup.choices, json!({"runtime":"crun","image":"offline"}));
        assert!(!setup.can_save());
        setup.manual_report = json!({"status":"missing","networks":["egress"],"revision":"current"});
        setup.reconcile_choices();
        assert_eq!(setup.choices, json!({}));
        setup.choices["network"] = json!("egress");
        assert!(setup.can_save());
    }
}
