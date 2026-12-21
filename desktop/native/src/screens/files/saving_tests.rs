use std::time::Duration;

use gpui_kit::{AppContext as _, WindowOptions, platform};
use serde_json::json;

use super::{Files, editor::replace_keeping_view, storage::{Base, Draft, Storage}, trash::Trash};
use crate::{design::theme::Theme, host::{bridge::Bridge, model::Model}};

#[test]
fn save_as_opens_the_copy_refreshes_the_explorer_and_keeps_the_original_draft() {
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        super::init(cx);
        let source = "/nowhere/copy-source.txt";
        let copy = "/nowhere/copy-destination.txt";
        let state = json!({"answers":{
            "fileRead":{"size":4,"mtimeMs":1,"binary":false,"truncated":false,"text":"disk","format":{"encoding":"latin1","bom":true}},
            "fileSaveAs":{"path":copy,"mtimeMs":2}
        }});
        let (bridge, _) = Bridge::replay(state, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Files::new(model, window, cx))
        }).unwrap();
        window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![source.into()], false, window, cx))).unwrap();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(100)).await;
            cx.update(|cx| window.update(cx, |_, window, cx| {
                let tab = files.read(cx).tabs[source].clone();
                let editor = tab.read(cx).editor_state().unwrap();
                replace_keeping_view(&editor, "edição".into(), window, cx);
            }).unwrap());
            cx.background_executor().timer(Duration::from_millis(400)).await;
            cx.update(|cx| window.update(cx, |_, window, cx| {
                files.update(cx, |files, _| files.last_disk_refresh = None);
                let tab = files.read(cx).tabs[source].clone();
                tab.update(cx, |tab, cx| tab.write_copy("copy-destination.txt".into(), window, cx));
            }).unwrap());
            cx.background_executor().timer(Duration::from_millis(100)).await;
            cx.update(|cx| {
                let files = files.read(cx);
                let outcome = (
                    files.panes.active_tab() == Some(copy),
                    files.last_disk_refresh.is_some(),
                    files.dirty.contains(source),
                    files.storage.read_draft(source).map(|draft| draft.text),
                );
                let _ = files.storage.discard_draft(source);
                done.send(outcome).unwrap();
                cx.quit();
            });
        }).detach();
    });
    assert_eq!(finished.try_recv().unwrap(), (true, true, true, Some("edição".into())));
}

#[test]
fn trash_requires_discard_to_remove_an_unloaded_draft() {
    let directory = std::env::temp_dir().join(format!("codebun-trash-drafts-{}", std::process::id()));
    let storage = Storage::at(directory.clone());
    let folder = "/project/folder".to_owned();
    let path = "/project/folder/text.txt";
    storage.write_draft(&Draft::new(path, "unsaved".into(), Base { text: "disk".into(), mtime_ms: 1., format: None })).unwrap();
    let (done, finished) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        super::init(cx);
        let (bridge, _) = Bridge::replay(json!({"answers":{"fileTrash":null}}), Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Files::new(model, window, cx))
        }).unwrap();
        window.update(cx, |_, window, cx| files.update(cx, |files, cx| {
            files.storage = storage.clone();
            files.trash = Some(Trash { paths: vec![folder.clone()], ..Trash::default() });
            assert_eq!(files.unsaved_for_trash(&[folder]), [path]);
            files.run_trash(true, window, cx);
            assert!(files.trash.as_ref().unwrap().error.is_some());
            assert!(storage.read_draft(path).is_some());
            files.run_trash(false, window, cx);
        })).unwrap();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(100)).await;
            done.send(storage.read_draft(path).is_none()).unwrap();
            cx.update(|cx| cx.quit());
        }).detach();
    });
    assert!(finished.try_recv().unwrap());
    std::fs::remove_dir_all(directory).unwrap();
}
