use super::{ShortcutContext, Shortcut, ResizablePanel, PanelSizes, shortcut};
use crate::host::store::Store;
use crate::screens::registered_views;
use gpui_kit::Keystroke;
use serde_json::json;

fn press(keys: &'static str, shortcut_context: ShortcutContext) -> Option<Shortcut> {
    let stroke = Keystroke::parse(keys).unwrap();
    shortcut(&stroke.key, &stroke.modifiers, shortcut_context, &registered_views(&Store::default()))
}

#[test]
fn a_manifest_needs_a_registered_screen_to_expose_a_view_shortcut() {
    let mut store = Store::default();
    store
        .ready(json!({"snapshot": {"featureManifests": [
            {"id": "custom", "name": {"en": "Custom"}, "icon": "Zap", "view": {"shortcut": "F9"}},
            {"id": "hello", "name": {"en": "Hello"}, "icon": "Zap", "view": {"shortcut": "F11"}}
        ]}}))
        .unwrap();
    let views = registered_views(&store);
    let context = ShortcutContext { workbench: true, ..Default::default() };
    let press = |key| shortcut(key, &Default::default(), context, &views);
    assert_eq!(press("f9"), None);
    assert_eq!(press("f11"), Some(Shortcut::View("hello".into())));
}

#[test]
fn f9_opens_a_registered_view_only_when_enabled_and_keeps_terminal_and_dialog_keys_free() {
    let workbench = ShortcutContext { workbench: true, ..Default::default() };
    let mut store = Store::default();
    store.ready(json!({"snapshot": {"featureManifests": [{
        "id": "hello", "name": {"en": "Hello"}, "icon": "Waypoints",
        "requiresEnabledFlag": true, "view": {"shortcut": "F9"}
    }]}})).unwrap();
    let press_f9 = |store: &Store, context| shortcut("f9", &Default::default(), context, &registered_views(store));
    assert_eq!(press_f9(&store, workbench), None);
    store.snapshot["features"] = json!({"hello": true});
    assert_eq!(press_f9(&store, workbench), Some(Shortcut::View("hello".into())));
    assert_eq!(press_f9(&store, ShortcutContext { terminal: true, ..workbench }), None);
    assert_eq!(press_f9(&store, ShortcutContext { dialog: true, ..workbench }), None);
    store.snapshot["features"]["hello"] = json!(false);
    assert_eq!(press_f9(&store, workbench), None);
}

#[test]
fn keys_open_the_views_and_actions_of_the_app() {
    let shortcut_context = ShortcutContext { workbench: true, ..ShortcutContext::default() };
    for (keys, expected) in [
        ("ctrl-k", Shortcut::Palette),
        ("f10", Shortcut::Palette),
        ("ctrl-p", Shortcut::Search),
        ("ctrl-t", Shortcut::Symbols),
        ("ctrl-b", Shortcut::Sidebar),
        ("ctrl-`", Shortcut::Panel),
        ("ctrl-'", Shortcut::Panel),
        ("ctrl-o", Shortcut::OpenFile),
        ("ctrl-shift-o", Shortcut::OpenFolder),
        ("ctrl-shift-n", Shortcut::NewWindow),
        ("ctrl-,", Shortcut::View("settings".into())),
        ("ctrl-shift-x", Shortcut::View("plugins".into())),
        ("f2", Shortcut::WorkspaceMenu),
        ("f3", Shortcut::View("sessions".into())),
        ("f4", Shortcut::Agent),
        ("f5", Shortcut::Inspector),
        ("f6", Shortcut::View("usage".into())),
        ("f7", Shortcut::View("agent".into())),
        ("f8", Shortcut::View("files".into())),
    ] {
        assert_eq!(press(keys, shortcut_context), Some(expected), "{keys}");
    }
    for keys in ["k", "ctrl-x", "shift-f10", "f9", "f", "escape"] {
        assert_eq!(press(keys, shortcut_context), None, "{keys}");
    }
}

#[test]
fn terminals_composers_dialogs_and_the_welcome_keep_their_keys() {
    let shortcut_context = ShortcutContext { workbench: true, ..ShortcutContext::default() };
    let terminal = ShortcutContext { terminal: true, ..shortcut_context };
    assert_eq!(press("ctrl-k", terminal), None);
    assert_eq!(press("ctrl-`", terminal), Some(Shortcut::Panel));
    assert_eq!(press("ctrl-'", terminal), Some(Shortcut::Panel));
    assert_eq!(press("ctrl-o", ShortcutContext { composer: true, ..shortcut_context }), None);
    assert_eq!(press("f3", ShortcutContext { editor: true, ..shortcut_context }), None);
    assert_eq!(press("f2", ShortcutContext { editor: true, ..shortcut_context }), None);
    let dialog = ShortcutContext { dialog: true, ..shortcut_context };
    assert_eq!(press("f5", dialog), None);
    assert_eq!(press("ctrl-k", dialog), None);
    assert_eq!(press("f10", dialog), None);
    let welcome = ShortcutContext::default();
    assert_eq!(press("ctrl-k", welcome), None);
    assert_eq!(press("f6", welcome), None);
    assert_eq!(press("ctrl-shift-o", welcome), Some(Shortcut::OpenFolder));
}

