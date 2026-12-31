use std::ops::Range;

use super::{
    Change, bindings, comment_marks, duplicate_lines, expanded_selection, language, move_lines, next_occurrence, occurrences,
    parse, toggle_comment, word_at,
};

fn marked(source: &str) -> (String, Vec<Range<usize>>) {
    let (mut text, mut selections, mut open) = (String::new(), Vec::new(), None);
    for c in source.chars() {
        match c {
            '^' => selections.push(text.len()..text.len()),
            '|' => match open.take() {
                Some(start) => selections.push(start..text.len()),
                None => open = Some(text.len()),
            },
            c => text.push(c),
        }
    }
    (text, selections)
}

fn change(source: &str) -> Change {
    let (text, selections) = marked(source);
    Change { text, selections }
}

#[test]
fn comments_at_the_smallest_indent_and_back() {
    let (text, selections) = marked("|  if a {\n\n      b();\n  }|\n");
    let commented = toggle_comment(&text, &selections, ("//", ""));
    assert_eq!(commented.text, "  // if a {\n\n  //     b();\n  // }\n");
    assert_eq!(toggle_comment(&commented.text, &commented.selections, ("//", "")).text, text);
    let (text, selections) = marked("\tx = ^1\n");
    assert_eq!(toggle_comment(&text, &selections, ("#", "")), change("\t# x = ^1\n"));
    assert_eq!(toggle_comment("\t#x = 1\n", &[3..3], ("#", "")).text, "\tx = 1\n");
}

#[test]
fn comments_mixed_crlf_and_blocks() {
    let (text, selections) = marked("|// a\r\nb|\r\nc\r\n");
    assert_eq!(toggle_comment(&text, &selections, ("//", "")).text, "// // a\r\n// b\r\nc\r\n");
    let css = toggle_comment("a {}\r\n  b {}", &[0..13], ("/*", "*/"));
    assert_eq!(css.text, "/* a {} */\r\n/*   b {} */");
    assert_eq!(toggle_comment(&css.text, &css.selections, ("/*", "*/")).text, "a {}\r\n  b {}");
    assert_eq!(toggle_comment("", &[0..0], ("<!--", "-->")).text, "<!--  -->");
    assert_eq!(toggle_comment("a\nb\n", &[0..2], ("--", "")).text, "-- a\nb\n");
    assert_eq!(comment_marks("a.RS"), Some(("//", "")));
    assert_eq!(comment_marks("q.sql"), Some(("--", "")));
    assert_eq!(comment_marks("Dockerfile"), Some(("#", "")));
    assert_eq!(comment_marks("a.bin"), None);
}

#[test]
fn moves_lines_and_stops_at_the_ends() {
    let (text, selections) = marked("one\nt^wo\nthree");
    assert_eq!(move_lines(&text, &selections, false), Some(change("t^wo\none\nthree")));
    assert_eq!(move_lines(&text, &selections, true), Some(change("one\nthree\nt^wo")));
    assert_eq!(move_lines("one\ntwo", &[0..0], false), None);
    assert_eq!(move_lines("one\ntwo", &[5..5], true), None);
    assert_eq!(move_lines("one\ntwo\n", &[5..5], true), None);
    let (text, selections) = marked("|a\r\nb\r\n|c\r\n");
    assert_eq!(move_lines(&text, &selections, true), Some(change("c\r\n|a\r\nb\r\n|")));
    let (text, selections) = marked("a\n^b\nc\n^d\n");
    assert_eq!(move_lines(&text, &selections, false), Some(change("^b\na\n^d\nc\n")));
}

#[test]
fn duplicates_lines() {
    let (text, selections) = marked("a\nb^b");
    assert_eq!(duplicate_lines(&text, &selections, true), change("a\nbb\nb^b"));
    assert_eq!(duplicate_lines(&text, &selections, false), change("a\nb^b\nbb"));
    let (text, selections) = marked("|a\r\nb\r\n|c\r\n");
    assert_eq!(duplicate_lines(&text, &selections, true), change("a\r\nb\r\n|a\r\nb\r\n|c\r\n"));
    assert_eq!(duplicate_lines(&text, &selections, false), change("|a\r\nb\r\n|a\r\nb\r\nc\r\n"));
    let (text, selections) = marked("^a\nb\n^c\n");
    assert_eq!(duplicate_lines(&text, &selections, true), change("a\n^a\nb\nc\n^c\n"));
}

