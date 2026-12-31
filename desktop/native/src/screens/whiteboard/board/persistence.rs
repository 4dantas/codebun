use gpui_kit::*;
use serde_json::json;

use super::{Board, BoardEvent, LoadState, Scene};
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::screens::whiteboard::scene::parse;
use std::path::PathBuf;

pub(super) fn conflicting_disk_version(read: f64, disk: Option<f64>) -> Option<f64> {
    disk.filter(|&disk| disk != read)
}

impl Board {
    pub fn open(path: PathBuf, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let mut this = Self::new(Scene::empty(), Some(path), locale, cx);
        this.model = Some(model);
        this.reload(cx);
        this
    }

    pub fn reload(&mut self, cx: &mut Context<Self>) {
        let (Some(path), Some(model)) = (self.path.clone(), self.model.clone()) else { return };
        self.load = LoadState::Loading;
        (self.drag, self.typing, self.conflict, self.saved) = (None, None, None, None);
        let version = model.read(cx).call("fileRead", json!({ "path": path, "metadataOnly": true }), cx);
        cx.spawn(async move |this, cx| {
            let version = version.await.ok().and_then(|disk| disk["mtimeMs"].as_f64());
            let read = cx.background_spawn(async move {
                std::fs::read_to_string(&path).map_err(|error| error.to_string()).and_then(|text| parse(&text))
            });
            let read = read.await;
            let _ = this.update(cx, |this, cx| {
                this.mtime = version.unwrap_or(0.);
                this.finish_loading(read.map(Some), cx);
            });
        })
        .detach();
        cx.notify();
    }

    pub(in crate::screens::whiteboard) fn wait_for_scene(&mut self, cx: &mut Context<Self>) {
        self.load = LoadState::Loading;
        cx.notify();
    }

    pub(in crate::screens::whiteboard) fn is_loading(&self) -> bool {
        matches!(self.load, LoadState::Loading)
    }

    pub(in crate::screens::whiteboard) fn finish_loading(&mut self, read: Result<Option<Scene>, String>, cx: &mut Context<Self>) {
        self.load = match read {
            Ok(None) => LoadState::Ready,
            Ok(Some(scene)) => {
                self.scene = scene;
                LoadState::Ready
            }
            Err(error) => LoadState::Failed(error),
        };
        self.history.clear();
        self.undone.clear();
        self.selection.clear();
        self.dirty = false;
        self.fitted = false;
        self.bounds = Bounds::default();
        cx.emit(BoardEvent::Changed);
        cx.notify();
    }

    pub fn save(&mut self, cx: &mut Context<Self>) -> Task<bool> {
        self.write(None, cx)
    }

    pub(super) fn write(&mut self, overwrite: Option<f64>, cx: &mut Context<Self>) -> Task<bool> {
        self.commit_text(cx);
        let (Some(path), Some(model)) = (self.path.clone(), self.model.clone()) else { return Task::ready(false) };
        if self.saving || (self.conflict.is_some() && overwrite.is_none()) {
            return Task::ready(false);
        }
        if !matches!(self.load, LoadState::Ready) || (!self.dirty && overwrite.is_none()) {
            return Task::ready(true);
        }
        let (expected_version, revision) = (overwrite.unwrap_or(self.mtime), self.revision);
        let save = model.read(cx).call("fileSave", json!({ "path": path, "text": self.scene.to_json(), "expectedMtimeMs": expected_version }), cx);
        self.saving = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            let failure = match save.await {
                Ok(version) => {
                    let saved_version = version.as_f64().unwrap_or(expected_version);
                    return this.update(cx, |this, cx| this.complete_save(saved_version, revision, cx)).unwrap_or(false);
                }
                Err(error) => error,
            };
            let disk = model.update(cx, |model, cx| model.call("fileRead", json!({ "path": path, "metadataOnly": true }), cx));
            let disk = disk.await.ok().and_then(|disk| disk["mtimeMs"].as_f64());
            let _ = this.update(cx, |this, cx| {
                this.saving = false;
                this.conflict = conflicting_disk_version(this.mtime, disk);
                this.saved = this.conflict.is_none().then_some(failure);
                cx.emit(BoardEvent::Changed);
                cx.notify();
            });
            false
        })
    }

    fn complete_save(&mut self, saved_version: f64, revision: u64, cx: &mut Context<Self>) -> bool {
        self.saving = false;
        self.mtime = saved_version;
        self.conflict = None;
        self.dirty = self.revision != revision;
        self.saved = Some(pick(&self.locale, "Salvo", "Saved").to_owned());
        cx.emit(BoardEvent::Changed);
        cx.notify();
        !self.dirty
    }
}
