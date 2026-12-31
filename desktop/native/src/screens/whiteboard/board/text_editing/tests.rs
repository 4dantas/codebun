use crate::screens::whiteboard::scene::SvgOptions;
use gpui_kit::{
    App, AppContext as _, Entity, EntityInputHandler as _, Focusable as _, Keystroke, MouseButton, MouseDownEvent, MouseUpEvent, Pixels, PlatformInput, Point,
    Window, WindowOptions, platform, point, px,
};
use serde_json::json;

use super::{Board, Target};
use crate::design::theme::Theme;
use crate::screens::whiteboard::geometry::{Handle, center, rotate};
use crate::screens::whiteboard::scene::{Scene, bounds, num, text};
use crate::screens::whiteboard::text_layout::original_text;

const CAPTION: &str = "login, aprova ou reprova algo e faz comentários";

fn with_board(test: impl FnOnce(Entity<Board>, &mut Window, &mut App) + 'static) {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (handle, board) =
            gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| cx.new(|cx| Board::new(Scene::empty(), None, "pt".into(), cx))).unwrap();
        handle
            .update(cx, |_, window, cx| {
                window.draw(cx).clear(cx);
                test(board, window, cx);
            })
            .unwrap();
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

fn click(position: Point<Pixels>, count: usize, window: &mut Window, cx: &mut App) {
    let button = MouseButton::Left;
    window.dispatch_event(PlatformInput::MouseDown(MouseDownEvent { button, position, click_count: count, ..Default::default() }), cx);
    window.dispatch_event(PlatformInput::MouseUp(MouseUpEvent { button, position, click_count: count, ..Default::default() }), cx);
}

#[test]
fn double_click_types_on_the_shape_and_commits_one_undo_step() {
    with_board(|board, window, cx| {
        let owner = board.update(cx, |board, _| {
            board.fitted = true;
            board.origin = (10., 20.);
            board.zoom = 1.5;
            let owner = board.scene.add("rectangle", 150., 120., "#000");
            board.scene.stretch_to_pointer(owner, 310., 260.);
            owner
        });
        let position = board.read(cx).bounds.origin + point(px(330.), px(255.));
        click(position, 2, window, cx);
        window.draw(cx).clear(cx);
        let input = board.read(cx).typing.as_ref().unwrap().field.clone();
        assert!(input.focus_handle(cx).is_focused(window));
        assert_eq!(center(board.read(cx).typing.as_ref().unwrap().draft.label()), (230., 190.));
        input.update(cx, |input, cx| input.replace_text_in_range(None, CAPTION, window, cx));
        window.draw(cx).clear(cx);
        window.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
        window.dispatch_keystroke(Keystroke::parse("x").unwrap(), cx);
        assert_eq!(input.read(cx).value().as_ref(), format!("{CAPTION}\nx"));
        window.dispatch_keystroke(Keystroke::parse("ctrl-enter").unwrap(), cx);
        board.update(cx, |board, cx| {
            assert!(board.typing.is_none());
            let label = board.scene.bound_text(owner).unwrap();
            let element = &board.scene.elements[label];
            assert_eq!(original_text(element), format!("{CAPTION}\nx"));
            assert!(text(element, "text").lines().count() > 2);
            assert_eq!(center(element), center(&board.scene.elements[owner]));
            assert_eq!(board.history.len(), 1);
            board.undo(cx);
            assert!(board.scene.bound_text(owner).is_none());
        });
    });
}

#[test]
fn entering_a_label_selects_the_original_and_clicking_inside_keeps_the_focus() {
    with_board(|board, window, cx| {
        board.update(cx, |board, cx| {
            let owner = board.scene.add("rectangle", 180., 100., "#000");
            board.scene.stretch_to_pointer(owner, 380., 300.);
            board.scene.add_bound_text(owner, CAPTION, &board.style);
            board.selection = board.scene.indexes_moving_with(owner);
            board.focus.focus(window, cx);
        });
        window.draw(cx).clear(cx);
        window.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
        window.draw(cx).clear(cx);
        let typing = board.read(cx).typing.as_ref().unwrap();
        assert_eq!(typing.field.read(cx).selected_value().as_ref(), CAPTION);
        let label = bounds(typing.draft.label());
        let (left, top) = board.read(cx).to_screen(label.x, label.y);
        let position = board.read(cx).bounds.origin + point(px(left + 1.), px(top + 2.));
        click(position, 1, window, cx);
        let field = &board.read(cx).typing.as_ref().unwrap().field;
        assert_eq!(field.read(cx).selected_range(), 0..0);
        assert!(field.focus_handle(cx).is_focused(window));
        window.dispatch_keystroke(Keystroke::parse("escape").unwrap(), cx);
        assert!(board.read(cx).typing.is_none());
        assert!(board.read(cx).history.is_empty());
    });
}

