use super::*;

impl SessionsView {
    pub(in super::super) fn remember_project_expansion(&mut self) {
        let snapshot = &self.sidebar_snapshot;
        if let Some(project) = snapshot.projects.iter().find(|project| project.workspace_id == snapshot.workspace_id) {
            if self.is_current_project_collapsed {
                self.expanded_projects.remove(&project.path);
            } else {
                self.expanded_projects.insert(project.path.clone());
            }
        }
        self.is_current_project_collapsed = false;
    }

    pub(super) fn toggle_project(&mut self, path: String, cx: &mut Context<Self>) {
        if self.expanded_projects.remove(&path) {
            self.rebuild_rows(cx);
            cx.notify();
            return;
        }
        self.expanded_projects.insert(path.clone());
        self.model.update(cx, |model, cx| model.refresh_project_sessions(path, cx));
        self.rebuild_rows(cx);
        cx.notify();
    }

    pub(in super::super) fn refresh_expanded_projects(&mut self, cx: &mut Context<Self>) {
        let projects = &self.sidebar_snapshot.projects;
        self.expanded_projects.retain(|path| projects.iter().any(|project| !project.missing && &project.path == path));
        let is_independent = self.sidebar_snapshot.is_in_independent_workspace();
        self.model.update(cx, |model, cx| {
            model.forget_sessions_of_unlisted_projects();
            if !is_independent {
                model.refresh_project_sessions(Model::INDEPENDENT_SESSIONS_PATH.to_owned(), cx);
            }
            for path in &self.expanded_projects {
                model.refresh_project_sessions(path.clone(), cx);
            }
        });
    }

    pub(in super::super) fn ensure_independent_sessions(&self, cx: &mut Context<Self>) {
        let snapshot = &self.sidebar_snapshot;
        if !snapshot.workspace_id.is_empty() && !snapshot.is_in_independent_workspace() {
            self.model.update(cx, |model, cx| model.ensure_project_sessions(Model::INDEPENDENT_SESSIONS_PATH.to_owned(), cx));
        }
    }

    pub(in super::super) fn ensure_background_projects(&self, cx: &mut Context<Self>) {
        self.model.update(cx, |model, cx| {
            for session in &self.sidebar_snapshot.background {
                if session.workspace_id != self.sidebar_snapshot.workspace_id
                    && let Some(path) = background_project_path(session, &model.store.snapshot).map(str::to_owned)
                {
                    model.ensure_project_sessions(path, cx);
                }
            }
        });
    }
}
