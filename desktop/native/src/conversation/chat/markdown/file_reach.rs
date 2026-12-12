use std::collections::HashSet;

use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::chat::links::{parse_file_link, sources};
use crate::host::model::Model;

#[derive(Default)]
struct FileLinkReach {
    asked: HashSet<String>,
    unreachable: HashSet<String>,
}

impl Global for FileLinkReach {}

pub(super) fn leads_nowhere(url: &str, cx: &App) -> bool {
    let Some(reach) = cx.try_global::<FileLinkReach>() else { return false };
    parse_file_link(url).is_some_and(|file| reach.unreachable.contains(&file.path))
}

pub(super) fn ask_where_file_links_lead(text: &str, model: &Entity<Model>, cx: &mut App) {
    let reach = cx.default_global::<FileLinkReach>();
    let paths: Vec<String> = sources(text)
        .into_iter()
        .filter_map(|source| parse_file_link(&source.href))
        .map(|file| file.path)
        .filter(|path| reach.asked.insert(path.clone()))
        .collect();
    if paths.is_empty() {
        return;
    }
    let store = &model.read(cx).store;
    let root = store.snapshot.pointer("/conversation/workspace/activeRootId").and_then(Value::as_str).map(str::to_owned);
    let answers: Vec<_> = paths
        .iter()
        .map(|path| {
            let mut input = json!({ "path": path });
            if let Some(root) = &root {
                input["rootId"] = root.as_str().into();
            }
            model.read(cx).call("fileResolve", input, cx)
        })
        .collect();
    cx.spawn(async move |cx| {
        let mut unreachable = Vec::new();
        for (path, answer) in paths.into_iter().zip(answers) {
            if answer.await.is_ok_and(|found| !found.is_object()) {
                unreachable.push(path);
            }
        }
        if unreachable.is_empty() {
            return;
        }
        let _ = cx.update(|cx| record_unreachable(unreachable, cx));
    })
    .detach();
}

pub(super) fn record_unreachable(paths: Vec<String>, cx: &mut App) {
    cx.default_global::<FileLinkReach>().unreachable.extend(paths);
    cx.refresh_windows();
}

pub(crate) fn reachable_sources(text: &str, cx: &App) -> Vec<crate::conversation::chat::links::Source> {
    sources(text).into_iter().filter(|source| !leads_nowhere(&source.href, cx)).collect()
}
