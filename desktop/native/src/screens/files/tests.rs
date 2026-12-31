use std::time::Duration;

use gpui_kit::{AppContext as _, WindowOptions, platform};
use serde_json::json;

use super::{DocumentRef, Files, is_valid_document_name};
use crate::host::bridge::Bridge;
use crate::host::model::Model;
use crate::screens::close_dialog;
use crate::design::theme::Theme;

#[test]
fn unsaved_drawings_are_not_lost() {
    let dir = std::env::temp_dir().join(format!("codebun-board-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let scene = r#"{"type":"excalidraw","version":2,"elements":[],"appState":{},"files":{}}"#;
    let path = dir.join("a.excalidraw").to_string_lossy().into_owned();
    std::fs::write(&path, scene).unwrap();
    let other = dir.join("b.txt").to_string_lossy().into_owned();
    let replay_answers =
        json!({"answers": {"fileRead": {"size": scene.len(), "mtimeMs": 1, "binary": false, "truncated": false, "text": scene}}});
    let (done, finished) = std::sync::mpsc::channel();
    let (file, root) = (path.clone(), dir.to_string_lossy().into_owned());
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let workspace = move |id: &str| json!({"conversation": {"workspace": {"id": id, "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": root}]}}});
        model.update(cx, |model, _| model.store.snapshot = workspace("one"));
        super::init(cx);
        let (window, files) = {
            let model = model.clone();
            let mut files = None;
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let view = cx.new(|cx| Files::new(model, window, cx));
                files = Some(view.clone());
                view
            })
            .unwrap();
            (window, files.unwrap())
        };
        let open = move |path: &str, cx: &mut gpui_kit::App| {
            window
                .update(cx, |_, window, cx| files_open(&files, path, window, cx))
                .unwrap()
        };
        let (first, second) = (file.clone(), other.clone());
        cx.spawn(async move |cx| {
            let pause = || cx.background_executor().timer(Duration::from_millis(300));
            let files = cx.update(|cx| open(&first, cx));
            pause().await;
            cx.update(|cx| {
                let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
            });
            pause().await;
            let board = cx.update(|cx| {
                let tab = files.read(cx).tabs[&first].clone();
                tab.read(cx).drawing().expect("the scene opens as a board")
            });
            cx.update(|cx| {
                board.update(cx, |board, cx| {
                    board.mark_dirty();
                    cx.notify();
                })
            });
            pause().await;
            cx.update(|cx| {
                assert!(files.read(cx).tabs[&first].read(cx).text_locked(cx), "the drawing is dirty: the code is read only");
                assert!(!board.read(cx).is_read_only());
                assert_eq!(close_dialog::pending(cx).iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), [first.as_str()]);
                window.update(cx, |_, window, cx| files_open(&files, &second, window, cx)).unwrap();
                model.update(cx, |model, _| model.store.snapshot = workspace("two"));
                window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.adopt_workspace(window, cx))).unwrap();
                assert!(files.read(cx).tabs.contains_key(&first), "the drawing stays in memory");
                assert_eq!(close_dialog::pending(cx).len(), 1);
            });
            let save = cx.update(|cx| {
                let participant = cx.global::<close_dialog::Participant>().clone();
                window.update(cx, |_, window, cx| participant.0.save(&first, window, cx)).unwrap()
            });
            assert!(save.await);
            pause().await;
            cx.update(|cx| {
                assert!(close_dialog::pending(cx).is_empty());
                done.send(()).unwrap();
                cx.quit();
            });
        })
        .detach();
    });
    finished.try_recv().expect("the test ran to its end");
    let _ = std::fs::remove_dir_all(dir);
}

#[test]
fn opening_at_a_line_returns() {
    let replay_answers =
        json!({"answers": {"fileRead": {"size": 8, "mtimeMs": 1, "binary": false, "truncated": false, "text": "a\nb\nc\nd\n"}}});
    let path = "/nowhere/a.txt".to_owned();
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        super::init(cx);
        let mut notified = 0;
        cx.observe_global::<super::OpenRequests>(move |_| {
            notified += 1;
            assert!(notified < 20, "the open requests notify themselves forever");
        })
        .detach();
        let mut files = None;
        let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let view = cx.new(|cx| Files::new(model.clone(), window, cx));
            files = Some(view.clone());
            view
        })
        .unwrap();
        let files = files.unwrap();
        cx.spawn(async move |cx| {
            for line in [3, 2] {
                cx.update(|cx| {
                    super::open_document(DocumentRef { path: path.clone(), line: Some(line), reveal: false }, &model, cx)
                });
                cx.background_executor().timer(Duration::from_millis(300)).await;
                cx.update(|cx| {
                    let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
                    assert_eq!(files.read(cx).tabs[&path].read(cx).cursor_line(cx), Some(line));
                });
            }
            done.send(()).unwrap();
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
    finished.try_recv().expect("the test ran to its end");
}

#[test]
fn previews_keep_the_shortcuts_and_early_diagnostics_stay() {
    let replay_answers =
        json!({"answers": {"fileRead": {"size": 4, "mtimeMs": 1, "binary": false, "truncated": false, "text": "# a\n"}}});
    let (preview, code) = ("/nowhere/a.md".to_owned(), "/nowhere/b.ts".to_owned());
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        super::init(cx);
        let mut files = None;
        let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let view = cx.new(|cx| Files::new(model.clone(), window, cx));
            files = Some(view.clone());
            view
        })
        .unwrap();
        let files = files.unwrap();
        cx.spawn(async move |cx| {
            let pause = || cx.background_executor().timer(Duration::from_millis(300));
            cx.update(|cx| {
                window
                    .update(cx, |_, window, cx| {
                        files.update(cx, |files, cx| {
                            files.open(vec![code.clone()], false, window, cx);
                            let diagnostic = json!({"range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 1}}, "severity": 1, "message": "x"});
                            files.diagnostics_for(code.clone(), vec![diagnostic], cx);
                        })
                    })
                    .unwrap()
            });
            pause().await;
            cx.update(|cx| {
                window
                    .update(cx, |_, window, cx| {
                        window.draw(cx).clear(cx);
                        assert_eq!(files.read(cx).tabs[&code].read(cx).diagnostic_count(cx), 1);
                        let tab = files.read(cx).tabs[&code].clone();
                        tab.update(cx, |tab, cx| tab.focus(window, cx));
                        window.draw(cx).clear(cx);
                        files.update(cx, |files, cx| files.open(vec![preview.clone()], false, window, cx));
                    })
                    .unwrap()
            });
            pause().await;
            cx.update(|cx| {
                window
                    .update(cx, |_, window, cx| {
                        window.draw(cx).clear(cx);
                        window.dispatch_keystroke(gpui_kit::Keystroke::parse("ctrl-w").unwrap(), cx);
                        assert!(!files.read(cx).tabs.contains_key(&preview), "Ctrl+W reached the view");
                    })
                    .unwrap();
                done.send(()).unwrap();
                cx.quit();
            });
        })
        .detach();
    });
    finished.try_recv().expect("the test ran to its end");
}

