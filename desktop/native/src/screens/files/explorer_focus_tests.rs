use std::time::Duration;

use gpui_kit::{AppContext as _, WindowOptions, platform};
use serde_json::json;

use super::model::basename;
use super::{ExplorerEvent, Files, init};
use crate::design::theme::Theme;
use crate::host::bridge::Bridge;
use crate::host::model::Model;

#[test]
fn a_single_click_keeps_the_tree_focused_and_the_active_tab_stays_selected_and_in_view() {
    let paths: Vec<String> = (0..30).map(|number| format!("/nowhere/a_rather_long_file_name_{number:02}.txt")).collect();
    let listed: Vec<_> = paths.iter().map(|path| json!({"name": basename(path), "path": path, "directory": false})).collect();
    let replay_answers = json!({"answers": {"fileList": listed, "fileRead": {"size": 4, "mtimeMs": 1, "binary": false, "truncated": false, "text": "word"}}});
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        init(cx);
        let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let workspace = json!({"conversation": {"workspace": {"id": "one", "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": "/nowhere", "available": true}]}}});
        model.update(cx, |model, _| model.store.snapshot = workspace);
        let mut files = None;
        let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let view = cx.new(|cx| Files::new(model.clone(), window, cx));
            files = Some(view.clone());
            view
        })
        .unwrap();
        let files = files.unwrap();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(300)).await;
            let executor = cx.background_executor().clone();
            let pause = || executor.timer(Duration::from_millis(300));
            let click = |path: String, focus_editor: bool, cx: &mut gpui_kit::AsyncApp| {
                cx.update(|cx| {
                    window
                        .update(cx, |_, window, cx| {
                            let explorer = files.read(cx).explorer.clone();
                            if !focus_editor {
                                explorer.update(cx, |explorer, cx| explorer.reveal(&path, window, cx));
                            }
                            files.update(cx, |files, cx| {
                                files.on_explorer(&explorer, &ExplorerEvent::Open { path, preview: false, focus_editor }, window, cx)
                            });
                        })
                        .unwrap()
                });
            };
            let observe = |cx: &mut gpui_kit::AsyncApp| {
                cx.update(|cx| {
                    window
                        .update(cx, |_, window, cx| {
                            window.draw(cx).clear(cx);
                            let files = files.read(cx);
                            let (selection, is_tree_focused) = files.explorer.read(cx).selected_and_focused(window);
                            (selection, is_tree_focused, files.tab_strips[0].offset().x)
                        })
                        .unwrap()
                })
            };
            for path in &paths {
                click(path.clone(), false, cx);
            }
            pause().await;
            observe(cx);
            pause().await;
            let single_click = observe(cx);
            let is_renaming_on_f2 = cx.update(|cx| {
                window
                    .update(cx, |_, window, cx| {
                        window.dispatch_keystroke(gpui_kit::Keystroke::parse("f2").unwrap(), cx);
                        let is_renaming = files.read(cx).explorer.read(cx).is_naming();
                        window.dispatch_keystroke(gpui_kit::Keystroke::parse("escape").unwrap(), cx);
                        is_renaming
                    })
                    .unwrap()
            });
            click(paths[0].clone(), true, cx);
            pause().await;
            let double_click = observe(cx);
            let warnings_on_f12 = cx.update(|cx| {
                window
                    .update(cx, |_, window, cx| {
                        use gpui_kit::component::WindowExt as _;
                        window.dispatch_keystroke(gpui_kit::Keystroke::parse("f12").unwrap(), cx);
                        window.notifications(cx).len()
                    })
                    .unwrap()
            });
            let hidden_file_actions = cx.update(|cx| {
                files.read(cx).explorer.clone().update(cx, |explorer, cx| {
                    explorer.set_current(Some("/elsewhere/not_listed.txt".into()), false, cx);
                    explorer.chosen_for_file_actions()
                })
            });
            assert_eq!(hidden_file_actions, Vec::<String>::new(), "a file the tree does not show is never copied or deleted");
            done.send((single_click, is_renaming_on_f2, double_click, warnings_on_f12, paths)).unwrap();
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
    let ((selection, is_tree_focused, scrolled), is_renaming_on_f2, (next_selection, is_still_on_tree, _), warnings_on_f12, paths) = finished.try_recv().unwrap();
    assert_eq!(selection, paths[29..]);
    assert!(is_tree_focused, "a single click leaves the keys with the tree");
    assert!(scrolled < gpui_kit::px(0.), "the strip scrolled to the active tab");
    assert_eq!(next_selection, paths[..1], "the selection follows the active tab");
    assert!(is_renaming_on_f2, "F2 on the tree renames the file, not a symbol");
    assert!(!is_still_on_tree, "a double click hands the keys to the editor");
    assert_eq!(warnings_on_f12, 1, "F12 without a language server says why nothing happens");
}
