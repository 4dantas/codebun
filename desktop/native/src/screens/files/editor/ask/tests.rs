use std::cell::RefCell;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::component::input::{Rope, ToggleCodeActions};
use gpui_kit::{AppContext as _, Keystroke, WindowOptions, platform};
use serde_json::{Value, json};

use super::{
    Excerpt, Inline, attachment_body, edit_prompt, excerpt, explain_question, fix_instruction, excerpt_payload, label, diagnostics_on_lines,
};
use crate::host::bridge::Bridge;
use crate::conversation::agent::excerpts::{mention_draft, mention_text};
use crate::host::model::{Model, ModelEvent};
use crate::screens::files::Files;
use crate::design::theme::Theme;

#[test]
fn editor_shortcuts_send_an_excerpt_and_open_an_inline_prompt() {
    let path = "/w/src/a.txt".to_owned();
    let replay_answers =
        json!({"answers": {"fileRead": {"size": 8, "mtimeMs": 1, "binary": false, "truncated": false, "text": "a\nb\nc\nd\n"}}});
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| {
            model.store.snapshot = json!({
                "locale": "pt", "plugins": [{"id": "claude", "name": "Claude"}],
                "conversation": {"id": "c", "engine": "claude", "workspace": {"id": "one", "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": "/w", "available": true}]}},
            });
            model.store.ui.view = "files".into();
        });
        let mention_events: Rc<RefCell<Vec<Value>>> = Rc::default();
        let recorded_mentions = mention_events.clone();
        cx.subscribe(&model, move |_, event: &ModelEvent, _| {
            if let ModelEvent::Other(name, payload) = event
                && name == "editor:mention"
            {
                recorded_mentions.borrow_mut().push(payload.clone());
            }
        })
        .detach();
        let side_panel_files: Rc<RefCell<Vec<Value>>> = Rc::default();
        let recorded_side_panel_files = side_panel_files.clone();
        cx.subscribe(&model, move |_, event: &ModelEvent, _| {
            if let ModelEvent::Other(name, payload) = event
                && name == "editor:file"
            {
                recorded_side_panel_files.borrow_mut().push(payload.clone());
            }
        })
        .detach();
        crate::screens::files::init(cx);
        let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Files::new(model.clone(), window, cx))
        })
        .unwrap();
        cx.spawn(async move |cx| {
            let pause = || cx.background_executor().timer(Duration::from_millis(300));
            pause().await;
            cx.update(|cx| {
                window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![path.clone()], true, window, cx))).unwrap();
            });
            pause().await;
            let key = |key: &'static str, cx: &mut gpui_kit::App| {
                window
                    .update(cx, |_, window, cx| {
                        window.draw(cx).clear(cx);
                        window.dispatch_keystroke(Keystroke::parse(key).unwrap(), cx);
                    })
                    .unwrap()
            };
            let tab = cx.update(|cx| files.read(cx).tabs[&path].clone());
            cx.update(|cx| {
                let editor = tab.read(cx).editor.clone().expect("the text opens in the editor");
                window
                    .update(cx, |_, window, cx| {
                        editor.update(cx, |editor, cx| {
                            editor.focus(window, cx);
                            editor.set_selected_range(2..5, cx);
                        });
                        window.draw(cx).clear(cx);
                        let (found, _) = cx.key_bindings().borrow().bindings_for_input(&[Keystroke::parse("alt-enter").unwrap()], &window.context_stack());
                        assert!(found.iter().any(|binding| binding.action().partial_eq(&ToggleCodeActions)));
                    })
                    .unwrap();
                key("ctrl-l", cx);
            });
            cx.update(|cx| {
                assert_eq!(*mention_events.borrow(), [json!({"before": "", "items": [{"label": "a.txt:2-3", "text": "src/a.txt, linhas 2-3:\n```txt\nb\nc\n```"}]})]);
                assert_eq!(model.read(cx).store.ui.view, "agent");
                assert_eq!(*side_panel_files.borrow(), [json!({"path": path, "line": 2})]);
                let editor = tab.read(cx).editor.clone().unwrap();
                window.update(cx, |_, window, cx| editor.update(cx, |editor, cx| editor.focus(window, cx))).unwrap();
                key("ctrl-i", cx);
                assert!(matches!(tab.read(cx).ask, Inline::Prompt { .. }), "Ctrl+I opens the prompt");
                for typed in ["x", "enter"] {
                    key(typed, cx);
                }
            });
            cx.update(|cx| {
                assert!(matches!(&tab.read(cx).ask, Inline::Working { agent, .. } if agent == "Claude"), "Enter sends it");
                window.update(cx, |_, window, cx| tab.update(cx, |tab, cx| tab.close_inline(window, cx))).unwrap();
                assert!(matches!(tab.read(cx).ask, Inline::Closed));
                done.send(()).unwrap();
                cx.quit();
            });
        })
        .detach();
    });
    finished.try_recv().expect("the test ran to its end");
}

