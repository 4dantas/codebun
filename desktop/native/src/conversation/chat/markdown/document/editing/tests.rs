use std::sync::Mutex;

use core::prelude::rust_2024::test;
use gpui_kit::base::text::editor_host::parse_markdown;
use serde_json::json;

use super::*;
use crate::host::bridge::Bridge;

fn fields(source: &str) -> Vec<Field> {
    let collected = Arc::new(Mutex::new(Vec::new()));
    let sink = collected.clone();
    let parser = MarkdownExtensions::default().block_parser(move |node, context| {
        let mut fields = sink.lock().unwrap();
        match node {
            Node::Heading(_) | Node::Paragraph(_) => fields.push(Field::from_node(node, context).unwrap()),
            Node::Table(table) => {
                for cell in table.children.iter().filter_map(Node::children).flatten() {
                    fields.push(Field::from_node(cell, context).unwrap());
                }
            }
            _ => {}
        }
        None
    });
    parse_markdown(source, Arc::new(parser)).unwrap();
    Arc::try_unwrap(collected).ok().unwrap().into_inner().unwrap()
}

#[test]
fn edits_use_utf8_source_ranges_and_keep_markdown_delimiters() {
    let mut source = "## Olá ##\n\n- [ ] Olá\n- Olá\n\n| A | B |\n| --- | --- |\n| Olá | Olá |".to_owned();
    let fields = fields(&source);
    assert_eq!(fields.iter().map(|field| &source[field.range.clone()]).collect::<Vec<_>>(), ["Olá", "Olá", "Olá", "A", "B", "Olá", "Olá"]);
    for index in [6, 1, 0] {
        source.replace_range(fields[index].range.clone(), "Teste");
    }
    assert_eq!(source, "## Teste ##\n\n- [ ] Teste\n- Olá\n\n| A | B |\n| --- | --- |\n| Olá | Teste |");
}

#[test]
fn empty_headings_keep_the_space_after_the_marker() {
    let mut source = "##".to_owned();
    let title = fields(&source).pop().unwrap();
    source.replace_range(title.range.clone(), &title.replacement("Título"));
    assert_eq!(source, "## Título");
}

#[test]
fn empty_cells_accept_text_without_splitting_the_table() {
    let mut source = "| A | B | C |\n| --- | --- | --- |\n|| ||".to_owned();
    let cells = fields(&source);
    assert_eq!(cells.len(), 6);
    for field in cells[3..].iter().rev() {
        assert!(field.source.is_empty());
        source.insert_str(field.range.start, &field.replacement(r"a|b\|c"));
    }
    let updated = fields(&source);
    assert_eq!(updated.len(), 6, "{source}");
    assert!(updated[3..].iter().all(|field| field.source.as_ref() == r"a\|b\|c"), "{source}");
}

#[test]
fn moving_to_another_field_after_a_length_change_keeps_the_correct_target() {
    let source = "one\n\ntwo\n\ntwo";
    let mut target = fields(source).pop().unwrap();
    let current = "edição longa\n\ntwo\n\ntwo";
    assert!(target.rebase(source, current));
    assert_eq!(target.range.start, current.rfind("two").unwrap());
    assert!(!target.rebase(current, "edição longa\n\ntwo\n\nchanged"));
}

#[test]
fn preview_updates_the_editor_and_respects_read_only_files() {
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(json!({}), Vec::new(), std::time::Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let source = "# Texto\n\n- [ ] Texto";
        let (window, document) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let editor = cx.new(|cx| EditorState::new(window, cx).default_value(source));
            MarkdownDocument::open("teste.md", editor, &model, cx)
        }).unwrap();
        cx.spawn(async move |cx| {
            cx.update(|cx| window.update(cx, |_, window, cx| {
                document.update(cx, |document, cx| {
                    let rendered = document.body.read(cx).rendered_text();
                    let target = fields(source).pop().unwrap();
                    let cursor = Point::default()..Point::default();
                    document.editor.update(cx, |editor, cx| editor.set_readonly(true, cx));
                    document.edit_field(target.clone(), (&rendered, cursor.clone()), window, cx);
                    assert!(document.active.is_none());
                    document.toggle_task(11..14, true, window, cx);
                    assert_eq!(document.editor.read(cx).value().as_ref(), source);
                    document.editor.update(cx, |editor, cx| editor.set_readonly(false, cx));
                    document.edit_field(target, (&rendered, cursor), window, cx);
                    document.active.as_ref().unwrap().input.update(cx, |input, cx| input.replace_all("Ação", window, cx));
                });
            }).unwrap());
            cx.update(|cx| {
                let editor = &document.read(cx).editor;
                done.send(editor.read(cx).value().to_string()).unwrap();
                cx.quit();
            });
        }).detach();
    });
    assert_eq!(finished.try_recv().unwrap(), "# Texto\n\n- [ ] Ação");
}

#[test]
fn a_line_break_tag_in_a_cell_is_shown_as_a_break_but_not_inside_code() {
    assert_eq!(breaks_outside_code("a<br>b<br/>c"), "a\\\nb\\\nc");
    assert_eq!(breaks_outside_code("299<br>"), "299");
    assert_eq!(breaks_outside_code("`<br>` a"), "`<br>` a");
    assert_eq!(breaks_outside_code("``a ` <br>`` b<br>c"), "``a ` <br>`` b\\\nc");
    assert_eq!(breaks_outside_code("a ` b<br>c"), "a ` b\\\nc");
}

#[test]
fn enter_ends_the_edit_of_a_cell_and_shift_enter_breaks_the_line() {
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(json!({}), Vec::new(), std::time::Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let source = "| A |\n| --- |\n| 2 |";
        let (window, document) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let editor = cx.new(|cx| EditorState::new(window, cx).default_value(source));
            MarkdownDocument::open("teste.md", editor, &model, cx)
        }).unwrap();
        cx.spawn(async move |cx| {
            let press = |keystroke: &'static str, cx: &mut gpui_kit::AsyncApp| {
                cx.update(|cx| window.update(cx, |_, window, cx| {
                    window.draw(cx).clear(cx);
                    window.dispatch_keystroke(gpui_kit::Keystroke::parse(keystroke).unwrap(), cx);
                }).unwrap());
            };
            cx.update(|cx| window.update(cx, |_, window, cx| {
                document.update(cx, |document, cx| {
                    let rendered = document.body.read(cx).rendered_text();
                    let cell = fields(source).pop().unwrap();
                    document.edit_field(cell, (&rendered, Point::default()..Point::default()), window, cx);
                    let input = document.active.as_ref().unwrap().input.clone();
                    input.update(cx, |input, cx| input.replace_all("99", window, cx));
                });
            }).unwrap());
            press("shift-enter", cx);
            let after_shift_enter = cx.update(|cx| document.read(cx).active.is_some());
            press("enter", cx);
            cx.update(|cx| {
                let document = document.read(cx);
                done.send((after_shift_enter, document.active.is_some(), document.editor.read(cx).value().to_string())).unwrap();
                cx.quit();
            });
        }).detach();
    });
    let (is_editing_after_shift_enter, is_editing_after_enter, text) = finished.try_recv().unwrap();
    assert!(is_editing_after_shift_enter);
    assert!(!is_editing_after_enter);
    assert_eq!(text.matches("<br>").count(), 1, "{text}");
}
