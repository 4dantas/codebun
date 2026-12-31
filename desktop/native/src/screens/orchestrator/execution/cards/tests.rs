use super::{
    Agents, CardRenderContext, EnvironmentKind, EnvironmentTarget, ExecutionPage, GLOBAL, Isolation, MachineState, PROJECT,
    SPACE, TaskBlocker, Theme, display_machine_name, enable_machine_request, read_environment_cards,
};
use serde_json::json;

#[test]
fn a_local_login_allows_adding_and_configuring_another_machine_without_switching() {
    let settings = json!({
        "effective": {"mode": "isolated", "target": "local"},
        "local": {"configured": true},
        "machines": [{"id": "worker", "kind": "ssh"}]
    });
    let cards = read_environment_cards(&settings, "pt", PROJECT);
    let grid = CardRenderContext {
        page: &ExecutionPage {
            settings: &settings,
            project: "demo",
            scope: PROJECT,
            locale: "pt",
            theme: &Theme::default(),
            is_saving: false,
        },
        agents: &Agents::default(),
        machines: &MachineState::default(),
        login_target: Some(&EnvironmentTarget::DefaultLocal),
    };
    assert!(grid.can_add_environment());
    assert!(!grid.can_configure(&EnvironmentTarget::DefaultLocal));
    assert!(!cards[0].is_active);
    assert!(grid.can_configure(&cards[0].target));
    assert!(!grid.can_change_target());
    let idle = CardRenderContext { login_target: None, ..grid };
    assert!(idle.can_change_target());
    assert!(idle.can_configure(&cards[0].target));
}

#[test]
fn display_machine_name_replaces_internal_live_browser_id() {
    assert_eq!(display_machine_name(&json!({"id":"live-browser","name":"live-browser"}), "pt"), "Navegador pareado");
    assert_eq!(display_machine_name(&json!({"id":"live-browser"}), "en"), "Paired browser");
    assert_eq!(display_machine_name(&json!({"id":"live-browser","name":"Escritório"}), "en"), "Escritório");
}

#[test]
fn only_remote_machines_can_be_enabled() {
    let settings = json!({
        "global": {"target": "worker"},
        "project": {"remoteTargets":["worker","live-browser"]},
        "space": {},
        "conversation": {},
        "effective": {"mode": "isolated", "target": "virtual-1"},
        "local": {"configured": true, "installed": ["claude"], "accounts": ["claude"], "runtime": "krun"},
        "machines": [
            {"id": "virtual-1", "name": "Frontend", "kind": "virtual", "configured": true, "installed": ["codex", "claude"], "accounts": ["codex"], "runtime": "crun"},
            {"id": "worker", "name": "Build VPS", "kind": "ssh", "address": "dev@vps", "configured": false, "installed": [], "accounts": []},
            {"id": "live-browser", "name": "live-browser", "address": "192.168.0.10:9443"},
        ],
    });
    let cards = read_environment_cards(&settings, "pt", PROJECT);
    assert_eq!(cards.len(), 2);
    assert_eq!(cards[0].kind, EnvironmentKind::Ssh);
    assert_eq!(cards[0].subtitle, "dev@vps");
    assert!(cards[0].is_active && cards[0].is_in_use);
    assert_eq!(cards[1].name, "Navegador pareado");
    assert_eq!(cards[1].kind, EnvironmentKind::Paired);
    assert!(cards[1].is_active && !cards[1].can_archive);
}

#[test]
fn an_archived_environment_cannot_be_configured_as_a_local_machine() {
    let settings = json!({"machines":[]});
    assert_eq!(super::read_environment_kind(&settings, &EnvironmentTarget::Machine("archived".into())), None);
    assert_eq!(super::read_environment_kind(&settings, &EnvironmentTarget::DefaultLocal), Some(EnvironmentKind::LocalVirtual));
}

