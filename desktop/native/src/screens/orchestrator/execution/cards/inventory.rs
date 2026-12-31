use super::*;

pub(super) fn read_task_blocker(settings: &Value, machine: &Value) -> Option<TaskBlocker> {
    let (id, effective) = (&machine["id"], &settings["effective"]);
    let is_enabled = effective["remoteTargets"].as_array().is_some_and(|targets| targets.contains(id));
    let is_ready = settings["readyTargets"].as_array().is_none_or(|ready| ready.contains(id));
    if !is_enabled || is_ready {
        return None;
    }
    if machine["kind"] == "ssh" && ssh_access::lacks_remote_permission(settings) {
        return Some(TaskBlocker::Permissions);
    }
    if machine["kind"] == "ssh" {
        if ssh_access::is_isolation_optional(settings, machine) || ssh_access::is_offline(machine) {
            return None;
        }
        if !ssh_access::has_isolation_setup(machine) || has_principal_account(settings, machine) {
            return Some(TaskBlocker::IsolationMissing);
        }
    }
    Some(TaskBlocker::AgentAccount)
}

pub(super) fn has_principal_account(settings: &Value, machine: &Value) -> bool {
    machine["accounts"].as_array().is_some_and(|accounts| {
        settings["principalEngine"]
            .as_str()
            .map_or(!accounts.is_empty(), |engine| accounts.iter().any(|account| account == engine))
    })
}

pub(super) fn read_isolation(settings: &Value, machine: &Value, blocker: Option<TaskBlocker>) -> Isolation {
    if ssh_access::has_isolation_setup(machine) {
        if !has_principal_account(settings, machine) {
            return Isolation::NeedsAccount;
        }
        if blocker == Some(TaskBlocker::IsolationMissing) || machine["health"]["status"] == "setup" {
            return Isolation::NeedsSetup;
        }
        return Isolation::Configured;
    }
    if ssh_access::requires_remote_isolation(settings) { Isolation::RequiredMissing } else { Isolation::NotConfigured }
}

pub(in super::super) fn display_machine_name(machine: &Value, locale: &str) -> String {
    let id = machine["id"].as_str().unwrap_or_default();
    let raw_name = machine["name"].as_str().unwrap_or_default();
    if id == "live-browser" && (raw_name.is_empty() || raw_name == "live-browser") {
        return pick(locale, "Navegador pareado", "Paired browser").to_owned();
    }
    if !raw_name.is_empty() {
        return raw_name.to_owned();
    }
    id.to_owned()
}

pub(super) fn describe_runtime(summary: &Value, locale: &str) -> Option<&'static str> {
    match summary["runtime"].as_str() {
        Some("krun") => Some(pick(locale, "MicroVM (krun)", "MicroVM (krun)")),
        Some("crun") => Some(pick(locale, "Contêiner (crun)", "Container (crun)")),
        _ => None,
    }
}

pub(in super::super) fn read_string_list(value: &Value) -> Vec<String> {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect()
}

pub(super) fn read_machine_kind(machine: &Value) -> EnvironmentKind {
    match machine["kind"].as_str() {
        Some("virtual") => EnvironmentKind::NamedVirtual,
        Some("ssh") => EnvironmentKind::Ssh,
        _ => EnvironmentKind::Paired,
    }
}

pub(super) fn read_machine_subtitle(machine: &Value, kind: EnvironmentKind, name: &str, locale: &str) -> String {
    match kind {
        EnvironmentKind::LocalVirtual => describe_runtime(machine, locale)
            .unwrap_or_else(|| pick(locale, "Ambiente local padrão", "Default local environment"))
            .to_owned(),
        EnvironmentKind::NamedVirtual => describe_runtime(machine, locale)
            .unwrap_or_else(|| pick(locale, "Ambiente isolado neste computador", "Isolated environment on this computer"))
            .to_owned(),
        EnvironmentKind::Ssh => machine["address"].as_str().filter(|address| *address != name).unwrap_or("SSH").to_owned(),
        EnvironmentKind::Paired => machine["address"]
            .as_str()
            .filter(|address| *address != name)
            .map_or_else(|| pick(locale, "Conexão pareada", "Paired connection").to_owned(), str::to_owned),
    }
}