#[test]
fn zoom_keys_work_everywhere_except_the_whiteboard() {
    use crate::screens::settings::ZoomStep;
    let workbench = ShortcutContext { workbench: true, ..ShortcutContext::default() };
    for (keys, step) in [
        ("ctrl-=", ZoomStep::In),
        ("ctrl-shift-=", ZoomStep::In),
        ("ctrl-+", ZoomStep::In),
        ("ctrl--", ZoomStep::Out),
        ("ctrl-0", ZoomStep::Reset),
    ] {
        for context in [
            workbench,
            ShortcutContext { terminal: true, ..workbench },
            ShortcutContext { dialog: true, ..workbench },
            ShortcutContext::default(),
        ] {
            assert_eq!(press(keys, context), Some(Shortcut::Zoom(step)), "{keys}");
        }
    }
    assert_eq!(press("ctrl-=", ShortcutContext { whiteboard: true, ..workbench }), None);
    assert_eq!(press("=", workbench), None);
}

#[test]
fn the_files_forward_keys_are_not_taken_by_zoom() {
    use crate::screens::settings::ZoomStep;
    let files = ShortcutContext { workbench: true, files: true, ..ShortcutContext::default() };
    assert_eq!(press("ctrl-shift--", files), None);
    assert_eq!(press("ctrl-_", files), None);
    assert_eq!(press("ctrl--", files), Some(Shortcut::Zoom(ZoomStep::Out)));
    assert_eq!(press("ctrl-=", files), Some(Shortcut::Zoom(ZoomStep::In)));
    let elsewhere = ShortcutContext { workbench: true, ..ShortcutContext::default() };
    assert_eq!(press("ctrl-shift--", elsewhere), Some(Shortcut::Zoom(ZoomStep::Out)));
}

#[test]
fn session_keys_work_only_with_the_chat_visible_and_keep_zoom_and_the_editor_free() {
    use crate::conversation::sessions::SessionStep;
    let chat = ShortcutContext { workbench: true, chat: true, ..ShortcutContext::default() };
    for (keys, step) in [
        ("ctrl-1", SessionStep::Jump(1)),
        ("ctrl-9", SessionStep::Jump(9)),
        ("ctrl-shift-[", SessionStep::Previous),
        ("ctrl-shift-{", SessionStep::Previous),
        ("ctrl-{", SessionStep::Previous),
        ("ctrl-shift-]", SessionStep::Next),
        ("ctrl-shift-}", SessionStep::Next),
        ("ctrl-}", SessionStep::Next),
    ] {
        assert_eq!(press(keys, chat), Some(Shortcut::Session(step)), "{keys}");
    }
    for keys in ["ctrl-0", "ctrl-alt-1", "ctrl-shift-1", "1", "ctrl-["] {
        assert!(!matches!(press(keys, chat), Some(Shortcut::Session(_))), "{keys}");
    }
    assert_eq!(press("ctrl-0", chat), Some(Shortcut::Zoom(crate::screens::settings::ZoomStep::Reset)));
    assert_eq!(press("ctrl-1", ShortcutContext { chat: false, ..chat }), None);
    assert_eq!(press("ctrl-1", ShortcutContext { terminal: true, ..chat }), None);
    assert_eq!(press("ctrl-1", ShortcutContext { dialog: true, ..chat }), None);
}

#[test]
fn space_shortcuts_leave_terminals_and_dialogs_alone() {
    let workbench = ShortcutContext { workbench: true, ..Default::default() };
    assert_eq!(press("ctrl-alt-1", workbench), Some(Shortcut::Space(1)));
    assert_eq!(press("ctrl-alt-0", workbench), Some(Shortcut::Space(0)));
    assert_eq!(press("ctrl-alt-1", ShortcutContext { terminal: true, ..workbench }), None);
    assert_eq!(press("ctrl-alt-1", ShortcutContext { dialog: true, ..workbench }), None);
}

#[test]
fn f2_renames_when_a_session_row_has_focus_and_opens_the_workspace_menu_otherwise() {
    let workbench = ShortcutContext { workbench: true, chat: true, ..ShortcutContext::default() };
    assert_eq!(press("f2", workbench), Some(Shortcut::WorkspaceMenu));
    assert_eq!(press("f2", ShortcutContext { session_row_focused: true, ..workbench }), Some(Shortcut::RenameSession));
}

