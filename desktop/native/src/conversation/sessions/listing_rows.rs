use super::*;

impl SessionsView {
    pub(in super::super) fn rebuild_rows(&mut self, cx: &mut Context<Self>) {
        let has_sessions_list;
        let resolved = {
            let store = &self.model.read(cx).store;
            has_sessions_list = store.sessions_here().is_some();
            let raw_list: &[Arc<SessionSummary>] = store.sessions_here().map_or(&[], |sessions| sessions.list.as_slice());
            let live_ref = if store.snapshot.is_object() { Some(&self.sidebar_snapshot.current_live) } else { None };
            merge_background_sessions(
                raw_list,
                &self.sidebar_snapshot.background,
                live_ref,
                self.sidebar_snapshot.conversation_id.as_deref(),
            )
        };

        self.is_duration_timer_running =
            resolved.here.iter().any(|session| session.state == SessionState::Running && session.started_at.is_some())
                || resolved.elsewhere.iter().any(|session| {
                    !session.waiting && session.state.as_deref() != Some("waiting") && session.started_at.is_some()
                });

        let filtered = !self.query.trim().is_empty() || self.filter != SessionFilter::All;
        let matches: Vec<ResolvedSession> = resolved
            .here
            .into_iter()
            .filter(|session| {
                matches_session(
                    session,
                    SessionQuery {
                        query: &self.query,
                        filter: self.filter,
                        workspace_name: &self.sidebar_snapshot.workspace_name,
                    },
                    &self.sidebar_snapshot.agents,
                )
            })
            .collect();

        let session_rows = self.current_session_rows(&matches, has_sessions_list, filtered, cx);

        let summary = FolderSummary::from_current(&matches, has_sessions_list);
        let rows = self.sidebar_tree_rows(session_rows, summary, cx);

        self.row_focus.retain(|key, _| rows.iter().any(|row| row.focus_key().as_ref() == Some(key)));

        self.rows = self.with_search_rows(rows);
        self.resize_virtual_rows(Theme::global(cx).control);
    }

    pub(super) fn current_session_rows(
        &self,
        matches: &[ResolvedSession],
        has_sessions_list: bool,
        filtered: bool,
        cx: &App,
    ) -> Vec<VirtualRow> {
        let (starred, recents) = partition_sidebar_sections(matches);
        let has_starred = !starred.is_empty();
        let mut rows: Vec<VirtualRow> = starred
            .into_iter()
            .map(|session| VirtualRow::SessionRow {
                row_key: SharedString::from(format!("{STARRED_ROW_PREFIX}{}", session.id)),
                session,
            })
            .collect();
        if let Some(error) = &self.sessions_error {
            rows.push(VirtualRow::ErrorRow(SharedString::from(error.clone())));
            return rows;
        }
        if !has_sessions_list {
            rows.extend(std::iter::repeat_n(VirtualRow::SkeletonRow, LOADING_SKELETON_ROWS));
            return rows;
        }
        let folders = self.current_groups(cx);
        if recents.is_empty() && !has_starred && (folders.is_empty() || filtered) {
            if filtered {
                rows.push(VirtualRow::EmptyFiltered);
            }
            return rows;
        }
        let ungrouped = push_group_rows(
            &mut rows,
            recents,
            GroupDisplay { folders, collapsed_groups: &self.collapsed_groups, filtered, now_ms: self.now_ms },
        );
        let (shown, hidden) = if filtered {
            (ungrouped, 0)
        } else {
            collapse_recents(ungrouped, self.shown_session_limit(&self.sidebar_snapshot.workspace_id))
        };
        let shown_count = shown.len();
        rows.extend(shown.into_iter().map(session_row));
        if !filtered {
            rows.extend(self.show_more_row(&self.sidebar_snapshot.workspace_id, shown_count, hidden));
        }
        rows
    }

    pub(super) fn current_groups<'a>(&self, cx: &'a App) -> &'a [SessionFolder] {
        self.model.read(cx).session_groups(&self.sidebar_snapshot.workspace_id).unwrap_or_default()
    }

    pub(in super::super) fn toggle_group(&mut self, group_id: String, cx: &mut Context<Self>) {
        if !self.collapsed_groups.remove(&group_id) {
            self.collapsed_groups.insert(group_id);
        }
        self.rebuild_rows(cx);
        cx.notify();
    }

    pub(super) fn resize_virtual_rows(&mut self, controls: ControlHeights) {
        self.item_sizes = Rc::new(self.rows.iter().map(|row| size(VIRTUAL_ROW_WIDTH, row.height(controls))).collect());
        self.item_control_heights = controls;
    }
}
