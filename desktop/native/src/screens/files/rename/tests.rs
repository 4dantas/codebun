use std::time::Duration;

use gpui_kit::{AppContext as _, WindowOptions, platform};
use serde_json::json;

use super::super::Files;
use super::{RenameStage, read_rename_target, word_at};
use crate::host::bridge::Bridge;
use crate::host::model::Model;
use crate::design::theme::Theme;

#[test]
fn rename_target_errors_use_only_the_current_locale() {
    for disk in [json!({"binary": true}), json!({"truncated": true})] {
        assert_eq!(read_rename_target("file.ts", &disk, "pt").unwrap_err(), "file.ts: grande demais ou binário");
        assert_eq!(read_rename_target("file.ts", &disk, "en").unwrap_err(), "file.ts: too large or binary");
    }
}

#[test]
fn a_rename_over_two_files_is_reviewed_then_applied() {
    let edit =
        json!([{ "range": { "start": { "line": 0, "character": 4 }, "end": { "line": 0, "character": 7 } }, "newText": "sum" }]);
    let replay_answers = json!({"answers": {
        "fileRead": {"size": 12, "mtimeMs": 1, "binary": false, "truncated": false, "text": "let tot = 1;"},
        "plugin:lsp.open": {"server": "typescript"},
        "plugin:lsp.codeActionApply": {"/nowhere/a.ts": edit.clone(), "/nowhere/b.ts": edit.clone()},
        "plugin:lsp.rename": {"/nowhere/a.ts": edit.clone(), "/nowhere/b.ts": edit},
        "fileSave": 2,
    }});
    let path = "/nowhere/a.ts".to_owned();
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| model.store.snapshot = json!({"features": {"lsp": true}}));
        super::super::init(cx);
        let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Files::new(model.clone(), window, cx))
        })
        .unwrap();
        cx.spawn(async move |cx| {
            let pause = || cx.background_executor().timer(Duration::from_millis(300));
            let draw = |cx: &mut gpui_kit::App| {
                window.update(cx, |_, window, cx| window.draw(cx).clear(cx)).unwrap();
            };
            cx.update(|cx| window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![path.clone()], false, window, cx))).unwrap());
            pause().await;
            cx.update(|cx| {
                draw(cx);
                window
                    .update(cx, |_, window, cx| {
                        files.update(cx, |files, cx| {
                            files.tabs[&path].clone().update(cx, |tab, cx| tab.go_to(1, 6, window, cx));
                            files.rename_symbol(window, cx);
                        })
                    })
                    .unwrap();
                let view = files.read(cx).rename.clone().expect("the field opens");
                assert_eq!(view.read(cx).original_name, "tot");
                draw(cx);
                window
                    .update(cx, |_, window, cx| {
                        view.update(cx, |view, cx| {
                            view.field.update(cx, |field, cx| field.set_value("sum", window, cx));
                            view.ask(window, cx);
                        })
                    })
                    .unwrap();
            });
            pause().await;
            cx.update(|cx| {
                draw(cx);
                let view = files.read(cx).rename.clone().expect("two files are listed first");
                assert!(matches!(&view.read(cx).stage, RenameStage::Review(changes) if changes.len() == 2));
                assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let tot = 1;"));
                window.update(cx, |_, window, cx| view.update(cx, |view, cx| view.confirm(window, cx))).unwrap();
            });
            pause().await;
            cx.update(|cx| {
                draw(cx);
                assert!(files.read(cx).rename.is_none());
                assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let sum = 1;"));
                assert!(files.read(cx).tabs[&path].read(cx).dirty);
                window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.undo_refactoring(window, cx))).unwrap();
            });
            pause().await;
            cx.update(|cx| {
                assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let tot = 1;"));
                window.update(cx, |_, window, cx| files.update(cx, |files, cx| {
                    let tab = files.tabs[&path].clone();
                    files.review_code_action(&tab, &json!({"title":"Fix"}), window, cx);
                })).unwrap();
            });
            pause().await;
            cx.update(|cx| {
                draw(cx);
                let view = files.read(cx).rename.clone().expect("code actions use the same review");
                window.update(cx, |_, window, cx| view.update(cx, |view, cx| {
                    view.select_change(0, Some(0), cx);
                    view.confirm(window, cx);
                })).unwrap();
            });
            pause().await;
            cx.update(|cx| {
                assert!(files.read(cx).rename.is_none());
                assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some("let tot = 1;"));
                done.send(()).unwrap();
                cx.quit();
            });
        })
        .detach();
    });
    finished.try_recv().expect("the test ran to its end");
}

#[test]
fn the_word_under_or_before_the_caret() {
    let text = "let ação_$1 = f(x);";
    let word = |at| word_at(text, at).map(|(_, word)| word);
    assert_eq!(word(4).as_deref(), Some("ação_$1"));
    assert_eq!(word(text.find(" =").unwrap()).as_deref(), Some("ação_$1"));
    assert_eq!(word(text.find('x').unwrap()).as_deref(), Some("x"));
    assert_eq!(word(text.find("= ").unwrap()), None);
    assert_eq!(word_at("a 12 b", 3), None);
    assert_eq!(word_at("", 5), None);
}