fn sample(start: usize, end: usize, text: &str) -> Excerpt {
    Excerpt { path: "/w/src/a.rs".into(), shown: "src/a.rs".into(), start, end, text: text.into() }
}

#[test]
fn a_selection_or_the_caret_line_becomes_an_excerpt() {
    let text = Rope::from("one\ntwo\nthree\nfour");
    assert_eq!(
        excerpt(&text, 5..5, "/w/a.rs", "a.rs"),
        Excerpt { path: "/w/a.rs".into(), shown: "a.rs".into(), start: 2, end: 2, text: "two".into() }
    );
    let lines = excerpt(&text, 4..14, "/w/a.rs", "a.rs");
    assert_eq!((lines.start, lines.end, lines.text.as_str()), (2, 3, "two\nthree"));
    let part = excerpt(&text, 9..12, "/w/a.rs", "a.rs");
    assert_eq!((part.start, part.end, part.text.as_str()), (3, 3, "hre"));
    assert_eq!(label(&lines), "a.rs:2-3");
    assert_eq!(label(&part), "a.rs:3");
}

#[test]
fn the_mention_carries_the_lines_fenced() {
    let lines = sample(10, 24, "let a = 1;\nlet b = 2;");
    assert_eq!(attachment_body(&lines, "pt"), "src/a.rs, linhas 10-24:\n```rs\nlet a = 1;\nlet b = 2;\n```");
    assert_eq!(attachment_body(&sample(3, 3, "x"), "en"), "src/a.rs, line 3:\n```rs\nx\n```");
    assert_eq!(attachment_body(&sample(1, 1, "a ```` b"), "en"), "src/a.rs, line 1:\n`````rs\na ```` b\n`````");
    assert_eq!(excerpt_payload(&lines, "pt")["label"], "a.rs:10-24");
}

#[test]
fn mentions_reuse_the_same_excerpt_and_number_another() {
    let one = excerpt_payload(&sample(1, 2, "x"), "en");
    let other = excerpt_payload(&sample(1, 2, "y"), "en");
    let held = vec![json!({ "id": "a", "kind": "text", "name": "a.rs:1-2", "text": one["text"] })];
    let (added, names) = mention_draft(&[one.clone(), other.clone()], &held);
    assert_eq!(names, ["a.rs:1-2", "a.rs:1-2 2"]);
    assert_eq!(added.len(), 1);
    assert_eq!(added[0]["name"], "a.rs:1-2 2");
    assert_eq!(added[0]["kind"], "text");
    assert_eq!(added[0]["text"], other["text"]);
    assert_eq!(mention_text("", &names), "@a.rs:1-2 @a.rs:1-2 2 ");
    assert_eq!(mention_text(explain_question("pt"), &names[..1]), "Explique o que este trecho faz: @a.rs:1-2 ");
}

#[test]
fn the_inline_prompt_says_what_to_change_and_what_not() {
    let lines = sample(10, 24, "x");
    assert_eq!(
        edit_prompt("  troque por um match \n", "a.rs:10-24", &lines, "pt"),
        "troque por um match\n\nAltere somente o trecho @a.rs:10-24 (src/a.rs, linhas 10-24) e não mexa em nada fora dele."
    );
    assert_eq!(
        edit_prompt("use a match", "a.rs:10-24", &lines, "en"),
        "use a match\n\nChange only the excerpt @a.rs:10-24 (src/a.rs, lines 10-24) and leave everything outside it as it is."
    );
}

#[test]
fn fixing_sends_the_diagnostics_of_the_lines() {
    let at = |line: u64, message: &str| json!({ "range": { "start": { "line": line, "character": 0 }, "end": { "line": line, "character": 1 } }, "message": message, "source": "ts", "code": 2304 });
    let all = [
        at(1, "Cannot find name 'x'."),
        at(9, "far"),
        json!({ "range": { "start": { "line": 2 }, "end": { "line": 2 } }, "message": "bare" }),
    ];
    let found = diagnostics_on_lines(&all, 2, 3);
    assert_eq!(found.len(), 2);
    assert_eq!(
        fix_instruction(&found, "pt"),
        "Corrija o que o servidor de linguagem aponta neste trecho:\n- linha 2: Cannot find name 'x'. (ts 2304)\n- linha 3: bare"
    );
    assert!(diagnostics_on_lines(&all, 4, 9).iter().all(|diagnostic| diagnostic["message"] == "far"));
}
