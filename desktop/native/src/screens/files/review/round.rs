use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use gpui_kit::*;
use serde_json::{Value, json};

use super::patch::{PatchFile, parse_patch, reverse_apply};
use crate::host::model::{Model, ModelEvent};
use crate::screens::files::CurrentModel;
use crate::screens::files::editor::FileTab;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Kind {
    Changed,
    Created,
    Deleted,
    Binary,
}

#[derive(Clone)]
pub(super) struct RoundFile {
    pub(super) path: String,
    pub(super) relative_path: String,
    pub(super) kind: Kind,
    pub(super) base: Option<Arc<str>>,
    pub(super) version: u64,
    pub(super) is_latin1_origin: bool,
}

#[derive(Default)]
pub(super) struct Round {
    pub(super) key: String,
    pub(super) number: u64,
    pub(super) engine: String,
    pub(super) files: Vec<RoundFile>,
    pub(super) seen: HashSet<String>,
    pub(super) truncated: bool,
    next_version: u64,
    loading: u64,
}

impl Global for Round {}

impl RoundFile {
    pub(super) fn versioned_base(&self) -> Option<(Arc<str>, u64)> {
        Some((self.base.clone()?, self.version))
    }
}

impl Round {
    pub(super) fn file(&self, path: &str) -> Option<&RoundFile> {
        self.files.iter().find(|file| file.path == path)
    }

    pub(super) fn is_latin1_origin(&self, path: &str) -> bool {
        self.file(path).is_some_and(|file| file.is_latin1_origin)
    }

    pub(super) fn set_review_base(&mut self, path: &str, base: String) -> u64 {
        self.next_version += 1;
        let version = self.next_version;
        if let Some(file) = self.files.iter_mut().find(|file| file.path == path) {
            file.base = Some(base.into());
            file.version = version;
        }
        version
    }

    pub(super) fn title(&self, locale_code: &str, theme: &crate::design::theme::Theme) -> String {
        let agent = theme.agents.name(&self.engine);
        match locale_code {
            "pt" => format!("Rodada {} do {agent}", self.number),
            "es" => format!("Ronda {} de {agent}", self.number),
            "fr" => format!("Tour {} de {agent}", self.number),
            "de" => format!("Runde {} von {agent}", self.number),
            _ => format!("Round {} by {agent}", self.number),
        }
    }
}

#[derive(Default)]
pub(super) struct Tabs(pub(super) HashMap<String, WeakEntity<FileTab>>);

impl Global for Tabs {}

struct Watch {
    busy: bool,
    conversation: String,
    _subscription: Subscription,
}

impl Global for Watch {}

pub(super) fn locale(cx: &App) -> &'static str {
    match cx.try_global::<CurrentModel>() {
        Some(current) => current.0.read(cx).store.locale(),
        _ => "en",
    }
}

pub(in crate::screens::files) fn watch(model: &Entity<Model>, cx: &mut App) {
    cx.set_global(CurrentModel(model.clone()));
    if cx.has_global::<Watch>() {
        return;
    }
    cx.set_global(Round::default());
    cx.set_global(Tabs::default());
    let subscription = cx.subscribe(model, |model, event: &ModelEvent, cx| {
        if let ModelEvent::Changed(changed) = event
            && changed.snapshot
        {
            check(&model, cx);
        }
    });
    cx.set_global(Watch { busy: false, conversation: String::new(), _subscription: subscription });
    check(model, cx);
}

fn check(model: &Entity<Model>, cx: &mut App) {
    let store = &model.read(cx).store;
    let busy = store.busy();
    let conversation = store.snapshot.pointer("/conversation/id").and_then(Value::as_str).unwrap_or_default().to_owned();
    let watch = cx.global::<Watch>();
    let (is_turn_over, is_new_conversation) = (watch.busy && !busy, watch.conversation != conversation);
    if !is_turn_over && !is_new_conversation && watch.busy == busy {
        return;
    }
    let watch = cx.global_mut::<Watch>();
    watch.busy = busy;
    watch.conversation = conversation;
    if is_new_conversation {
        let next_version = cx.global::<Round>().next_version;
        cx.set_global(Round { next_version, ..Round::default() });
    }
    if (is_turn_over || is_new_conversation) && !busy {
        load(model, None, cx);
    }
}