#[test]
fn next_occurrence_goes_around() {
    let text = "ab abc ab ab_ ab";
    assert_eq!(word_at(text, 2), Some(0..2));
    assert_eq!(word_at("a  b", 2), None);
    let words = occurrences(text, "ab", true);
    assert_eq!(words, [0..2, 7..9, 14..16]);
    assert_eq!(occurrences(text, "ab", false).len(), 5);
    assert_eq!(next_occurrence(&words, &[7..9], 9), Some(14..16));
    assert_eq!(next_occurrence(&words, &[7..9, 14..16], 16), Some(0..2));
    assert_eq!(next_occurrence(&words, &words, 16), None);
}

fn steps(name: &str, source: &str, count: usize) -> Vec<String> {
    let (text, selections) = marked(source);
    let tree = language(name).and_then(|language| parse(language, &text));
    let mut selection = selections[0].clone();
    (0..count)
        .map_while(|_| {
            selection = expanded_selection(&text, tree.as_ref(), &selection)?;
            Some(text[selection.clone()].to_owned())
        })
        .collect()
}

#[test]
fn expands_along_the_syntax_tree() {
    let rust = "fn main() {\n    let x = add(on^e, 2);\n}\n";
    assert_eq!(
        steps("a.rs", rust, 6),
        [
            "one",
            "(one, 2)",
            "add(one, 2)",
            "let x = add(one, 2);",
            "{\n    let x = add(one, 2);\n}",
            rust.replace('^', "").trim_end()
        ]
    );
    let ts = "const a = { b: [fi^rst, 2] };";
    assert_eq!(steps("a.ts", ts, 5), ["first", "[first, 2]", "b: [first, 2]", "{ b: [first, 2] }", "a = { b: [first, 2] }"]);
}

#[test]
fn expands_without_a_grammar() {
    let text = "a:\n  b:\n    c d^d\n    e\nf\n";
    assert_eq!(
        steps("a.yaml", text, 9),
        ["dd", "c dd", "c dd\n    e", "b:\n    c dd\n    e", "a:\n  b:\n    c dd\n    e", "a:\n  b:\n    c dd\n    e\nf\n"]
    );
}

#[test]
fn the_bindings_parse() {
    assert_eq!(bindings().len(), 11);
}

#[test]
fn editor_shortcuts_apply_and_undo_line_and_selection_edits() {
    use std::time::Duration;

    use gpui_kit::{AppContext as _, Keystroke, WindowOptions, platform};

    use super::super::{DocumentRef, Files};

    let original = "one\nfoo\nfoo\n";
    let replay_answers = serde_json::json!({"answers": {"fileRead": {"size": 12, "mtimeMs": 1, "binary": false, "truncated": false, "text": original}}});
    let path = "/nowhere/a.ts".to_owned();
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        crate::design::theme::Theme::default().install(cx);
        let (bridge, _) = crate::host::bridge::Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| crate::host::model::Model::new(bridge, inbound, cx));
        super::super::init(cx);
        let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Files::new(model.clone(), window, cx))
        })
        .unwrap();
        cx.spawn(async move |cx| {
            let executor = cx.background_executor().clone();
            let pause = || executor.timer(Duration::from_millis(100));
            let draw = |cx: &mut gpui_kit::AsyncApp| {
                cx.update(|cx| {
                    let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
                })
            };
            let steps: [(Option<u32>, &str, &str); 12] = [
                (Some(1), "ctrl-/", "// one\nfoo\nfoo\n"),
                (None, "ctrl-z", original),
                (None, "alt-down", "foo\none\nfoo\n"),
                (None, "shift-alt-down", "foo\none\none\nfoo\n"),
                (None, "ctrl-z", "foo\none\nfoo\n"),
                (None, "ctrl-z", original),
                (Some(2), "ctrl-d ctrl-d x", "one\nx\nx\n"),
                (None, "ctrl-z", original),
                (Some(2), "ctrl-shift-l ctrl-/", "one\n// foo\n// foo\n"),
                (None, "ctrl-z", original),
                (Some(2), "shift-alt-right shift-alt-right shift-alt-left y", "one\ny\nfoo\n"),
                (None, "ctrl-z", original),
            ];
            for (line, keys, expected) in steps {
                if let Some(line) = line {
                    cx.update(|cx| {
                        super::super::open_document(
                            DocumentRef { path: path.clone(), line: Some(line), reveal: false },
                            &model,
                            cx,
                        )
                    });
                    pause().await;
                    draw(cx);
                    pause().await;
                }
                for key in keys.split(' ') {
                    cx.update(|cx| {
                        let key = Keystroke::parse(key).unwrap().with_simulated_ime();
                        window.update(cx, |_, window, cx| window.dispatch_keystroke(key, cx)).unwrap();
                    });
                    pause().await;
                    draw(cx);
                }
                cx.update(|cx| assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some(expected), "{keys}"));
            }
            done.send(()).unwrap();
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
    finished.try_recv().expect("the test ran to its end");
}
