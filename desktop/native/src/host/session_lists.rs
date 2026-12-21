use std::collections::HashMap;

use gpui_kit::*;
use serde_json::{Value, json};

use super::model::{Model, ModelEvent};
use super::store::{SessionFolder, SessionSummary, Store, project_path};

#[derive(Default)]
pub(super) struct SessionLists {
    projects: HashMap<String, SessionList<Vec<SessionSummary>>>,
    groups: Option<(String, SessionList<Vec<SessionFolder>>)>,
}

struct SessionList<Rows> {
    rows: Option<Result<Rows, String>>,
    pending: Option<Task<()>>,
}

impl<Rows> Default for SessionList<Rows> {
    fn default() -> Self {
        Self { rows: None, pending: None }
    }
}

impl SessionLists {
    pub(super) fn remember_departing_project(&mut self, store: &Store, snapshot_delta: &Value) {
        let Some(destination) = snapshot_delta.pointer("/conversation/workspace/id").and_then(Value::as_str) else {
            return;
        };
        let Some(sessions) = store.sessions_here().filter(|sessions| sessions.workspace_id != destination) else {
            return;
        };
        let path = if sessions.workspace_id == Model::INDEPENDENT_WORKSPACE_ID {
            Model::INDEPENDENT_SESSIONS_PATH
        } else if let Some(path) = project_path(&store.snapshot) {
            path
        } else {
            return;
        };
        let rows = sessions.list.iter().map(|session| (**session).clone()).collect();
        self.projects.insert(path.to_owned(), SessionList { rows: Some(Ok(rows)), pending: None });
    }
}

impl Model {
    pub(crate) const INDEPENDENT_WORKSPACE_ID: &'static str = "machine";
    pub(crate) const INDEPENDENT_SESSIONS_PATH: &'static str = "codebun:machine";

    pub(crate) fn project_sessions(&self, path: &str) -> Option<&Result<Vec<SessionSummary>, String>> {
        self.session_lists.projects.get(path)?.rows.as_ref()
    }

    pub(crate) fn refresh_project_sessions(&mut self, path: String, cx: &mut Context<Self>) {
        let reply = self.call("projectSessions", json!({ "path": path }), cx);
        let pending = cx.spawn({
            let path = path.clone();
            async move |model, cx| {
                let sessions = decode_rows(reply.await);
                let _ = model.update(cx, |model, cx| {
                    if let Some(list) = model.session_lists.projects.get_mut(&path) {
                        list.rows = Some(sessions);
                        list.pending = None;
                        cx.emit(ModelEvent::SessionListsChanged);
                    }
                });
            }
        });
        self.session_lists.projects.entry(path).or_default().pending = Some(pending);
    }

    pub(crate) fn ensure_project_sessions(&mut self, path: String, cx: &mut Context<Self>) {
        let has_usable_list = self
            .session_lists
            .projects
            .get(&path)
            .is_some_and(|list| list.pending.is_some() || matches!(list.rows, Some(Ok(_))));
        if !has_usable_list {
            self.refresh_project_sessions(path, cx);
        }
    }

    pub(crate) fn forget_sessions_of_unlisted_projects(&mut self) {
        let listed_paths = &self.store.snapshot["projects"];
        self.session_lists.projects.retain(|path, _| {
            path == Self::INDEPENDENT_SESSIONS_PATH
                || listed_paths.as_array().is_some_and(|projects| projects.iter().any(|project| project["path"] == path.as_str()))
        });
    }

    pub(crate) fn refresh_external_project_sessions(&mut self, path: &str, cx: &mut Context<Self>) {
        if project_path(&self.store.snapshot) != Some(path) {
            self.refresh_project_sessions(path.to_owned(), cx);
        }
    }

    pub(crate) fn session_groups(&self, workspace_id: &str) -> Option<&[SessionFolder]> {
        let (loaded_workspace, groups) = self.session_lists.groups.as_ref()?;
        if loaded_workspace != workspace_id {
            return None;
        }
        groups.rows.as_ref()?.as_ref().ok().map(Vec::as_slice)
    }

    pub(crate) fn current_workspace_id(&self) -> &str {
        self.store.snapshot.pointer("/conversation/workspace/id").and_then(Value::as_str).unwrap_or_default()
    }

    pub(crate) fn ensure_session_groups(&mut self, cx: &mut Context<Self>) {
        let workspace_id = self.current_workspace_id();
        if !workspace_id.is_empty() && self.session_lists.groups.as_ref().is_none_or(|(loaded_workspace, _)| loaded_workspace != workspace_id) {
            self.refresh_session_groups(cx);
        }
    }

    pub(crate) fn refresh_session_groups(&mut self, cx: &mut Context<Self>) {
        let workspace_id = self.current_workspace_id().to_owned();
        let reply = self.call("sessionFolders", Value::Null, cx);
        let pending = cx.spawn(async move |model, cx| {
            let groups = decode_rows(reply.await);
            let _ = model.update(cx, |model, cx| {
                if let Some((_, list)) = model.session_lists.groups.as_mut() {
                    list.rows = Some(groups);
                    list.pending = None;
                    cx.emit(ModelEvent::SessionListsChanged);
                }
            });
        });
        if self.session_lists.groups.as_ref().is_none_or(|(loaded_workspace, _)| loaded_workspace != &workspace_id) {
            self.session_lists.groups = Some((workspace_id, SessionList::default()));
        }
        if let Some((_, list)) = &mut self.session_lists.groups {
            list.pending = Some(pending);
        }
    }
}

fn decode_rows<Rows: serde::de::DeserializeOwned>(reply: Result<Value, String>) -> Result<Rows, String> {
    reply.and_then(|answer| serde_json::from_value(answer).map_err(|error| error.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn leaving_a_project_replaces_stale_history_before_the_next_refresh() {
        let mut store = Store::default();
        store.ready(json!({
            "snapshot": {"conversation": {"workspace": {"id": "api", "source": "/api"}}},
            "sessions": {
                "workspaceId": "api", "reset": true, "ids": ["new", "working"],
                "rows": (["working", "new"].map(|id| json!({
                    "id": id, "title": id, "engine": "codex", "createdAt": "2026-01-01",
                    "current": id == "new", "heldElsewhere": false
                })))
            }
        })).unwrap();
        let mut lists = SessionLists::default();
        lists.projects.insert("/api".to_owned(), SessionList { rows: Some(Ok(vec![])), pending: None });
        let cached_ids = |lists: &SessionLists| {
            lists.projects["/api"].rows.as_ref().unwrap().as_ref().unwrap()
                .iter().map(|session| session.id.clone()).collect::<Vec<_>>()
        };
        lists.remember_departing_project(&store, &json!({"conversation": {"workspace": {"id": "api"}}}));
        assert!(cached_ids(&lists).is_empty());
        lists.remember_departing_project(&store, &json!({"conversation": {"workspace": {"id": "web"}}}));
        assert_eq!(cached_ids(&lists), ["new", "working"]);
    }
}