fn with_root(test: impl FnOnce(&gpui_kit::Entity<super::Root>, &mut gpui_kit::Window, &mut gpui_kit::App) + 'static) {
    use crate::design::theme::Theme;
    use crate::host::{bridge::Bridge, model::Model};
    use gpui_kit::*;
    use std::time::Duration;

    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(serde_json::Value::Null, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let (handle, root) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| super::Root::new(model, window, cx))
        }).unwrap();
        handle.update(cx, |_, window, cx| test(&root, window, cx)).unwrap();
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn switching_projects_keeps_existing_login_terminals_in_the_background() {
    check_panel_after_project_switch(None, "login");
}

#[test]
fn toggling_the_panel_after_switching_projects_opens_the_terminal() {
    check_panel_after_project_switch(Some("commands"), "shell");
}

fn check_panel_after_project_switch(initial_tab: Option<&'static str>, terminal_kind: &'static str) {
    use crate::host::model::ModelEvent;

    with_root(move |root, window, cx| {
        let model = root.read(cx).model.clone();
        model.update(cx, |model, cx| {
            model
                .store
                .ready(json!({"snapshot":{
                    "conversation":{"id":"first","workspace":{"id":"project-a"}},
                    "terminals":[{"id":"shell","kind":"shell"}]
                }}))
                .unwrap();
            model.ready = true;
            model.set_ui(cx, |ui| {
                ui.panel = true;
                ui.panel_tab = initial_tab.map(str::to_owned);
            });
        });
        let root = root.clone();
        window.defer(cx, move |window, cx| {
            assert!(root.read(cx).ui.panel);
            assert_eq!(root.read(cx).ui.panel_tab.as_deref(), initial_tab);
            model.update(cx, |model, cx| {
                let changed = model
                    .store
                    .event(
                        "snapshot",
                        json!({
                            "conversation":{"id":"second","workspace":{"id":"project-b"}},
                            "terminals":[{"id":"terminal-b","kind":terminal_kind}]
                        }),
                    )
                    .unwrap();
                cx.emit(ModelEvent::Changed(changed));
            });
            window.defer(cx, move |window, cx| {
                assert!(!model.read(cx).store.ui.panel);
                assert!(!root.read(cx).ui.panel);
                crate::shell::toggle_panel(&model, cx);
                window.defer(cx, move |_, cx| {
                    assert!(root.read(cx).ui.panel);
                    assert_eq!(root.read(cx).ui.panel_tab, None);
                });
            });
        });
    });
}

#[test]
fn symbols_shortcut_keeps_the_palette_open() {
    with_root(|root, window, cx| {
        let model = root.read(cx).model.clone();
        assert!(!root.read(cx).is_workbench_visible(cx));
        window.dispatch_keystroke(Keystroke::parse("ctrl-t").unwrap(), cx);
        assert!(!model.read(cx).store.ui.palette);
        model.update(cx, |model, _| model.ready = true);
        assert!(root.read(cx).is_workbench_visible(cx));
        window.dispatch_keystroke(Keystroke::parse("ctrl-t").unwrap(), cx);
        assert!(model.read(cx).store.ui.palette);
    });
}

#[test]
fn a_view_shortcut_moves_tab_focus_into_the_destination_screen() {
    with_root(|root, window, cx| {
        let model = root.read(cx).model.clone();
        model.update(cx, |model, cx| {
            model.ready = true;
            cx.emit(crate::host::model::ModelEvent::Other("$ready".into(), serde_json::Value::Null));
        });
        window.dispatch_keystroke(Keystroke::parse("f6").unwrap(), cx);
        let root = root.clone();
        window.defer(cx, move |window, cx| {
            assert_eq!(root.read(cx).ui.view, "usage");
            let screen_focus = root.read(cx).screen_focus.clone();
            assert!(screen_focus.is_focused(window));
            window.draw(cx).clear(cx);
            window.dispatch_keystroke(Keystroke::parse("tab").unwrap(), cx);
            assert!(screen_focus.contains_focused(window, cx));
            assert!(!screen_focus.is_focused(window));
        });
    });
}

#[test]
fn panels_stay_within_the_sizes_of_the_page() {
    let mut sizes = PanelSizes::default();
    for (side, low, high) in [
        (ResizablePanel::Sidebar, 210., 380.),
        (ResizablePanel::Inspector, 300., 760.),
        (ResizablePanel::Panel, 120., 640.),
        (ResizablePanel::Preview, 320., 1600.),
    ] {
        sizes.set(side, 0.);
        assert_eq!(sizes.get(side), low);
        sizes.set(side, 5000.);
        assert_eq!(sizes.get(side), high);
    }
}
