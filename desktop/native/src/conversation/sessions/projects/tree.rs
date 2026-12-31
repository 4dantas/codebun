use super::*;

impl SessionsView {
    pub(in super::super) fn sidebar_tree_rows(
        &self,
        current_session_rows: Vec<VirtualRow>,
        summary: FolderSummary,
        cx: &App,
    ) -> Vec<VirtualRow> {
        let snapshot = &self.sidebar_snapshot;
        let background: Vec<BackgroundSession> = snapshot.background.iter().chain(&self.finished_elsewhere).cloned().collect();
        let folders = project_folders(&snapshot.projects, &background, &snapshot.workspace_id);
        let mut rows = Vec::with_capacity(current_session_rows.len() + folders.listed.len() + 4);
        let is_independent = snapshot.is_in_independent_workspace();
        let mut project_sessions = Some(current_session_rows);
        let independent_sessions = if is_independent { project_sessions.take() } else { None };
        let append_sessions = |rows: &mut Vec<VirtualRow>| {
            if let Some(sessions) = independent_sessions {
                rows.extend(sessions);
            } else {
                self.push_listed_session_rows(
                    rows,
                    SessionList { home: &SessionHome::independent(), search_name: "", running: &folders.independent_running },
                    cx,
                );
            }
        };
        let append_projects = |rows: &mut Vec<VirtualRow>| {
            if !is_independent
                && folders.current.is_none()
                && !snapshot.shows_another_space()
                && !snapshot.workspace_id.is_empty()
            {
                self.push_current_project_rows(rows, None, project_sessions.take().unwrap_or_default(), summary);
            }
            for project in &folders.listed {
                if folders.current.is_some_and(|current| std::ptr::eq(current, *project)) {
                    self.push_current_project_rows(rows, Some(project), project_sessions.take().unwrap_or_default(), summary);
                } else {
                    self.push_project_folder_rows(rows, project, folders.running_in(&project.workspace_id), cx);
                }
            }
            self.append_unlisted_projects(rows, &folders);
        };
        self.sections.append_in_order(&mut rows, append_sessions, append_projects);
        rows
    }

    fn append_unlisted_projects(&self, rows: &mut Vec<VirtualRow>, folders: &ProjectFolders<'_>) {
        for group in &folders.unlisted_running {
            rows.push(VirtualRow::UnlistedWorkspace(group[0].clone()));
            rows.extend(group.iter().map(|session| VirtualRow::ElsewhereSession((*session).clone())));
        }
        if !folders.archived.is_empty() {
            rows.push(VirtualRow::ArchivedProjectsToggle(folders.archived.len()));
            if self.archived_projects_open {
                rows.extend(folders.archived.iter().map(|project| VirtualRow::ArchivedProject((*project).clone())));
            }
        }
    }

    pub(super) fn push_current_project_rows(
        &self,
        rows: &mut Vec<VirtualRow>,
        current: Option<&ProjectSummary>,
        session_rows: Vec<VirtualRow>,
        summary: FolderSummary,
    ) {
        let snapshot = &self.sidebar_snapshot;
        rows.push(VirtualRow::CurrentProject {
            summary,
            name: current.map_or(snapshot.workspace_name.clone(), |project| project.name.clone()).into(),
            path: current
                .map(|project| project.path.clone())
                .or_else(|| snapshot.workspace_source.clone())
                .or_else(|| snapshot.workspace_folders.first().map(|folder| folder.path.clone())),
        });
        if self.is_current_project_collapsed || current.is_some_and(|project| project.missing) {
            return;
        }
        rows.extend(session_rows);
    }

    pub(super) fn push_project_folder_rows(
        &self,
        rows: &mut Vec<VirtualRow>,
        project: &ProjectSummary,
        running: &[&BackgroundSession],
        cx: &App,
    ) {
        let cached_sessions = self.model.read(cx).project_sessions(&project.path);
        let summary = FolderSummary::from_background(running, cached_sessions.and_then(|sessions| sessions.as_deref().ok()));
        rows.push(VirtualRow::ProjectFolder { project: project.clone(), summary });
        if project.missing || !self.expanded_projects.contains(&project.path) {
            return;
        }
        self.push_listed_session_rows(
            rows,
            SessionList { home: &SessionHome::of_project(project), search_name: &project.name, running },
            cx,
        );
    }

    pub(super) fn push_listed_session_rows(
        &self,
        rows: &mut Vec<VirtualRow>,
        SessionList { home, search_name, running }: SessionList<'_>,
        cx: &App,
    ) {
        let shows_running = !matches!(self.filter, SessionFilter::Archived | SessionFilter::Snoozed);
        let background = if shows_running { running } else { &[] };
        let sessions = self.model.read(cx).project_sessions(&home.path);
        if let Some(Ok(sessions)) = sessions {
            let limit = self.shown_session_limit(&home.workspace_id);
            let project = ListedProject { home, history: sessions, background };
            let page = listed_session_page(project, limit, |session| {
                matches_session(
                    session,
                    SessionQuery { query: &self.query, filter: self.filter, workspace_name: search_name },
                    &self.sidebar_snapshot.agents,
                )
            });
            rows.extend(page.rows);
            rows.extend(self.show_more_row(&home.workspace_id, page.shown_recents, page.hidden));
            return;
        }
        rows.extend(background.iter().map(|session| VirtualRow::ElsewhereSession((*session).clone())));
        if let Some(Err(error)) = sessions {
            rows.push(VirtualRow::ProjectHint(error.clone().into()));
        } else if home.workspace_id != Model::INDEPENDENT_WORKSPACE_ID {
            rows.push(VirtualRow::ProjectHint(pick(&self.sidebar_snapshot.locale, "Carregando…", "Loading…").into()));
        }
    }
}