#[test]
fn a_plain_ssh_machine_raises_no_isolation_warning_until_remote_agents_require_it() {
    let mut settings = json!({
        "effective": {"mode":"auto","remoteTargets":["vps"],"internet":true,"credentials":true},
        "readyTargets": [],
        "machines": [{"id":"vps","kind":"ssh","name":"VPS","configured":false,"installed":[]}]
    });
    let card = &read_environment_cards(&settings, "en", PROJECT)[0];
    assert_eq!((card.blocker, card.isolation), (None, Some(Isolation::NotConfigured)));
    let theme = Theme::default();
    let page =
        ExecutionPage { settings: &settings, project: "demo", scope: PROJECT, locale: "en", theme: &theme, is_saving: false };
    assert!(page.waiting_machine_names().is_empty());
    settings["effective"]["mode"] = json!("isolated");
    let card = &read_environment_cards(&settings, "en", PROJECT)[0];
    assert_eq!((card.blocker, card.isolation), (Some(TaskBlocker::IsolationMissing), Some(Isolation::RequiredMissing)));
    settings["effective"]["mode"] = json!("auto");
    settings["machines"][0]["installed"] = json!(["codex"]);
    let card = &read_environment_cards(&settings, "en", PROJECT)[0];
    assert_eq!((card.blocker, card.isolation), (Some(TaskBlocker::AgentAccount), Some(Isolation::NeedsAccount)));
}

#[test]
fn machine_lists_respect_inheritance_and_explicit_empty_overrides() {
    let mut settings = json!({
        "global":{"remoteTargets":["one"]}, "space":{"remoteTargets":["two"]},
        "project":{"remoteTargets":[]}, "machines":[{"id":"one"},{"id":"two"}]
    });
    assert!(read_environment_cards(&settings, "pt", SPACE)[1].is_active);
    assert!(read_environment_cards(&settings, "pt", GLOBAL)[0].is_active);
    assert!(!read_environment_cards(&settings, "pt", PROJECT).iter().any(|card| card.is_active));
    settings["project"] = json!({});
    assert!(read_environment_cards(&settings, "pt", PROJECT)[1].is_active);
    settings["ignoresSpaceRules"] = json!(true);
    assert!(read_environment_cards(&settings, "pt", PROJECT)[0].is_active);
}

#[test]
fn an_added_machine_receives_tasks_in_the_scope_that_supplies_the_list() {
    let mut settings = json!({
        "global":{"remoteTargets":["one"]}, "project":{},
        "machines":[{"id":"one"},{"id":"added"}]
    });
    let inherited = enable_machine_request(&settings, PROJECT, "added").unwrap();
    assert_eq!(inherited["scope"], GLOBAL);
    assert_eq!(inherited["settings"]["remoteTargets"], json!(["one", "added"]));
    settings["project"] = json!({"remoteTargets":[]});
    let overridden = enable_machine_request(&settings, PROJECT, "added").unwrap();
    assert_eq!(overridden["scope"], PROJECT);
    assert_eq!(overridden["settings"]["remoteTargets"], json!(["added"]));
    assert_eq!(enable_machine_request(&settings, GLOBAL, "one"), None);
    assert_eq!(enable_machine_request(&settings, GLOBAL, ""), None);
    settings["global"] = json!({"remoteTargets":["one", "unreadable"]});
    let kept = enable_machine_request(&settings, GLOBAL, "added").unwrap();
    assert_eq!(kept["settings"]["remoteTargets"], json!(["one", "unreadable", "added"]));
    let independent = json!({
        "projectId": "machine", "space": {"remoteTargets":["one"]}, "project": {},
        "machines":[{"id":"one"},{"id":"added"}]
    });
    let unsaved_space = enable_machine_request(&independent, PROJECT, "added").unwrap();
    assert_eq!(unsaved_space["scope"], PROJECT);
    assert_eq!(unsaved_space["settings"]["remoteTargets"], json!(["one", "added"]));
}
