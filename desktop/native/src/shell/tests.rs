use super::status_bar::{PluginData, plugin_items, status_state};
use super::project_editor::{ProjectTarget, edit_project_label};
use super::title_bar::{leave_label, title_state};
use super::views::{feature_flag_cases, gear_items, menu_views, tab_items};
use super::{ViewItem, active_tasks, recent_entries};
use crate::host::store::Store;
use serde_json::json;

fn all_views(snapshot: &serde_json::Value, locale: &str) -> Vec<ViewItem> {
    super::views::all_views(snapshot, locale, |_| true)
}

fn feature_snapshot(features: serde_json::Value) -> serde_json::Value {
    json!({"features": features, "featureManifests": [
        {"id": "dashboard", "name": {"pt": "Painel", "en": "Dashboard"}, "icon": "ChartColumn",
            "view": {"group": "settings", "order": 2, "keywords": "dashboard painel métricas metrics custos cost"}},
        {"id": "hello", "name": {"pt": "Olá", "en": "Hello"}, "icon": "Zap",
            "requiresEnabledFlag": true, "view": {"order": 1}},
        {"id": "git", "name": {"pt": "Controle de versão", "en": "Source control"}, "icon": "GitBranch",
            "view": {"isHiddenFromTabBar": true, "order": 0}}
    ]})
}

#[test]
fn a_tooltip_gives_its_shortcut_to_the_key_badge() {
    use crate::design::key_badge::{is_shortcut, key_word, split_shortcut};
    assert_eq!(split_shortcut("Stop (Esc)"), ("Stop", Some("Esc")));
    assert_eq!(split_shortcut("Bring to front (Ctrl+Shift+])"), ("Bring to front", Some("Ctrl+Shift+]")));
    assert_eq!(split_shortcut("Delete (Delete)"), ("Delete", Some("Delete")));
    assert_eq!(split_shortcut("Control from your phone (QR code)"), ("Control from your phone (QR code)", None));
    assert_eq!(split_shortcut("Option (x)"), ("Option (x)", None));
    assert_eq!(split_shortcut("Rectangle (R)"), ("Rectangle", Some("R")));
    assert_eq!(split_shortcut("Plan (AB)"), ("Plan (AB)", None));
    assert!(is_shortcut("Ctrl K") && is_shortcut("Shift F12") && is_shortcut("Ctrl+`") && is_shortcut("F5"));
    assert!(!is_shortcut("") && !is_shortcut("~/code/app") && !is_shortcut("/help") && !is_shortcut("Fox"));
    assert_eq!(key_word("(Ctrl+Shift+F)."), Some(("Ctrl+Shift+F", ".".to_owned())));
    assert_eq!((key_word("Delete"), key_word("(optional)"), key_word("a+b")), (None, None, None));
}

#[test]
fn the_frame_ignores_what_it_does_not_show() {
    let mut store = Store::default();
    let mut snapshot = feature_snapshot(json!({"git": false}));
    snapshot["version"] = json!("1");
    snapshot["principal"] = json!({"state": "running", "busy": true});
    snapshot["tasks"] = json!([{"id": "a", "state": "running"}, {"id": "b", "state": "queued"}]);
    snapshot["plugins"] = json!([{"connected": true}]);
    store.ready(json!({"snapshot": snapshot})).unwrap();
    assert_eq!(active_tasks(&store), 1);
    let title = title_state(&store, all_views(&store.snapshot, store.locale()));
    let gear: Vec<_> = title.views.gear.iter().map(|view| view.id.as_str()).collect();
    assert!(title.attention.is_none() && gear == ["settings", "plugins", "usage", "dashboard"]);
    let before = status_state(&store);
    store.event("snapshot", json!({"activity": {"a": 1}, "usage": {"a": 2}, "notice": "x"})).unwrap();
    assert!(before == status_state(&store));
    store.event("snapshot", json!({"queuePaused": true})).unwrap();
    assert!(before != status_state(&store));
}

#[test]
fn the_tabs_follow_the_features() {
    let ids = |features| tab_items(&all_views(&feature_snapshot(features), "en"), "en").into_iter().map(|view| view.id.to_string()).collect::<Vec<_>>();
    assert_eq!(ids(json!({})), ["agent", "files"]);
    assert_eq!(
        ids(json!({"hello": true, "dashboard": true, "lsp": true})),
        ["agent", "files", "hello"]
    );
    assert_eq!(ids(json!({"git": false, "hello": false})), ["agent", "files"]);
}

#[test]
fn views_and_status_items_keep_their_flag_defaults() {
    let mut badges = PluginData::default();
    badges.apply(&json!({"id": "git", "name": "branch", "payload": {"root": "root", "branch": "main"}}));
    badges.apply(&json!({"id": "hello", "name": "greeted", "payload": {"count": 1}}));
    for (flags, default_on, requires_true) in feature_flag_cases() {
        let mut features = json!({});
        if let Some(flag) = flags.get("flag") {
            features = json!({"git": flag, "dashboard": flag, "hello": flag});
        }
        let mut snapshot = feature_snapshot(features);
        snapshot["conversation"] = json!({"workspace": {"activeRootId": "root", "folders": [{"id": "root", "path": "root"}]}});
        let views = all_views(&snapshot, "en");
        for (id, expected) in [("git", default_on), ("dashboard", default_on), ("hello", requires_true)] {
            assert_eq!(views.iter().any(|view| view.id == id), expected, "{id}: {flags}");
        }
        let mut store = Store::default();
        store.ready(json!({"snapshot": snapshot})).unwrap();
        let badges = plugin_items(&status_state(&store), &badges);
        for (id, expected) in [("status-git", default_on), ("status-hello", requires_true)] {
            assert_eq!(badges.iter().any(|(badge_id, _)| *badge_id == id), expected, "{id}: {flags}");
        }
    }
}

