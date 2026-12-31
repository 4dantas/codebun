use super::*;

impl Files {
    pub(super) fn on_tab(&mut self, tab: &Entity<FileTab>, event: &TabEvent, window: &mut Window, cx: &mut Context<Self>) {
        let path = tab.read(cx).path.clone();
        match event {
            TabEvent::Dirty(dirty) => {
                if *dirty {
                    self.dirty.insert(path.clone());
                    self.pin_edited_tab(&path, cx);
                } else {
                    self.dirty.remove(&path);
                }
                self.publish_unsaved_files(cx);
            }
            TabEvent::Reveal(path) => {
                let path = path.clone();
                self.explorer.update(cx, |explorer, cx| explorer.reveal(&path, window, cx));
            }
            TabEvent::SavedCopy(path) => {
                self.open(vec![path.clone()], false, window, cx);
                self.refresh_from_disk(window, cx);
            }
            TabEvent::CodeAction(action) => self.review_code_action(tab, action, window, cx),
            TabEvent::WorkspaceEdits(edits) => self.review_edits(tab, Task::ready(Ok(edits.clone())), window, cx),
            TabEvent::Symbols => cx.notify(),
            TabEvent::Moved { edited } => {
                if self.panes.active_tab() == Some(path.as_str()) {
                    self.record_cursor(*edited, cx);
                    self.report_editor_state_after_pause(cx);
                }
            }
        }
    }

    pub(super) fn on_explorer(
        &mut self,
        _: &Entity<Explorer>,
        event: &ExplorerEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            ExplorerEvent::Open { path, preview, focus_editor: true } => self.open(vec![path.clone()], *preview, window, cx),
            ExplorerEvent::Open { path, preview, focus_editor: false } => self.show_files(vec![path.clone()], *preview, window, cx),
            ExplorerEvent::Moved { from, to } => self.moved(from, to, window, cx),
            ExplorerEvent::Trash(paths) => {
                if self.trash.as_ref().is_some_and(|trash| trash.busy) || paths.is_empty() {
                    return;
                }
                self.trash = Some(Trash { paths: top_level_paths(paths), ..Trash::default() });
                self.open_trash(window, cx);
            }
            ExplorerEvent::Refresh => self.refresh_from_disk(window, cx),
            ExplorerEvent::Width(width) => {
                let (min, max) = explorer_limits(self.available.max(1.));
                self.set_width(width.clamp(min, max), cx);
            }
        }
    }

    pub(super) fn moved(&mut self, from: &str, to: &str, window: &mut Window, cx: &mut Context<Self>) {
        let kept: HashSet<String> = self.dirty.iter().filter(|path| *path == from || is_inside(path, from)).cloned().collect();
        if !kept.is_empty() {
            window.push_notification(Notification::info(text::moved_while_editing(self.ui_locale(cx))), cx);
        }
        if self.storage.move_drafts_under(from, to, &kept).is_err() {
            window.push_notification(Notification::error(text::draft_storage(self.ui_locale(cx))), cx);
        }
        let panes = self.panes.renamed(from, to, &kept);
        let tabs = std::mem::take(&mut self.tabs);
        for (path, tab) in tabs {
            if kept.contains(&path) || (path != from && !is_inside(&path, from)) {
                self.tabs.insert(path, tab);
            } else {
                tab.read(cx).lsp_close(cx);
            }
        }
        self.closed_tabs = self.closed_tabs.iter().map(|path| model::path_after_move(path, from, to)).collect();
        self.navigation.history.renamed(from, to);
        self.navigation.recent.renamed(from, to);
        self.apply_panes(panes, window, cx);
    }

    pub(super) fn on_model(&mut self, model: &Entity<Model>, event: &ModelEvent, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            ModelEvent::Changed(changed) if changed.snapshot => {
                self.adopt_workspace(window, cx);
                let revision = model.read(cx).store.snapshot.get("revision").cloned().unwrap_or(Value::Null);
                if revision != self.revision {
                    self.revision = revision;
                    self.refresh_from_disk_throttled(window, cx);
                }
                self.came_on_screen(window, cx);
                cx.notify();
            }
            ModelEvent::Changed(changed) if changed.ui => {
                self.came_on_screen(window, cx);
                cx.notify();
            }
            ModelEvent::Other(name, payload) if name == "plugin" => {
                if payload["id"] == "lsp" && payload["name"] == "diagnostics" {
                    let notice = &payload["payload"];
                    if notice["workspaceId"].as_str() == Some(&self.workspace)
                        && let (Some(path), Some(items)) = (notice["path"].as_str(), notice["diagnostics"].as_array())
                    {
                        self.diagnostics_for(path.to_owned(), items.clone(), cx);
                    }
                }
            }
            _ => {}
        }
    }

    pub(super) fn request_diagnostics(&mut self, cx: &mut Context<Self>) {
        let is_lsp_on = self.model.read(cx).store.snapshot.pointer("/features/lsp").and_then(Value::as_bool).unwrap_or(false);
        if !is_lsp_on {
            return;
        }
        let task = self.model.read(cx).call("plugin", json!({ "id": "lsp", "name": "problems", "input": {} }), cx);
        cx.spawn(async move |this, cx| {
            if let Ok(Value::Object(files)) = task.await {
                this.update(cx, |this, cx| {
                    for (path, items) in files {
                        if !this.diagnostics.contains_key(&path)
                            && let Value::Array(items) = items
                        {
                            this.diagnostics_for(path, items, cx);
                        }
                    }
                })
                .ok();
            }
        })
        .detach();
    }

    pub(super) fn diagnostics_for(&mut self, path: String, items: Vec<Value>, cx: &mut Context<Self>) {
        let count = |severity: u64| items.iter().filter(|diagnostic| diagnostic.get("severity").and_then(Value::as_u64).unwrap_or(1) == severity).count() as u64;
        let counts = (count(1), count(2));
        if let Some(tab) = self.tabs.get(&path) {
            tab.update(cx, |tab, cx| tab.set_diagnostics(&items, cx));
        }
        self.explorer.update(cx, |explorer, cx| {
            explorer.problems.insert(path.clone(), counts);
            cx.notify();
        });
        self.diagnostics.insert(path, items);
    }

    pub(super) fn refresh_from_disk_throttled(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.model.read(cx).store.ui.view != "files" {
            return;
        }
        let remaining = self.last_disk_refresh.map(|at| Duration::from_secs(1).saturating_sub(at.elapsed())).unwrap_or_default();
        if remaining.is_zero() {
            return self.refresh_from_disk(window, cx);
        }
        if self.is_disk_refresh_pending {
            return;
        }
        self.is_disk_refresh_pending = true;
        cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(remaining).await;
            this.update_in(cx, |this, window, cx| {
                this.is_disk_refresh_pending = false;
                this.refresh_from_disk(window, cx);
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn refresh_from_disk(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.last_disk_refresh = Some(Instant::now());
        self.explorer.update(cx, |explorer, cx| explorer.refresh(window, cx));
        for path in self.panes.groups.iter().filter_map(|group| group.active.clone()).collect::<Vec<_>>() {
            if let Some(tab) = self.tabs.get(&path) {
                tab.update(cx, |tab, cx| tab.reload_if_disk_changed(window, cx));
            }
        }
    }
}
