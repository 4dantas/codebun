use super::{chosen_path, write_atomic};

#[test]
fn a_failing_file_dialog_is_reported_and_cancelling_stays_silent() {
    let failed: Result<Result<Option<std::path::PathBuf>, &str>, ()> = Ok(Err("no portal"));
    assert_eq!(chosen_path(failed), Err("no portal".to_owned()));
    assert_eq!(chosen_path::<&str, ()>(Ok(Ok(None))), Ok(None));
    assert_eq!(chosen_path::<&str, ()>(Err(())), Ok(None));
}

#[test]
fn attaching_emits_only_one_png_for_the_originating_conversation() {
    use super::*;
    use crate::host::bridge::Bridge;
    use std::{cell::RefCell, rc::Rc};
    gpui_kit::platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        let image = json!({"kind":"file","id":"drawing","name":"board.png","path":"/clipboard/board.png"});
        let (bridge, _) = Bridge::replay(json!({"answers":{"attachBytes":image}}), Vec::new(), std::time::Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let deliveries = Rc::new(RefCell::new(Vec::new()));
        let recorded = deliveries.clone();
        cx.subscribe(&model, move |_, event: &ModelEvent, _| {
            if let ModelEvent::Other(name, payload) = event
                && name == "agent:attachments"
            {
                recorded.borrow_mut().push(payload.clone());
            }
        })
        .detach();
        let attached = attach_to_draft(&model, "first".into(), vec![1], cx);
        model.update(cx, |model, _| model.store.snapshot = json!({"conversation":{"id":"second"}}));
        cx.spawn(async move |cx| {
            assert_eq!(attached.await.unwrap(), "drawing");
            let mut expected = image;
            expected["source"] = json!("whiteboard");
            assert_eq!(*deliveries.borrow(), [json!({"conversationId":"first","attachments":[expected]})]);
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
}

#[test]
fn the_drawing_can_be_attached_again_after_removal_or_an_edit() {
    use super::*;
    use crate::host::bridge::Bridge;
    gpui_kit::platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), std::time::Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| model.store.snapshot = json!({"conversation":{"id":"first"}}));
        let whiteboard = board(&model, cx);
        whiteboard.update(cx, |whiteboard, cx| {
            whiteboard.board.update(cx, |board, _| {
                board.scene.add("rectangle", 0., 0., "#000");
            });
            assert!(whiteboard.can_attach(cx));
            whiteboard.attached = Some(DraftedDrawing { id: "drawing".into(), revision: 0 });
            assert!(!whiteboard.can_attach(cx));
        });
        forget_sent_attachments(&model, |id, _| id == "drawing", cx);
        assert!(whiteboard.read(cx).status_label(cx).is_some());
        forget_sent_attachments(&model, |_, _| false, cx);
        assert!(whiteboard.read(cx).status_label(cx).is_none());
        whiteboard.update(cx, |whiteboard, cx| {
            assert!(whiteboard.can_attach(cx));
            whiteboard.attached = Some(DraftedDrawing { id: "next".into(), revision: 0 });
            whiteboard.board.update(cx, |board, cx| {
                board.scene.add("ellipse", 20., 20., "#000");
                board.changed(cx);
            });
            assert!(whiteboard.can_attach(cx));
            assert!(whiteboard.status_label(cx).is_none());
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn switching_conversations_restores_only_their_own_drawing() {
    use super::*;
    use crate::host::bridge::Bridge;
    gpui_kit::platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), std::time::Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| model.store.snapshot = json!({"conversation":{"id":"first"}}));
        let whiteboard = board(&model, cx);
        whiteboard.update(cx, |whiteboard, cx| {
            whiteboard.board.update(cx, |drawing, _| {
                drawing.scene.add("rectangle", 0., 0., "#000");
            });
            whiteboard.attaching.insert("first".into());
            whiteboard.select_conversation("second".into(), cx);
            assert!(whiteboard.board.read(cx).scene().elements.is_empty());
            whiteboard.board.update(cx, |drawing, _| {
                drawing.scene.add("ellipse", 0., 0., "#000");
            });
            assert!(whiteboard.can_attach(cx));
            whiteboard.select_conversation("first".into(), cx);
            assert_eq!(whiteboard.board.read(cx).scene().elements[0]["type"], "rectangle");
            assert!(!whiteboard.can_attach(cx));
            whiteboard.select_conversation("second".into(), cx);
            assert_eq!(whiteboard.board.read(cx).scene().elements[0]["type"], "ellipse");
        });
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn saving_replaces_the_drawing_only_when_the_write_succeeds() {
    let dir = std::env::temp_dir().join(format!("codebun-wb-{}", std::process::id()));
    std::fs::create_dir_all(dir.join("taken.excalidraw")).unwrap();
    let file = dir.join("a.excalidraw");
    write_atomic(&file, "one").unwrap();
    write_atomic(&file, "two").unwrap();
    assert_eq!(std::fs::read_to_string(&file).unwrap(), "two");
    assert!(write_atomic(&dir.join("taken.excalidraw"), "x").is_err());
    assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "no temporary is left");
    std::fs::remove_dir_all(dir).unwrap();
}
