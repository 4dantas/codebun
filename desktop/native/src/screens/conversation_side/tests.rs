use super::{
    ChatSide, Composer, Model, ModelEvent, Section, Theme, fenced, folder, has_source_view, previewable, select_section,
    tab_position,
};
use crate::host::bridge::Bridge;
use gpui_kit::{AppContext as _, WindowOptions, platform};
use serde_json::{Value, json};
use std::time::Duration;

#[test]
fn the_tab_strip_reveals_the_active_tab() {
    let strip = [Section::Changes, Section::Browser];
    assert_eq!(tab_position(Some(Section::Browser), &strip, 3, 0), Some(1));
    assert_eq!(tab_position(Some(Section::Preview), &strip, 3, 2), Some(4));
    assert_eq!(tab_position(Some(Section::Preview), &strip, 0, 0), None);
    assert_eq!(tab_position(Some(Section::Resources), &strip, 3, 0), None);
}

#[test]
fn asking_the_agent_from_the_editor_opens_that_file_beside_the_chat() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| model.store.snapshot = json!({"conversation": {"id": "first"}}));
        let (_, side) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
            cx.new(|cx| ChatSide::new(model.clone(), composer, window, cx))
        })
        .unwrap();
        model.update(cx, |_, cx| cx.emit(ModelEvent::Other("editor:file".into(), json!({"path": "/outside/a.rs", "line": 7}))));
        cx.spawn(async move |cx| {
            cx.update(|cx| {
                let side = side.read(cx);
                assert!(side.open && side.section == Some(Section::Preview));
                assert_eq!((side.items[side.active].path.as_str(), side.items[side.active].line), ("/outside/a.rs", Some(7)));
                cx.quit();
            })
        })
        .detach();
    });
}

#[test]
fn changing_projects_closes_the_image_panel_even_with_the_same_conversation_id() {
    use crate::host::store::Changed;

    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let set_workspace = |model: &mut Model, project, folder| {
            model.store.snapshot = json!({"conversation": {
                "id": "same", "workspace": {"id": project, "activeRootId": folder}
            }});
        };
        model.update(cx, |model, _| set_workspace(model, "first", "one"));
        let (_, side) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
            cx.new(|cx| ChatSide::new(model.clone(), composer, window, cx))
        })
        .unwrap();
        model.update(cx, |_, cx| cx.emit(ModelEvent::Other("editor:file".into(), json!({"path": "/clipboard/image.png"}))));
        cx.spawn(async move |cx| {
            let select_folder = |project, folder, cx: &mut gpui_kit::App| model.update(cx, |model, cx| {
                set_workspace(model, project, folder);
                cx.emit(ModelEvent::Changed(Changed { snapshot: true, ..Default::default() }));
            });
            cx.update(|cx| select_folder("first", "two", cx));
            cx.update(|cx| {
                assert!(side.read(cx).open && side.read(cx).items.len() == 1);
                select_folder("second", "two", cx);
            });
            cx.update(|cx| {
                let panel = side.read(cx);
                assert!(!panel.open && !panel.maximized && panel.items.is_empty());
                assert!(!cx.global::<super::PreviewState>().open);
                cx.quit();
            });
        })
        .detach();
    });
}

#[test]
fn closing_a_tab_selects_an_open_tab_or_leaves_the_panel_empty() {
    let available = [(Section::Preview, true), (Section::Changes, false), (Section::Browser, true)];
    assert!(select_section(Some(Section::Browser), &available) == Some(Section::Browser));
    assert!(select_section(Some(Section::Changes), &available) == Some(Section::Preview));
    assert!(select_section(Some(Section::Preview), &[(Section::Changes, false), (Section::Browser, false)]).is_none());
}

#[test]
fn rich_files_open_beside_the_chat_and_code_is_fenced() {
    assert!(previewable("/p/a.pdf") && previewable("/p/README.md") && previewable("/p/x.PNG"));
    assert!(previewable("/p/voz.wav") && previewable("/p/movie.mp4"));
    assert!(!has_source_view("/p/voz.wav") && !has_source_view("/p/movie.mp4"));
    assert!(!previewable("/p/a.rs"));
    assert_eq!(fenced("/p/a.rs", "x ``` y"), "````rs\nx ``` y\n````");
}

#[test]
fn the_header_names_the_folder_from_its_root_and_offers_code_where_it_differs() {
    assert_eq!(folder("/w/app/docs/a.md", &["/w/app", "/w"]), "app/docs");
    assert_eq!(folder("/w/app/a.md", &["/w/app/"]), "app");
    assert_eq!(folder("/tmp/x/a.md", &["/w/app"]), "/tmp/x");
    assert!(has_source_view("/p/README.md") && has_source_view("/p/a.html") && has_source_view("/p/t.csv"));
    assert!(!has_source_view("/p/a.pdf") && !has_source_view("/p/x.png") && !has_source_view("/p/a.rs"));
}