#[test]
fn views_keep_the_palette_order_and_the_gear_lists_settings_first() {
    let views = all_views(&feature_snapshot(json!({"hello": true})), "en");
    let ids: Vec<_> = views.iter().map(|view| view.id.as_str()).collect();
    assert_eq!(ids, ["agent", "sessions", "files", "orchestrator", "plugins", "usage", "git", "hello", "dashboard", "settings"]);
    let gear: Vec<_> = gear_items(&views).into_iter().map(|view| view.id.to_string()).collect();
    assert_eq!(gear, ["settings", "plugins", "usage", "dashboard"]);
}

#[test]
fn the_app_menu_goes_to_every_view_but_the_settings_group_and_names_its_last_row() {
    let ids: Vec<_> = menu_views(&all_views(&feature_snapshot(json!({})), "en")).into_iter().map(|view| view.id.to_string()).collect();
    assert_eq!(ids, ["agent", "sessions", "files", "orchestrator", "git"]);
    assert_eq!((leave_label(1, "en"), leave_label(2, "en"), leave_label(2, "pt")), ("Quit", "Close window", "Fechar janela"));
}

#[test]
fn recent_entries_name_folders_and_workspace_files_without_the_open_one() {
    let recent = ["/a/one".to_owned(), "/a/two.code-workspace".to_owned()];
    let rows = recent_entries(&recent, &["/a/one"]);
    assert_eq!((rows.len(), rows[0].name.as_str(), rows[0].place.as_str()), (1, "two", "/a"));
}

#[test]
fn project_edit_uses_the_source_or_first_folder_and_is_hidden_on_welcome() {
    let mut snapshot = json!({"conversation": {"workspace": {
        "name": "Loja", "source": "/loja.code-workspace", "activeRootId": "docs",
        "folders": [{"id": "app", "path": "/app"}, {"id": "docs", "path": "/docs"}]
    }}});
    assert_eq!(ProjectTarget::current(&snapshot), Some(ProjectTarget { path: "/loja.code-workspace".into(), name: "Loja".into() }));
    snapshot["conversation"]["workspace"]["source"] = serde_json::Value::Null;
    assert_eq!(ProjectTarget::current(&snapshot).unwrap().path, "/app");
    snapshot["welcome"] = json!(true);
    assert_eq!(ProjectTarget::current(&snapshot), None);
    assert_eq!(ProjectTarget::current(&json!({"conversation": {"workspace": {}}})), None);
    assert_eq!((edit_project_label("pt"), edit_project_label("en")), ("Editar projeto…", "Edit project…"));
}

#[test]
fn plugin_status_items_say_what_their_plugins_told() {
    let mut store = Store::default();
    store
        .ready(json!({"snapshot": {"version": "1", "features": {"hello": true},
            "conversation": {"id": "c", "workspace": {"activeRootId": "b",
                "folders": [{"id": "a", "path": "/a"}, {"id": "b", "path": "/b"}]}}}}))
        .unwrap();
    let state = status_state(&store);
    let mut data = PluginData::default();
    assert!(plugin_items(&state, &data).is_empty());
    assert!(data.apply(&json!({"id": "hello", "name": "greeted", "payload": {"count": 0}})));
    assert!(!data.apply(&json!({"id": "hello", "name": "greeted", "payload": {"count": 0}})));
    assert!(data.apply(&json!({"id": "git", "name": "branch", "payload": {"root": "/a", "branch": "old"}})));
    assert_eq!(plugin_items(&state, &data), [("status-hello", "0 greetings".to_owned())]);
    data.apply(&json!({"id": "git", "name": "branch", "payload": {"root": "/b", "branch": "main"}}));
    assert_eq!(plugin_items(&state, &data)[0], ("status-git", "main".to_owned()));
    store.event("snapshot", json!({"features": {"hello": false, "git": false}})).unwrap();
    assert!(plugin_items(&status_state(&store), &data).is_empty());
}

#[test]
fn every_external_link_goes_through_the_helper_that_reports_failures() {
    fn callers(directory: &std::path::Path, found: &mut Vec<String>) {
        for entry in std::fs::read_dir(directory).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                callers(&path, found);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                let source = std::fs::read_to_string(&path).unwrap();
                let direct = concat!("\"open", "External\"");
                found.extend(source.matches(direct).map(|_| path.file_name().unwrap().to_string_lossy().into_owned()));
            }
        }
    }
    let mut found = Vec::new();
    callers(std::path::Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/src")), &mut found);
    assert_eq!(found, ["commands.rs"]);
}
