use super::*;

impl SessionsView {
    pub(super) fn on_model_event(
        &mut self,
        model: &Entity<Model>,
        event: &ModelEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if matches!(event, ModelEvent::SessionListsChanged) {
            self.rebuild_rows(cx);
            cx.notify();
            return;
        }
        let ModelEvent::Changed(changed) = event else {
            return;
        };
        if !changed.sessions && !changed.snapshot && !changed.ui && !changed.pressure {
            return;
        }
        let mut dirty = changed.sessions;
        if changed.pressure {
            self.apply_pressure_change(cx);
            dirty = true;
        }
        if changed.sessions {
            self.sessions_error = None;
        }
        if changed.snapshot || changed.ui {
            dirty |= self.update_snapshot(model, window, cx);
        }
        self.fetch_sessions_once_per_workspace(cx);
        if dirty {
            self.now_ms = current_epoch_ms();
            self.rebuild_rows(cx);
            self.sync_duration_timer(cx);
            cx.notify();
        }
    }

    fn update_snapshot(&mut self, model: &Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let next_slice = SidebarSnapshot::from_store(&model.read(cx).store);
        if next_slice == self.sidebar_snapshot {
            return false;
        }
        let locale_changed = self.sidebar_snapshot.locale != next_slice.locale;
        let workspace_changed = self.sidebar_snapshot.workspace_id != next_slice.workspace_id;
        let projects_changed = self.sidebar_snapshot.projects != next_slice.projects;
        keep_finished_elsewhere(
            &mut self.finished_elsewhere,
            SessionTransition {
                previous_background: &self.sidebar_snapshot.background,
                next_background: &next_slice.background,
                failed_sessions: &next_slice.failed_background_sessions,
            },
            next_slice.conversation_id.as_deref(),
        );
        let space_changed = self.sidebar_snapshot.project_spaces.selected_id != next_slice.project_spaces.selected_id;
        if space_changed {
            self.reset_space(&next_slice, window, cx);
        } else if projects_changed {
            self.finished_elsewhere.retain(|session| session.workspace_id == Model::INDEPENDENT_WORKSPACE_ID
                || next_slice.projects.iter().any(|project| project.workspace_id == session.workspace_id));
        }
        if workspace_changed && !space_changed {
            self.remember_project_expansion();
        }
        self.sidebar_snapshot = next_slice;
        self.ensure_background_projects(cx);
        model.update(cx, |model, cx| model.ensure_session_groups(cx));
        if locale_changed {
            let search_placeholder = pick(&self.sidebar_snapshot.locale, "Buscar sessões", "Search sessions");
            self.search_input.update(cx, |state, cx| {
                state.set_placeholder(search_placeholder, window, cx);
            });
        }
        if workspace_changed || projects_changed {
            self.refresh_expanded_projects(cx);
            self.schedule_content_search(cx);
        }
        if workspace_changed {
            self.sessions_error = None;
            self.sessions_requested_for_workspace = None;
        }
        true
    }

    fn reset_space(&mut self, next_slice: &SidebarSnapshot, window: &mut Window, cx: &mut Context<Self>) {
        self.content_search = ContentSearch::new(&next_slice.project_spaces.selected_id);
        self.query.clear();
        self.search_input.update(cx, |state, cx| state.set_value("", window, cx));
        self.filter = SessionFilter::All;
        self.sections.expand(SidebarSection::Projects);
        self.is_current_project_collapsed = false;
        self.archived_projects_open = next_slice.lists_only_archived_projects();
        self.finished_elsewhere.clear();
    }
}
