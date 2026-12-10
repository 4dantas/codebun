use std::time::Duration;

use serde_json::json;

use super::*;
use crate::screens::files::model::{flat_rows, read_status, tree_rows};

impl Explorer {
    pub(super) fn load(&mut self, paths: Vec<String>, cx: &mut Context<Self>) {
        for path in paths {
            let generation = self.listing_generations.get(&path).copied().unwrap_or(0) + 1;
            self.listing_generations.insert(path.clone(), generation);
            self.directories.insert(path.clone(), Directory::Loading);
            let task = self.model.read(cx).call("fileList", json!({ "path": path }), cx);
            cx.spawn(async move |this, cx| {
                let answer = task.await;
                this.update(cx, |this, cx| {
                    if this.listing_generations.get(&path) != Some(&generation) {
                        return;
                    }
                    match answer.and_then(parse_entries) {
                        Ok(entries) => {
                            this.children.insert(path.clone(), entries);
                            this.directories.insert(path, Directory::Ready);
                        }
                        Err(error) => {
                            this.children.remove(&path);
                            this.directories.insert(path, Directory::Error(error));
                        }
                    }
                    this.rebuild(cx);
                })
                .ok();
            })
            .detach();
        }
    }

    pub(super) fn read_git(&mut self, cx: &mut Context<Self>) {
        if !self.git {
            self.repos.clear();
            self.changed_only = false;
            return;
        }
        for root in self.roots.iter().filter(|root| root.available) {
            let path = root.path.clone();
            let task =
                self.model.read(cx).call("plugin", json!({ "id": "git", "name": "repositoryStatus", "input": { "root": path } }), cx);
            cx.spawn(async move |this, cx| {
                let repo = task.await.ok().as_ref().and_then(read_status);
                this.update(cx, |this, cx| {
                    match repo {
                        Some(repo) => this.repos.insert(path, repo),
                        None => this.repos.remove(&path),
                    };
                    this.rebuild(cx);
                })
                .ok();
            })
            .detach();
        }
    }

    pub(super) fn search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let query = self.query.read(cx).value().trim().to_owned();
        if query.is_empty() {
            self.search = None;
            self.results = None;
            self.rebuild(cx);
            return;
        }
        self.results = None;
        let root = self.active_root.clone();
        let model = self.model.clone();
        self.search = Some(cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(150)).await;
            let Ok(task) = cx.update(|_, cx| model.read(cx).call("fileSearch", json!({ "query": query, "rootId": root }), cx)) else {
                return;
            };
            let answer = task.await.and_then(|paths_json| serde_json::from_value::<Vec<String>>(paths_json).map_err(|error| error.to_string()));
            this.update(cx, |this, cx| {
                this.results = Some(answer);
                this.rebuild(cx);
            })
            .ok();
        }));
        self.rebuild(cx);
    }

    pub(super) fn filtering(&self, cx: &App) -> bool {
        !self.query.read(cx).value().trim().is_empty()
    }

    pub(super) fn shows_tree(&self, cx: &App) -> bool {
        !self.filtering(cx) && !self.changed_only
    }

    pub(super) fn expand(&mut self, paths: &[String], open: bool, cx: &mut Context<Self>) {
        for path in paths {
            if open {
                self.expanded.insert(path.clone());
            } else {
                self.expanded.remove(path);
            }
        }
        let mut expanded: Vec<&String> = self.expanded.iter().collect();
        expanded.sort();
        self.storage.set_best_effort(&self.tree_key(), &json!(expanded));
        if open {
            let missing: Vec<String> = paths.iter().filter(|path| !self.children.contains_key(*path)).cloned().collect();
            self.load(missing, cx);
        }
        self.rebuild(cx);
    }

    pub(super) fn ignored(&self, path: &str) -> bool {
        self.repos.values().any(|repo| is_ignored(path, &repo.ignored))
    }

    pub(super) fn rows(&self, cx: &App) -> Vec<Row> {
        if self.filtering(cx) {
            let root = self.active_root().map(|root| root.path.clone()).unwrap_or_default();
            return match &self.results {
                Some(Ok(paths)) => flat_rows(paths, &root),
                _ => Vec::new(),
            };
        }
        if self.changed_only {
            let mut roots: Vec<&String> = self.repos.keys().collect();
            roots.sort();
            return roots
                .into_iter()
                .flat_map(|root| {
                    let paths: Vec<String> = self.repos[root].marks.keys().filter(|path| is_inside(path, root)).cloned().collect();
                    flat_rows(&paths, root)
                })
                .collect();
        }
        let visible = |path: &str| self.show_ignored || !self.ignored(path);
        tree_rows(&self.roots, &self.children, &self.expanded, &visible)
    }

    pub(super) fn rebuild(&mut self, cx: &mut Context<Self>) {
        let rows = self.rows(cx);
        let mut lines = Vec::with_capacity(rows.len());
        let tree = self.shows_tree(cx);
        for row in rows {
            let open = tree && row.kind != Kind::File && self.expanded.contains(&row.path);
            let (path, name, depth) = (row.path.clone(), row.name.clone(), row.depth);
            lines.push(ListLine::Row(row));
            if !open {
                continue;
            }
            match self.directories.get(&path) {
                Some(Directory::Loading) if !self.children.contains_key(&path) => lines.push(ListLine::Loading(depth + 1)),
                Some(Directory::Error(message)) => {
                    lines.push(ListLine::Failed { depth: depth + 1, path: path.clone(), name, message: message.clone() })
                }
                _ => {}
            }
            if let Some((kind, folder)) = &self.editing
                && *kind != Editing::Rename
                && *folder == path
            {
                lines.push(ListLine::New { depth: depth + 1, folder: *kind == Editing::Folder });
            }
        }
        self.lines = lines;
        self.scroll_to_pending_reveal();
        cx.notify();
    }
}
