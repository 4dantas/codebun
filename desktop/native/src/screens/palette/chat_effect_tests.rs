use crate::screens::palette::commands::RecentCommands;
use std::time::Duration;

use gpui_kit::component::{Root, WindowExt as _};
use gpui_kit::{AppContext as _, Empty, WindowOptions, platform};
use serde_json::{Value, json};

use super::commands::{RowAction, commands};
use super::run_action;
use crate::design::theme::Theme;
use crate::host::bridge::Bridge;
use crate::host::model::{Model, SlashCommandCatalog};
use crate::host::store::Ui;

fn snapshot() -> Value {
    let manifest = |id: &str, action: &str| {
        let title = json!({"pt": id, "en": id});
        json!({"id": id, "commands": [{"id": format!("{id}:{action}"), "icon": "Zap", "title": title, "group": title, "action": action}]})
    };
    json!({
        "locale": "en",
        "conversation": {"id": "first", "workspace": {"id": "w", "activeRootId": "r", "folders": [{"id": "r", "path": "/w", "name": "w"}]}},
        "themes": {"global": "codebun", "space": "codebun", "installed": []},
        "features": {"git": true, "lsp": true, "tests": true, "excalidraw": true},
        "featureManifests": [manifest("git", "toggleBlame"), manifest("lsp", "panel"), manifest("tests", "clearTestRuns"), manifest("excalidraw", "whiteboard")],
        "terminals": [{"id": "a", "title": "bash"}, {"id": "b", "title": "zsh"}],
        "updates": [{"engine": "codex", "current": "1", "latest": "2"}],
        "appUpdate": {"latest": "2"},
        "principal": {"busy": true},
        "limits": {"maxActors": 3},
        "limitRange": {"maxActors": {"min": 1, "max": 8}},
        "background": [{"id": "second", "title": "Other"}]
    })
}

fn is_covered_elsewhere(action: &RowAction) -> bool {
    matches!(action, RowAction::Type(_) | RowAction::Narrow(_) | RowAction::ShowRecent | RowAction::Files | RowAction::Zoom(_))
        || matches!(action, RowAction::View(view) if view == "agent")
}

#[test]
fn every_palette_command_does_something_from_the_chat() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, requests) = Bridge::record_requests();
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| {
            model.store.ready(json!({"snapshot": snapshot()})).unwrap();
        });
        let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let empty = cx.new(|_| Empty);
            cx.new(|cx| Root::new(empty, window, cx))
        })
        .unwrap();
        let all = commands(
            &model.read(cx).store,
            &SlashCommandCatalog::default(),
            RecentCommands { recent: &["/other".into()], recent_only: false },
            &(Some(("a".into(), "bash".into())), 2),
        );
        assert!(all.len() > 40);
        assert!(all.iter().any(|command| command.0.act == RowAction::ClearTestRuns));
        let mut idle = Vec::new();
        for command in all.into_iter().map(|command| command.0).filter(|row| !is_covered_elsewhere(&row.act)) {
            model.update(cx, |model, cx| model.set_ui(cx, |ui| *ui = Ui { view: "agent".into(), ..Ui::default() }));
            crate::screens::whiteboard::close_dock(&model, cx);
            while requests.recv_timeout(Duration::ZERO).is_ok() {}
            let before = model.read(cx).store.ui.clone();
            let has_dialog = window
                .update(cx, |_, window, cx| {
                    window.close_all_dialogs(cx);
                    run_action(command.act.clone(), model.clone(), window, cx);
                    window.has_active_dialog(cx)
                })
                .unwrap();
            let has_effect = has_dialog
                || model.read(cx).store.ui != before
                || crate::screens::whiteboard::docked(&model, cx).is_some()
                || requests.try_recv().is_ok();
            if !has_effect {
                idle.push(command.id);
            }
        }
        assert_eq!(idle, Vec::<String>::new());
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}