type Checkpoint = (String, String);

fn text_field(checkpoint: &Value, key: &str) -> String {
    checkpoint[key].as_str().unwrap_or_default().to_owned()
}

fn pick_checkpoints(listed: &[Value], choice: &Option<Checkpoint>) -> Vec<Value> {
    let mut picked: Vec<Value> = Vec::new();
    for checkpoint in listed {
        let is_wanted = match choice {
            Some((root, reference)) => text_field(checkpoint, "rootId") == *root && text_field(checkpoint, "ref") == *reference,
            None => !picked.iter().any(|other| text_field(other, "rootId") == text_field(checkpoint, "rootId")),
        };
        if is_wanted {
            picked.push(checkpoint.clone());
        }
    }
    picked
}

type PendingReview = (String, Task<Result<Value, String>>);

fn request_reviews(model: &Entity<Model>, picked: &[Value], cx: &App) -> (String, Vec<PendingReview>) {
    let snapshot = &model.read(cx).store.snapshot;
    let folders = snapshot.pointer("/conversation/workspace/folders").and_then(Value::as_array).cloned().unwrap_or_default();
    let engine = snapshot.pointer("/principal/engine").and_then(Value::as_str).unwrap_or_default().to_owned();
    let reviews = picked
        .iter()
        .filter_map(|checkpoint| {
            let folder = folders.iter().find(|folder| folder["id"] == checkpoint["rootId"])?;
            let directory = folder["repository"].as_str().or_else(|| folder["path"].as_str())?.trim_end_matches('/').to_owned();
            let input = json!({ "ref": checkpoint["ref"], "rootId": checkpoint["rootId"] });
            Some((directory, model.read(cx).call("checkpointReview", input, cx)))
        })
        .collect();
    (engine, reviews)
}

async fn patched_files(reviews: Vec<PendingReview>) -> (Vec<(String, PatchFile)>, bool) {
    let mut files: Vec<(String, PatchFile)> = Vec::new();
    let mut truncated = false;
    for (directory, review) in reviews {
        let Ok(answer) = review.await else { continue };
        truncated |= answer["truncated"] == true;
        let patch = answer["patch"].as_str().unwrap_or_default();
        let latin1_paths = answer["latin1Paths"].as_array().cloned().unwrap_or_default();
        files.extend(parse_patch(patch).into_iter().map(|mut file| {
            file.is_latin1_origin = latin1_paths.iter().any(|path| path.as_str() == Some(file.path.as_str()));
            (format!("{directory}/{}", file.path), file)
        }));
    }
    (files, truncated)
}

async fn text_after_round(read: Option<Task<Result<Value, String>>>, file: &PatchFile) -> Option<String> {
    match read?.await {
        Ok(disk) if disk["binary"] != true && disk["truncated"] != true => disk["text"].as_str().map(str::to_owned),
        Ok(_) => None,
        Err(_) if file.deleted => Some(String::new()),
        Err(_) => None,
    }
}

type RebuiltFile = (String, String, Kind, Option<Arc<str>>, bool);

fn rebuild_bases(files: Vec<(String, PatchFile)>, afters: Vec<Option<String>>) -> Vec<RebuiltFile> {
    files
        .into_iter()
        .zip(afters)
        .map(|((path, file), after)| {
            let base = after.and_then(|after| reverse_apply(&after, &file.hunks)).map(Arc::<str>::from);
            let kind = match () {
                _ if file.binary => Kind::Binary,
                _ if file.created => Kind::Created,
                _ if file.deleted => Kind::Deleted,
                _ => Kind::Changed,
            };
            (path, file.path, kind, base, file.is_latin1_origin)
        })
        .collect()
}

impl Round {
    fn replace_files(&mut self, rebuilt: Vec<RebuiltFile>) {
        let mut version = self.next_version;
        self.files = rebuilt
            .into_iter()
            .map(|(path, relative_path, kind, base, is_latin1_origin)| {
                version += 1;
                RoundFile { path, relative_path, kind, base, version, is_latin1_origin }
            })
            .collect();
        self.next_version = version;
        self.seen.clear();
    }
}