pub(in super::super) fn is_machine_in_use(settings: &Value, machine_id: &str) -> bool {
    [GLOBAL, PROJECT, "space", "conversation", "effective"]
        .iter()
        .any(|level| settings[*level]["target"] == machine_id ||
            read_string_list(&settings[*level]["remoteTargets"]).iter().any(|target| target == machine_id))
}

pub(in super::super) fn find_list_scope(settings: &Value, scope: &str, list_field: &str) -> &'static str {
    if scope == PROJECT && settings[PROJECT][list_field].is_array() {
        PROJECT
    } else if scope != GLOBAL
        && (scope == SPACE || settings["ignoresSpaceRules"] != true)
        && settings[SPACE][list_field].is_array()
    {
        SPACE
    } else {
        GLOBAL
    }
}

pub(super) fn find_targets_scope(settings: &Value, scope: &str) -> &'static str {
    find_list_scope(settings, scope, "remoteTargets")
}

pub(in super::super) fn enable_machine_request(settings: &Value, scope: &'static str, machine_id: &str) -> Option<Value> {
    let supplier = find_targets_scope(settings, scope);
    let mut targets = read_string_list(&settings[supplier]["remoteTargets"]);
    if machine_id.is_empty() || targets.iter().any(|target| target == machine_id) {
        return None;
    }
    targets.push(machine_id.to_owned());
    let saved_scope = if super::super::scopes::available_scope(settings, supplier) == supplier { supplier } else { scope };
    Some(Change::Field("remoteTargets", Some(json!(targets))).request(saved_scope, settings))
}

pub(in super::super) fn selected_targets(settings: &Value, scope: &str) -> Vec<String> {
    let selection = &settings[find_targets_scope(settings, scope)]["remoteTargets"];
    let known = settings["machines"].as_array();
    read_string_list(selection).into_iter().filter(|target| {
        known.is_some_and(|machines| machines.iter().any(|machine|
            machine["kind"] != "virtual" && machine["id"] == target.as_str()))
    }).collect()
}

pub(super) fn read_environment_cards(settings: &Value, locale: &str, scope: &str) -> Vec<EnvironmentCard> {
    let selected = selected_targets(settings, scope);
    let mut cards = Vec::new();
    let machines = settings["machines"].as_array().map_or(&[][..], Vec::as_slice);
    for machine in machines {
        let id = machine["id"].as_str().unwrap_or_default();
        if id.is_empty() || machine["kind"] == "virtual" {
            continue;
        }
        let kind = read_machine_kind(machine);
        let name = display_machine_name(machine, locale);
        let is_in_use = is_machine_in_use(settings, id);
        let blocker = read_task_blocker(settings, machine);
        cards.push(EnvironmentCard {
            target: EnvironmentTarget::Machine(id.to_owned()),
            subtitle: read_machine_subtitle(machine, kind, &name, locale),
            name,
            kind,
            configured: machine["configured"] == true,
            installed: read_string_list(&machine["installed"]),
            accounts: read_string_list(&machine["accounts"]),
            is_active: selected.iter().any(|target| target == id),
            is_in_use,
            can_archive: !is_in_use && machine["kind"].is_string(),
            blocker,
            isolation: (kind == EnvironmentKind::Ssh).then(|| read_isolation(settings, machine, blocker)),
        });
    }
    cards
}

pub(in super::super) fn read_environment_kind(settings: &Value, target: &EnvironmentTarget) -> Option<EnvironmentKind> {
    match target {
        EnvironmentTarget::DefaultLocal => Some(EnvironmentKind::LocalVirtual),
        EnvironmentTarget::Machine(id) => settings["machines"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|machine| machine["id"] == id.as_str())
            .map(read_machine_kind),
    }
}

pub(in super::super) fn read_environment_label(settings: &Value, target: &EnvironmentTarget, locale: &str) -> String {
    match target {
        EnvironmentTarget::DefaultLocal => pick(locale, "Este computador", "This computer").to_owned(),
        EnvironmentTarget::Machine(id) => settings["machines"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|machine| machine["id"] == id.as_str())
            .map(|machine| display_machine_name(machine, locale))
            .unwrap_or_else(|| id.clone()),
    }
}
