use super::*;

const MIB_PER_GIB: u64 = 1024;

pub(in crate::screens::orchestrator::execution) fn guidance(status: &str, locale: &str) -> &'static str {
    match status {
        "imageMissing" => pick(locale, "A imagem local está ausente. Instale novamente para reconstruí-la.", "The local image is missing. Install again to rebuild it."),
        "install" => pick(locale, "Instale o Podman para criar o ambiente isolado.", "Install Podman to create the isolated environment."),
        "installFailed" => pick(locale, "A instalação do Podman não foi concluída. Instale ou verifique o Podman e clique em Verificar. Se acabou de instalar, reabra o CodeBun para atualizar o PATH.", "Podman installation did not finish. Install or check Podman and click Check. If you just installed it, reopen CodeBun so PATH is updated."),
        "machine" => pick(locale, "O CodeBun precisa criar ou iniciar uma máquina virtual do Podman.", "CodeBun needs to create or start a Podman virtual machine."),
        "conflict" => pick(locale, "Há um conflito com outra máquina ou conexão do Podman. Confira as máquinas antes de continuar.", "Another Podman machine or connection conflicts with setup. Check your machines before continuing."),
        "unavailable" => pick(locale, "Confira se o Podman funciona sem root e se a virtualização está disponível.", "Check that rootless Podman works and virtualization is available."),
        "sharedKernel" => pick(locale, "O contêiner usará o mesmo kernel do Linux que este computador. Confirme para usar crun.", "The container will share this computer’s Linux kernel. Confirm to use crun."),
        "buildFailed" => pick(locale, "Não foi possível criar a imagem. Confira a conexão e o espaço em disco.", "Could not build the image. Check your connection and disk space."),
        "testFailed" => pick(locale, "O teste do ambiente falhou. Confira o runtime e os limites de recursos.", "The environment test failed. Check the runtime and resource limits."),
        "signingIn" => pick(locale, "Conclua o login no terminal do ambiente isolado.", "Complete sign-in in the isolated terminal."),
        "loginFailed" => pick(locale, "O login não foi concluído. Tente entrar novamente.", "Sign-in did not finish. Try again."),
        "changed" => pick(locale, "A configuração mudou ou expirou. Verifique de novo.", "Setup changed or expired. Check again."),
        _ => pick(locale, "Não foi possível concluir a configuração. Atualize a lista e tente de novo.", "Could not complete setup. Refresh the list and try again."),
    }
}

pub(in crate::screens::orchestrator::execution) fn can_grant_permission(
    settings: &Value,
    scope: &str,
    field: &str,
) -> bool {
    let ignores_space = settings["ignoresSpaceRules"] == true;
    if scope == SPACE && ignores_space {
        return false;
    }
    [GLOBAL, SPACE, PROJECT, "conversation"].into_iter().all(|level| {
        level == scope || (level == SPACE && ignores_space) || settings[level][field] != false
    })
}

impl ExecutorSetup {
    pub(in crate::screens::orchestrator::execution) fn resource_summary(&self, locale: &str) -> Option<String> {
        let limits = &self.report["resources"];
        let platform = match self.report["platform"].as_str()? {
            "linux" => "Linux",
            "win32" => "Windows",
            "darwin" => "macOS",
            _ => return None,
        };
        let architecture = self.report["architecture"].as_str()?;
        let cpu = limits["cpu"].as_u64()?;
        let memory = limits["memoryMiB"].as_u64()?;
        let disk = limits["diskGiB"].as_u64()?;
        let memory = match memory.is_multiple_of(MIB_PER_GIB) {
            true => format!("{} GiB", memory / MIB_PER_GIB),
            false => format!("{memory} MiB"),
        };
        let runtime = match self.report["runtime"].as_str() {
            Some("krun") => Some(pick(locale, "MicroVM (krun)", "MicroVM (krun)")),
            Some("crun") => Some(pick(locale, "Contêiner (crun)", "Container (crun)")),
            _ => None,
        };
        let disk_label = pick(locale, "disco", "disk");
        Some([
            runtime.map(str::to_owned),
            Some(format!("{platform} {architecture}")),
            Some(format!("{cpu} CPU")),
            Some(format!("{memory} RAM")),
            Some(format!("{disk} GiB {disk_label}")),
        ].into_iter().flatten().collect::<Vec<_>>().join("  ·  "))
    }

    pub(in crate::screens::orchestrator::execution) fn selected(&self, engine: &str) -> bool {
        self.selection.as_ref().is_some_and(|engines| engines.iter().any(|name| name == engine))
    }

    pub(in crate::screens::orchestrator::execution) fn selected_count(&self) -> usize {
        self.selection.as_ref().map_or(0, Vec::len)
    }

    pub(in crate::screens::orchestrator::execution) fn select_agent(&mut self, engine: &str, checked: bool) {
        if self.is_pending || self.is_installing() || !self.contains("agents", engine) || self.selected(engine) == checked {
            return;
        }
        let selection = self.selection.get_or_insert_default();
        if checked {
            selection.push(engine.to_owned());
        } else {
            selection.retain(|name| name != engine);
        }
        if self.failure["status"] != "sharedKernel" {
            self.failure = Value::Null;
        }
    }

