use super::{Change, ExecutionPage, GLOBAL, PROJECT, SPACE, Theme, machine_check_request, scopes};
use super::fields::{Field, browser_settings, exceeds_limit};
use serde_json::json;

#[test]
fn remote_resources_default_to_unlimited_without_an_inherited_ceiling() {
    let settings = json!({"global":{"cpu":2},"project":{}});
    let theme = Theme::default();
    let page = ExecutionPage { settings: &settings, theme: &theme, locale: "pt", scope: PROJECT, project: "demo", is_saving: false };
    assert_eq!(page.inherited_label(Field::Cpu), "2 (Global)");
    assert_eq!(page.inherited_label(Field::Memory), "Sem limite");
    assert_eq!(page.inherited_label(Field::Disk), "Sem limite");
    let global = ExecutionPage { scope: GLOBAL, ..page };
    assert_eq!(global.inherited_label(Field::Cpu), "Sem limite");
    let reset = Change::Field("cpu", None).request(GLOBAL, &settings);
    assert_eq!(reset["field"], "cpu");
    assert_eq!(reset["settings"], json!({}));
}

#[test]
fn only_inherited_settings_obey_explicit_global_limits() {
    let settings = json!({"global":{"mode":"isolated","cpu":2},"project":{"mode":"standard","cpu":8}});
    let theme = Theme::default();
    let mut page = ExecutionPage { settings: &settings, theme: &theme, locale: "pt", scope: PROJECT, project: "demo", is_saving: false };
    assert_eq!(page.selected_mode(), "isolated");
    assert!(exceeds_limit(&json!(8), page.inherited("cpu").unwrap()));
    assert!(exceeds_limit(&json!(true), &json!(false)));
    assert!(!exceeds_limit(&json!(1), &json!(2)));
    assert!(page.inherited("memoryMiB").is_none());
    page.scope = GLOBAL;
    assert!(page.inherited("cpu").is_none());
}

#[test]
fn next_message_uses_the_effective_destination_even_when_editing_global_settings() {
    let settings = json!({"global":{"mode":"standard"},"project":{"mode":"auto"},"effective":{"remoteTargets":["worker"]},"machines":[{"id":"worker","name":"Builder"}]});
    let theme = Theme::default();
    let mut page = ExecutionPage { settings: &settings, theme: &theme, locale: "en", scope: GLOBAL, project: "demo", is_saving: false };
    assert_eq!(page.ready_machine_names(), ["Builder"]);
    assert_eq!(page.selected_mode(), "auto");
    let mut on_request = settings.clone();
    on_request["effective"]["onDemandTargets"] = json!(["worker"]);
    let mut dedicated = on_request.clone();
    dedicated["effective"]["mode"] = json!("isolated");
    page.settings = &on_request;
    assert!(page.ready_machine_names().is_empty());
    page.settings = &dedicated;
    assert_eq!(page.ready_machine_names(), ["Builder"]);
    page.settings = &settings;
    page.scope = PROJECT;
    assert_eq!(page.selected_mode(), "auto");
    assert_eq!(Field::Memory.describe(&json!(512), &page), "512 MiB");
    assert_eq!(Field::Memory.describe(&json!(4096), &page), "4 GiB");
}

#[test]
fn clearing_a_field_does_not_reset_the_project() {
    let settings = json!({"projectId":"project","project":{"internet":false,"cpu":8}});
    let request = Change::Field("cpu", None).request(PROJECT, &settings);
    assert_eq!(request["field"], "cpu");
    assert_eq!(request["settings"], json!({}));
    assert_eq!(request["projectId"], "project");
    assert!(Change::Reset.request(PROJECT, &settings).get("field").is_none());
}

#[test]
fn hybrid_distinguishes_mixed_and_fully_isolated_bots_without_moving_the_lead() {
    let theme = Theme::default();
    let settings = json!({"global":{"mode":"auto","isolateDelegates":true},"project":{"isolateDelegates":false}});
    let page = ExecutionPage { settings: &settings, theme: &theme, locale: "pt", scope: PROJECT, project: "demo", is_saving: false };
    assert_eq!(page.selected_mode(), "auto");
    assert!(page.all_bots_isolated());
    assert_eq!(Field::IsolateDelegates.describe(&json!(true), &page), "Somente remotos");
    let mixed = json!({"project":{"mode":"auto"}});
    let per_task = ExecutionPage { settings: &mixed, ..page };
    assert!(!per_task.all_bots_isolated());
    assert_eq!(Field::IsolateDelegates.describe(&json!(false), &per_task), "Distribuir");
}

#[test]
fn standard_browser_choices_preserve_the_isolated_destination() {
    let settings = json!({
        "global":{"target":"sandbox"},
        "space":{"target":"sandbox"},
        "project":{"target":"sandbox"},
        "effective":{"mode":"standard","target":"sandbox"},
        "machines":[{"kind":"virtual","id":"sandbox"},{"kind":"ssh","id":"vps"},{"id":"live-browser"}]
    });
    let browser = browser_settings(&settings);
    for scope in [GLOBAL, SPACE, PROJECT, "effective"] {
        assert_eq!(browser[scope]["target"], "local");
        assert_eq!(settings[scope]["target"], "sandbox");
    }
    assert_eq!(browser["machines"], json!([{"kind":"ssh","id":"vps"},{"id":"live-browser"}]));
    let local_only = browser_settings(&json!({"machines":[{"kind":"virtual","id":"sandbox"}]}));
    let theme = Theme::default();
    let page = ExecutionPage { settings: &local_only, theme: &theme, locale: "pt", scope: PROJECT, project: "demo", is_saving: false };
    assert!(!page.can_choose_browser_machine());
}