fn files_open(
    files: &gpui_kit::Entity<Files>,
    path: &str,
    window: &mut gpui_kit::Window,
    cx: &mut gpui_kit::App,
) -> gpui_kit::Entity<Files> {
    let request = DocumentRef { path: path.to_owned(), line: None, reveal: false };
    files.update(cx, |files, cx| files.open(vec![request.path], true, window, cx));
    files.clone()
}

#[test]
fn the_filter_takes_its_own_keys() {
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let replay_answers = json!({"answers": {"fileList": [{"name": "alpha", "path": "/nowhere/alpha", "directory": false}], "fileSearch": []}});
        let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let workspace = json!({"conversation": {"workspace": {"id": "one", "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": "/nowhere", "available": true}]}}});
        model.update(cx, |model, _| model.store.snapshot = workspace);
        super::init(cx);
        let mut explorer = None;
        let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let view = cx.new(|cx| super::Explorer::new(model.clone(), window, cx));
            explorer = Some(view.clone());
            view
        })
        .unwrap();
        let explorer = explorer.unwrap();
        cx.spawn(async move |cx| {
            let pause = || cx.background_executor().timer(Duration::from_millis(300));
            pause().await;
            cx.update(|cx| {
                window
                    .update(cx, |_, window, cx| {
                        window.draw(cx).clear(cx);
                        explorer.update(cx, |explorer, cx| explorer.focus_filter(window, cx));
                        window.draw(cx).clear(cx);
                        for key in ["a", "space", "b"] {
                            window.dispatch_keystroke(gpui_kit::Keystroke::parse(key).unwrap(), cx);
                        }
                        assert_eq!(explorer.read(cx).filter_text(cx), "a b");
                    })
                    .unwrap();
                done.send(()).unwrap();
                cx.quit();
            });
        })
        .detach();
    });
    finished.try_recv().expect("the test ran to its end");
}

#[test]
fn editor_search_gets_escape_before_a_pending_close_question() {
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        super::init(cx);
        let state = json!({"answers":{"fileRead":{"size":4,"mtimeMs":1,"binary":false,"truncated":false,"text":"word"}}});
        let (bridge, _) = Bridge::replay(state, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Files::new(model, window, cx))
        }).unwrap();
        let path = "/nowhere/search.txt";
        window.update(cx, |_, window, cx| files_open(&files, path, window, cx)).unwrap();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(200)).await;
            cx.update(|cx| {
                let outcome = window
                    .update(cx, |_, window, cx| {
                        let tab = files.read(cx).tabs[path].clone();
                        let editor = tab.read(cx).editor_state().unwrap();
                        files.update(cx, |files, cx| {
                            files.tab_awaiting_close_answer = Some(path.to_owned());
                            cx.notify();
                        });
                        tab.update(cx, |tab, cx| tab.focus(window, cx));
                        window.draw(cx).clear(cx);
                        let press_escape = |window: &mut gpui_kit::Window, cx: &mut gpui_kit::App| {
                            window.dispatch_keystroke(gpui_kit::Keystroke::parse("escape").unwrap(), cx);
                        };
                        window.dispatch_keystroke(gpui_kit::Keystroke::parse("ctrl-f").unwrap(), cx);
                        window.draw(cx).clear(cx);
                        let did_open = editor.read(cx).search_session().open;
                        press_escape(window, cx);
                        let search_closed_first =
                            !editor.read(cx).search_session().open && files.read(cx).tab_awaiting_close_answer.is_some();
                        tab.update(cx, |tab, cx| tab.focus(window, cx));
                        window.draw(cx).clear(cx);
                        press_escape(window, cx);
                        (did_open, search_closed_first, files.read(cx).tab_awaiting_close_answer.is_none())
                    })
                    .unwrap();
                done.send(outcome).unwrap();
                cx.quit();
            });
        })
        .detach();
    });
    assert_eq!(finished.try_recv().unwrap(), (true, true, true));
}

#[test]
fn document_names() {
    assert!(is_valid_document_name("notes.md"));
    assert!(!is_valid_document_name(".."));
    assert!(!is_valid_document_name("a/b"));
    assert!(!is_valid_document_name("a\u{7}"));
    assert!(!is_valid_document_name(&"x".repeat(256)));
}