#[test]
fn free_text_and_rotated_labels_match_their_saved_layout() {
    with_board(|board, _, cx| {
        board.update(cx, |board, _| {
            let owner = board.scene.add("ellipse", 0., 0., "#000");
            board.scene.stretch_to_pointer(owner, 200., 100.);
            board.scene.elements[owner]["angle"] = json!(0.7);
            let inside = Target::Inside(board.scene.elements[owner]["id"].as_str().unwrap().into());
            for target in [Target::Free((50., 80.)), inside] {
                let draft = target.draft(&board.scene, CAPTION, &board.style).unwrap();
                let preview = draft.label();
                let before = bounds(preview);
                let start = rotate((before.x, before.y), center(preview), num(preview, "angle"));
                assert_eq!(draft.offset_at(start), 0);
                assert!(text(preview, "text").contains('\n'));
                let index = board.save_label(&target, CAPTION).unwrap();
                let saved = &board.scene.elements[index];
                assert_eq!(text(saved, "text"), text(preview, "text"));
                assert_eq!(bounds(saved), before);
                assert_eq!(num(saved, "angle"), num(preview, "angle"));
            }
        });
    });
}

#[test]
fn typing_updates_the_visible_draft_without_mutating_the_saved_scene() {
    with_board(|board, window, cx| {
        board.update(cx, |board, cx| {
            let owner = board.scene.add("rectangle", 40., 40., "#1e1e1e");
            board.scene.stretch_to_pointer(owner, 240., 160.);
            board.scene.add_bound_text(owner, "Cliente", &board.style);
            board.begin_text_edit_at((140., 100.), window, cx);
        });
        window.draw(cx).clear(cx);
        let input = board.read(cx).typing.as_ref().unwrap().field.clone();
        input.update(cx, |input, cx| input.replace_text_in_range(None, CAPTION, window, cx));
        window.defer(cx, move |window, cx| {
            window.draw(cx).clear(cx);
            board.update(cx, |board, cx| {
                let draft = &board.typing.as_ref().unwrap().draft;
                assert_eq!(draft.hidden, vec![1]);
                assert_eq!(original_text(&board.scene.elements[1]), "Cliente");
                assert_eq!(original_text(draft.label()), CAPTION);
                let view = crate::screens::whiteboard::scene::Area { x: 0., y: 0., width: 280., height: 200. };
                let preview = draft.scene.to_svg(view, SvgOptions { width: 420., height: 300., dark: true, background: "none" });
                board.commit_text(cx);
                let saved = board.scene.to_svg_where(
                    view,
                    SvgOptions { width: 420., height: 300., dark: true, background: "none" },
                    |index| index == 1,
                );
                assert_eq!(preview, saved);
                board.undo(cx);
                assert!(board.typing.is_none());
                assert_eq!(original_text(&board.scene.elements[1]), "Cliente");
            });
        });
    });
}

#[test]
fn arrow_shaft_leaves_the_same_gap_in_the_draft_and_the_saved_drawing() {
    use crate::design::raster::{render, tree};
    use crate::screens::whiteboard::scene::Area;
    with_board(|board, _, cx| {
        board.update(cx, |board, _| {
            let arrow = board.scene.add("arrow", 20., 90., "#1e1e1e");
            board.scene.stretch_to_pointer(arrow, 360., 90.);
            let target = Target::Inside(board.scene.elements[arrow]["id"].as_str().unwrap().into());
            let draft = target.draft(&board.scene, CAPTION, &board.style).unwrap();
            assert_eq!(draft.hidden, vec![arrow]);
            let label = board.save_label(&target, CAPTION).unwrap();
            let view = Area { x: 0., y: 0., width: 380., height: 180. };
            let preview = draft.scene.to_svg(view, SvgOptions { width: 380., height: 180., dark: true, background: "none" });
            let saved = board.scene.to_svg(view, SvgOptions { width: 380., height: 180., dark: true, background: "none" });
            assert_eq!(preview, saved);
            let shaft = board.scene.to_svg_where(
                view,
                SvgOptions { width: 380., height: 180., dark: true, background: "none" },
                |index| index != label,
            );
            let (pixels, _) = render(&tree(&shaft).unwrap(), 1., [0, 0, 0, 0]).unwrap();
            assert!(pixels.rgba.chunks_exact(4).any(|pixel| pixel[3] > 0));
            let row = &pixels.rgba[90 * 380 * 4..91 * 380 * 4];
            assert!(row[140 * 4..240 * 4].chunks_exact(4).all(|pixel| pixel[3] == 0));
        });
    });
}

#[test]
fn dragging_the_side_of_one_line_wraps_without_scaling_and_undo_restores_the_width() {
    use gpui_kit::MouseMoveEvent;
    with_board(|board, window, cx| {
        board.update(cx, |board, cx| {
            let label = board.scene.add_text(100., 100., "Texto antes de ajustar", "#000");
            board.selection = vec![label];
            let before = board.scene.elements[label].clone();
            let (_, handles) = board.handles();
            let (_, side) = handles.iter().find(|(handle, _)| *handle == Handle::Right).unwrap();
            let position = board.bounds.origin + point(px(side.0 as f32), px(side.1 as f32));
            board.down(&MouseDownEvent { button: MouseButton::Left, position, click_count: 1, ..Default::default() }, window, cx);
            let position = board.bounds.origin + point(px(190.), px(side.1 as f32));
            board.moved(&MouseMoveEvent { position, pressed_button: Some(MouseButton::Left), ..Default::default() }, cx);
            board.up(cx);
            let element = &board.scene.elements[label];
            assert_eq!(element["fontSize"], before["fontSize"]);
            assert!(text(element, "text").contains('\n'));
            assert_eq!(num(element, "width"), 90.);
            board.undo(cx);
            assert_eq!(board.scene.elements[label], before);
        });
    });
}