#[test]
fn standard_mode_offers_a_browser_machine_only_when_there_is_one_to_choose() {
    let theme = Theme::default();
    let settings = json!({"global":{"mode":"standard"},"machines":[]});
    let page = ExecutionPage { settings: &settings, theme: &theme, locale: "pt", scope: PROJECT, project: "demo", is_saving: false };
    assert_eq!(page.selected_mode(), "auto");
    assert!(!page.can_choose_browser_machine());
    let connected = json!({"machines":[{"id":"worker"}]});
    assert!(ExecutionPage { settings: &connected, ..page }.can_choose_browser_machine());
    let missing_machine = json!({"global":{"target":"worker"},"machines":[]});
    assert!(ExecutionPage { settings: &missing_machine, ..page }.can_choose_browser_machine());
    for mode in ["auto", "isolated"] {
        let isolating = json!({"project":{"mode":mode}});
        assert_eq!(ExecutionPage { settings: &isolating, ..page }.selected_mode(), mode);
    }
}

#[test]
fn space_selection_tracks_the_open_project_and_preserves_the_scope_in_requests() {
    let snapshot = json!({
        "execution": {"projectId":"demo", "spaceId":"work", "space":{"live":false}},
        "projectSpaces": {"selectedId":"all", "spaces":[{"id":"work","name":"Equipe"}]}
    });
    let settings = &snapshot["execution"];
    assert_eq!(scopes::initial_scope(settings), SPACE);
    assert_eq!(crate::shell::scope_choices::space_name(&snapshot, "work", "pt"), "Equipe");
    assert_eq!(scopes::available_scope(&json!({"projectId":"machine","spaceId":"default"}), SPACE), GLOBAL);
    assert_eq!(scopes::available_scope(&json!({"projectId":"demo"}), SPACE), GLOBAL);
    let request = Change::Field("live", None).request(SPACE, settings);
    assert_eq!(request["spaceId"], "work");
    assert_eq!(request["scope"], SPACE);
    assert_eq!(request["field"], "live");
    assert_eq!(request["settings"], json!({}));
}

#[test]
fn project_inherits_space_settings_without_relaxing_global_limits() {
    let theme = Theme::default();
    let settings = json!({
        "global":{"mode":"auto","cpu":2,"internet":false,"isolateDelegates":true},
        "space":{"mode":"isolated","cpu":8,"memoryMiB":2048,"internet":true,"live":false,"isolateDelegates":false},
        "project":{"mode":"standard"}
    });
    let page = ExecutionPage { settings: &settings, theme: &theme, locale: "pt", scope: PROJECT, project: "demo", is_saving: false };
    assert_eq!(page.selected_mode(), "isolated");
    assert_eq!(page.inherited("cpu"), Some(&json!(2)));
    assert_eq!(page.inherited("memoryMiB"), Some(&json!(2048)));
    assert_eq!(page.inherited("internet"), Some(&json!(false)));
    assert_eq!(page.inherited("live"), Some(&json!(false)));
    assert_eq!(page.inherited("isolateDelegates"), Some(&json!(true)));
    let space = ExecutionPage { scope: SPACE, ..page };
    assert_eq!(space.inherited("mode"), Some(&json!("auto")));
    assert_eq!(space.inherited("live"), None);
    let mut independent_settings = settings.clone();
    independent_settings["ignoresSpaceRules"] = json!(true);
    let independent = ExecutionPage { settings: &independent_settings, scope: PROJECT, ..space };
    assert_eq!(independent.selected_mode(), "auto");
    assert_eq!(independent.inherited("live"), None);
    assert_eq!(independent.inherited("cpu"), Some(&json!(2)));
}

#[test]
fn testing_a_machine_never_installs_the_runtime_unless_asked() {
    assert_eq!(machine_check_request("vps", false), json!({"id":"vps"}));
    assert_eq!(machine_check_request("vps", true), json!({"id":"vps","prepareRuntime":true}));
}

#[test]
fn machine_options_follow_the_execution_mode_and_keep_live_view_available() {
    let theme = Theme::default();
    let settings = json!({"machines":[{"id":"worker","kind":"ssh"}],"project":{"mode":"auto"}});
    let page = ExecutionPage { settings: &settings, theme: &theme, locale: "pt", scope: PROJECT, project: "demo", is_saving: false };
    assert_eq!(page.execution_fields(true), [Field::IsolateDelegates, Field::Target, Field::Live]);
    assert_eq!(page.execution_fields(false), [Field::Target, Field::Live]);
    let isolated = json!({"global":{"mode":"isolated"},"machines":[{"id":"worker"}]});
    assert_eq!(ExecutionPage { settings: &isolated, ..page }.execution_fields(true), [Field::Live]);
    let forced_remote = json!({"global":{"isolateDelegates":true},"machines":[]});
    assert_eq!(ExecutionPage { settings: &forced_remote, ..page }.execution_fields(false), [Field::IsolateDelegates, Field::Live]);
    let empty = json!({"machines":[]});
    assert_eq!(ExecutionPage { settings: &empty, ..page }.execution_fields(false), [Field::Live]);
}