pub(super) fn load(model: &Entity<Model>, choice: Option<Checkpoint>, cx: &mut App) {
    let list = model.read(cx).call("checkpointList", json!({}), cx);
    let round = cx.global_mut::<Round>();
    round.loading += 1;
    let loading = round.loading;
    let model = model.clone();
    cx.spawn(async move |cx| {
        let Ok(list) = list.await else { return };
        let picked = pick_checkpoints(list.as_array().map(Vec::as_slice).unwrap_or_default(), &choice);
        let key = picked
            .iter()
            .map(|checkpoint| format!("{}:{}", text_field(checkpoint, "rootId"), text_field(checkpoint, "ref")))
            .collect::<Vec<_>>()
            .join(",");
        let Some((engine, reviews)) = cx.update(|cx| {
            let round = cx.global::<Round>();
            let is_stale_or_shown = round.loading != loading || (round.key == key && !key.is_empty());
            (!is_stale_or_shown).then(|| request_reviews(&model, &picked, cx))
        }) else {
            return;
        };
        let (files, truncated) = patched_files(reviews).await;
        let reads = cx.update(|cx| {
            files
                .iter()
                .map(|(path, file)| (!file.binary).then(|| model.read(cx).call("fileRead", json!({ "path": path }), cx)))
                .collect::<Vec<_>>()
        });
        let mut afters = Vec::new();
        for ((_, file), read) in files.iter().zip(reads) {
            afters.push(text_after_round(read, file).await);
        }
        let rebuilt = cx.background_executor().spawn(async move { rebuild_bases(files, afters) }).await;
        let number = picked.first().and_then(|checkpoint| checkpoint["number"].as_u64()).unwrap_or(0);
        let _ = cx.update(|cx| {
            let round = cx.global_mut::<Round>();
            if round.loading != loading {
                return;
            }
            round.replace_files(rebuilt);
            round.key = key;
            round.number = number;
            round.engine = engine;
            round.truncated = truncated;
        });
    })
    .detach();
}

#[cfg(test)]
mod locale_tests {
    use gpui_kit::{AppContext as _, platform};
    use serde_json::json;

    use super::{locale, watch};
    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use crate::screens::files::text;

    #[test]
    fn the_round_dialog_speaks_the_app_language_before_the_editor_was_ever_visited() {
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().run(move |cx| {
            let (bridge, _) = Bridge::replay(json!({"answers": {"checkpointList": []}}), Vec::new(), std::time::Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"locale": "pt-BR"}));
            watch(&model, cx);
            cx.spawn(async move |cx| {
                cx.update(|cx| {
                    done.send(locale(cx)).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        assert_eq!(finished.try_recv().unwrap(), "pt");
        assert_eq!(text::hunks_in_files(1, 1, "pt"), "1 trecho em 1 arquivo");
        assert_eq!(text::occurrences_in_files(3, 2, "en"), "3 occurrences in 2 files");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn a_review_marks_the_files_whose_removed_lines_were_latin1() {
        let patch = "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-café\n+cafe\ndiff --git a/b.txt b/b.txt\n--- a/b.txt\n+++ b/b.txt\n@@ -1 +1 @@\n-café\n+cafe\n";
        let answer = json!({"patch": patch, "truncated": false, "latin1Paths": ["a.txt"]});
        let (files, _) = futures::executor::block_on(patched_files(vec![("/repo".to_owned(), Task::ready(Ok(answer)))]));
        let marked: Vec<bool> = files.iter().map(|(_, file)| file.is_latin1_origin).collect();
        assert_eq!(marked, [true, false]);
        let rebuilt = rebuild_bases(files, vec![Some("cafe\n".to_owned()), Some("cafe\n".to_owned())]);
        let mut round = Round::default();
        round.replace_files(rebuilt);
        assert!(round.is_latin1_origin("/repo/a.txt"));
        assert!(!round.is_latin1_origin("/repo/b.txt"));
    }
}