    pub(in crate::screens::orchestrator::execution) fn selection_changed(&self) -> bool {
        self.report["agents"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .any(|engine| self.selected(engine) != self.contains("installed", engine))
    }

    pub(in crate::screens::orchestrator::execution) fn requires_consent(&self) -> bool {
        self.report["requiresSharedKernel"] == true || self.last_failure()["status"] == "sharedKernel"
    }

    pub(in crate::screens::orchestrator::execution) fn install_request(&self, restore: bool) -> Option<Value> {
        let engines = self.selection.as_ref()?;
        let is_installation_unavailable =
            engines.is_empty() || self.is_pending || self.is_installing() || self.context["internet"] != true;
        if is_installation_unavailable
            || self.requires_consent() && !self.allow_shared_kernel
            || restore && (self.selection_changed() || self.report["canRestore"] != true)
        {
            return None;
        }
        let mut request = json!({
            "context": self.context,
            "engines": engines,
            "restoreImage": restore,
            "allowSharedKernel": self.requires_consent() && self.allow_shared_kernel,
        });
        if let Some(revision) = self.report.get("revision") {
            request["revision"] = revision.clone();
        }
        Some(request)
    }
}

#[cfg(test)]
mod tests {
    use super::{ExecutorSetup, GLOBAL, PROJECT, SPACE, can_grant_permission};
    use serde_json::json;

    #[test]
    fn installation_has_one_context_and_only_explicitly_selected_agents() {
        let mut setup = ExecutorSetup { context: json!({"internet":true,"credentials":false}), ..Default::default() };
        let available = json!({"agents":["codex","claude","opencode"],"installed":[],"requiresSharedKernel":true});
        setup.apply_report(available.clone());
        assert!(setup.install_request(false).is_none());
        setup.select_agent("claude", true);
        setup.select_agent("opencode", true);
        setup.select_agent("claude", true);
        setup.select_agent("unknown", true);
        setup.apply_report(available);
        assert!(setup.install_request(false).is_none());
        setup.allow_shared_kernel = true;
        let request = setup.install_request(false).unwrap();
        assert!(request["context"].get("engine").is_none());
        assert_eq!(request["engines"], json!(["claude","opencode"]));
        assert_eq!(request["allowSharedKernel"], true);
        setup.select_agent("claude", false);
        setup.select_agent("opencode", false);
        assert!(setup.install_request(false).is_none());
    }

    #[test]
    fn restoring_an_environment_keeps_its_membership_and_revision() {
        let mut setup = ExecutorSetup { context: json!({"internet":true}), ..Default::default() };
        setup.apply_report(json!({"agents":["codex","claude"],"installed":["claude"],"revision":"saved","canRestore":true,"requiresSharedKernel":true}));
        assert!(setup.install_request(true).is_none());
        setup.allow_shared_kernel = true;
        assert_eq!(setup.install_request(true).unwrap()["revision"], "saved");
        setup.select_agent("codex", true);
        assert!(setup.install_request(true).is_none());
        assert_eq!(setup.install_request(false).unwrap()["engines"], json!(["claude","codex"]));
        setup.is_pending = true;
        assert!(setup.install_request(false).is_none());
    }

    #[test]
    fn a_reopened_setup_shows_the_installation_in_progress_and_its_failure() {
        let report = json!({"agents":["codex","claude"],"installed":[]});
        let mut setup = ExecutorSetup {
            context: json!({"internet":true}),
            installation: json!({"target":"local","stage":"image","engines":["claude"]}),
            ..Default::default()
        };
        setup.apply_report(report);
        assert!(setup.is_installing() && setup.selected("claude"));
        assert!(setup.install_request(false).is_none());
        setup.select_agent("codex", true);
        assert!(!setup.selected("codex"));
        setup.installation["failure"] = json!({"status":"testFailed","failedEngine":"claude"});
        assert_eq!(setup.status(), "testFailed");
        assert_eq!(setup.install_request(false).unwrap()["engines"], json!(["claude"]));
    }

    #[test]
    fn permission_grants_respect_the_selected_scope_and_other_layers() {
        let denied = json!({"space":{"credentials":false}});
        assert!(can_grant_permission(&denied, SPACE, "credentials"));
        assert!(!can_grant_permission(&denied, GLOBAL, "credentials"));
        let ignored = json!({"ignoresSpaceRules":true,"space":{"credentials":false}});
        assert!(can_grant_permission(&ignored, PROJECT, "credentials"));
        assert!(!can_grant_permission(&ignored, SPACE, "credentials"));
        assert!(can_grant_permission(&json!({"global":{"credentials":false}}), GLOBAL, "credentials"));
        assert!(can_grant_permission(&json!({"project":{"credentials":false}}), PROJECT, "credentials"));
        for scope in ["global", "space", "conversation"] {
            assert!(!can_grant_permission(&json!({(scope):{"credentials":false}}), PROJECT, "credentials"));
        }
    }
}
