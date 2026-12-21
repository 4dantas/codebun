use std::time::Duration;

use gpui_kit::{AppContext as _, platform};
use serde_json::json;

use super::canvas::indexes_changed_by_drag;
use super::persistence::conflicting_disk_version;
use super::{Board, BoardEvent, Drag, Tool};
use crate::host::bridge::Bridge;
use crate::host::model::Model;
use crate::screens::whiteboard::scene::Scene;

#[test]
fn drag_layer_includes_only_changed_or_new_element_indexes() {
    let before = [json!({"x": 1}), json!({"x": 2})];
    assert_eq!(indexes_changed_by_drag(&before, &[json!({"x": 1}), json!({"x": 3}), json!({"x": 4})]), vec![1, 2]);
}

#[test]
fn save_detects_a_conflict_only_if_disk_version_changed() {
    assert_eq!(conflicting_disk_version(10.5, Some(11.)), Some(11.));
    assert_eq!(conflicting_disk_version(10.5, Some(10.5)), None, "another failure");
    assert_eq!(conflicting_disk_version(10.5, None), None, "the file is gone or unreadable");
}

#[test]
fn undo_clears_drag_and_host_save_updates_board_version() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let bridge_answers = json!({"answers": {"fileSave": 42.5, "fileRead": {"mtimeMs": 7.0}}});
        let (bridge, _) = Bridge::replay(bridge_answers, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let board = cx.new(|cx| Board::new(Scene::empty(), Some("/nowhere.excalidraw".into()), "en".into(), cx));
        board.update(cx, |board, cx| {
            board.model = Some(model);
            board.remember();
            let index = board.scene.add("rectangle", 0., 0., "#000");
            board.drag = Some(Drag::Create(index));
            board.undo(cx);
            assert!(board.drag.is_none() && board.scene.elements.is_empty());
            board.up(cx);
            assert!(board.is_dirty());
        });
        let subscription = cx.subscribe(&board, |board, _: &BoardEvent, cx| assert!(!board.read(cx).is_dirty()));
        let saved = board.update(cx, |board, cx| board.save(cx));
        cx.spawn(async move |cx| {
            assert!(saved.await);
            board.update(cx, |board, _| assert!(!board.is_dirty() && board.mtime == 42.5));
            drop(subscription);
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
}

#[test]
fn read_only_board_uses_pan_without_marking_the_drawing_dirty() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "en".into(), cx));
        board.update(cx, |board, cx| {
            board.set_read_only(true, cx);
            assert!(board.read_only && board.tool == Tool::Hand && !board.is_dirty());
            board.set_read_only(false, cx);
            assert!(board.tool == Tool::Select);
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn eraser_gesture_groups_removals_for_undo_and_redo() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "en".into(), cx));
        board.update(cx, |board, cx| {
            for origin_x in [0., 200.] {
                let index = board.scene.add("rectangle", origin_x, 0., "#000");
                board.scene.stretch_to_pointer(index, origin_x + 100., 100.);
            }
            let live = |board: &Board| board.scene.live().count();
            let mut has_erased = false;
            board.erase_at((0., 50.), &mut has_erased, cx);
            board.erase_at((200., 50.), &mut has_erased, cx);
            assert!(has_erased && live(board) == 0 && board.history.len() == 1);
            board.undo(cx);
            assert_eq!(live(board), 2);
            board.redo(cx);
            assert!(live(board) == 0 && board.undone.is_empty() && board.history.len() == 1);
            board.undo(cx);
            board.changed(cx);
            assert!(board.undone.is_empty(), "a new edit forgets what was undone");
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn click_without_drawing_or_moving_keeps_board_clean() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "en".into(), cx));
        board.update(cx, |board, cx| {
            board.remember();
            let index = board.scene.add("rectangle", 0., 0., "#000");
            board.drag = Some(Drag::Create(index));
            board.up(cx);
            assert!(!board.is_dirty() && board.history.is_empty() && board.scene.elements.is_empty());
            let arrow = board.scene.add("arrow", 0., 0., "#000");
            board.scene.stretch_to_pointer(arrow, 50., 50.);
            board.remember();
            board.drag = Some(Drag::End { index: arrow, end: 1 });
            board.up(cx);
            assert!(!board.is_dirty() && board.history.is_empty());
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn excalidraw_shortcuts_select_drawing_tools() {
    assert_eq!(Tool::by_key("r"), Some(Tool::Rectangle));
    assert_eq!(Tool::by_key("7"), Some(Tool::Pen));
    assert_eq!(Tool::by_key("0"), Some(Tool::Eraser));
    assert_eq!(Tool::by_key("x"), None);
}

#[test]
fn spoken_drawings_apply_atomically_and_undo_as_a_single_edit() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "en".into(), cx));
        board.update(cx, |board, cx| {
            let request = json!([{"kind":"rectangle","width":140,"height":80,"label":"Cliente"},{"kind":"arrow","x":140,"y":40,"width":70,"height":0}]);
            let initial = board.revision;
            board.apply_spoken_drawing(request.clone(), initial, cx).unwrap();
            assert_eq!(board.scene.live().count(), 3);
            assert!(board.apply_spoken_drawing(request, initial, cx).is_err());
            let invalid = json!([{"kind":"ellipse","width":100,"height":50},{"kind":"unknown"}]);
            assert!(board.apply_spoken_drawing(invalid, board.revision, cx).is_err());
            assert_eq!(board.scene.live().count(), 3);
            assert!(board.apply_spoken_drawing(json!([]), board.revision, cx).is_err(), "an empty plan tells the user nothing was drawn");
            assert_eq!(board.scene.live().count(), 3);
            board.undo(cx);
            assert_eq!(board.scene.live().count(), 0);
            assert!(!board.is_presenting());
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn drawing_playback_advances_in_order_with_existing_elements_visible() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        cx.set_reduce_motion(false);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "pt".into(), cx));
        board.update(cx, |board, cx| {
            board.scene.add_text(0., 0., "Antes", "#000");
            let drawing = json!([{"kind":"rectangle","width":120,"height":70,"label":"Início"},{"kind":"arrow","width":50}]);
            board.apply_spoken_drawing(drawing, board.revision, cx).unwrap();
            assert_eq!(board.scene.live().count(), 4);
            for element_index in 1..5 {
                assert_eq!(board.playback.as_ref().unwrap().element_index, element_index);
                assert_eq!(board.advance_playback(cx), element_index < 4, "the cursor fades for one more step after the last shape");
            }
            assert!(!board.is_presenting());
            board.undo(cx);
            assert_eq!(board.scene.live().count(), 1);
            let long_drawing: Vec<_> = (0..100).map(|column| json!({"kind":"rectangle","x":column * 40,"width":30,"height":30})).collect();
            board.apply_spoken_drawing(json!(long_drawing), board.revision, cx).unwrap();
            let mut step_count = 0;
            while board.advance_playback(cx) {
                step_count += 1;
            }
            assert!(step_count <= 41, "a long drawing reveals several shapes per step to stay within the time budget");
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn reduced_motion_applies_the_whole_drawing_immediately() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        cx.set_reduce_motion(true);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "pt".into(), cx));
        board.update(cx, |board, cx| {
            let drawing = json!([{"kind":"rectangle","width":120,"height":70,"label":"Início"}]);
            board.apply_spoken_drawing(drawing, board.revision, cx).unwrap();
            assert_eq!(board.scene.live().count(), 2);
            assert!(!board.is_presenting());
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn shift_constrains_shapes_and_lines_without_changing_pen_strokes() {
    use super::gestures::constrain_drawing;

    let start = (50., 20.);
    for tool in [Tool::Rectangle, Tool::Ellipse, Tool::Diamond] {
        assert_eq!(constrain_drawing(tool, start, (20., 30.)), (20., 50.));
        assert_eq!(constrain_drawing(tool, start, (51., -10.)), (80., -10.));
    }
    let (end_x, end_y) = constrain_drawing(Tool::Arrow, start, (75., 42.));
    assert!(((end_x - start.0) - (end_y - start.1)).abs() < 1e-6);
    assert_eq!(constrain_drawing(Tool::Line, start, (90., 23.)).1, start.1);
    assert_eq!(constrain_drawing(Tool::Pen, start, (90., 23.)), (90., 23.));
}

#[test]
fn repeating_shapes_and_switching_tools_keep_previous_drawings_intact() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "pt".into(), cx));
        board.update(cx, |board, cx| {
            board.choose_tool(Tool::Rectangle, cx);
            board.toggle_repeated_drawing(cx);
            for should_repeat in [true, false] {
                board.remember();
                let index = board.scene.add("rectangle", 0., 0., "#000");
                board.scene.stretch_to_pointer(index, 60., 80.);
                board.selection = vec![index];
                board.drag = Some(Drag::Create(index));
                board.up(cx);
                assert_eq!(board.selection.is_empty(), should_repeat);
                assert_eq!(board.tool, if should_repeat { Tool::Rectangle } else { Tool::Select });
                if should_repeat {
                    board.toggle_repeated_drawing(cx);
                }
            }
            board.choose_tool(Tool::Pen, cx);
            board.set_style("strokeColor", json!("#1971c2"), cx);
            assert_eq!(board.scene.elements[1]["strokeColor"], "#000");
            assert_eq!(board.style["strokeColor"], "#1971c2");
            assert_eq!(board.history.len(), 2);
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn opacity_drag_is_one_history_entry_and_updates_bound_text() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let board = cx.new(|cx| Board::new(Scene::empty(), None, "pt".into(), cx));
        board.update(cx, |board, cx| {
            let shape = board.scene.add("rectangle", 0., 0., "#000");
            board.scene.stretch_to_pointer(shape, 120., 80.);
            let label = board.scene.add_bound_text(shape, "Teste", &board.style);
            board.selection = vec![shape];
            board.adjust_opacity(65., cx);
            board.adjust_opacity(39., cx);
            assert_eq!(board.history.len(), 1);
            assert_eq!(board.scene.elements[label]["opacity"], 39);
            board.undo(cx);
            assert_eq!(board.scene.elements[shape]["opacity"], 100);
            assert_eq!(board.scene.elements[label]["opacity"], 100);
            board.redo(cx);
            assert_eq!(board.scene.elements[shape]["opacity"], 39);
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn pen_taps_create_selectable_dots_and_short_strokes_keep_their_points() {
    let mut scene = Scene::empty();
    let dot = scene.add("freedraw", 20., 30., "#000");
    assert!(scene.finish_drawing(dot));
    assert_eq!(scene.hit(20., 30., 1.), Some(dot));
    let stroke = scene.add("freedraw", 0., 0., "#000");
    scene.stretch_to_pointer(stroke, 0.5, 1.);
    assert!(scene.finish_drawing(stroke));
    assert_eq!(scene.elements[stroke]["points"], json!([[0, 0], [0.5, 1.]]));
}
