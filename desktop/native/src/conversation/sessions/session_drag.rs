use super::sections::SidebarDragPreview;
use super::*;

pub(super) fn drop_destination<'a>(row: &VirtualRow, snapshot: &'a SidebarSnapshot) -> Option<&'a ProjectSummary> {
    let workspace_id = match row {
        VirtualRow::ProjectFolder { project, .. } => &project.workspace_id,
        VirtualRow::ListedSession { home, .. } => &home.workspace_id,
        VirtualRow::ElsewhereSession(session) => &session.workspace_id,
        VirtualRow::ShowMore { workspace_id, .. } => workspace_id,
        VirtualRow::CurrentProject { .. } | VirtualRow::SessionRow { .. } | VirtualRow::GroupHeader { .. } => &snapshot.workspace_id,
        _ => return None,
    };
    snapshot.projects.iter().find(|project| &project.workspace_id == workspace_id && project.accepts_sessions())
}

impl SessionsView {
    pub(super) fn draggable_session(&self, element: Stateful<Div>, session: &SessionMenuTarget, title: &str) -> Stateful<Div> {
        if self.is_busy() || !session.is_independent() {
            return element;
        }
        let title = SharedString::from(title.to_owned());
        element.on_drag(session.clone(), move |_, cursor_offset, _, cx| {
            cx.new(|_| SidebarDragPreview { title: title.clone(), cursor_offset })
        })
    }

    pub(super) fn accept_dropped_session(&self, row_index: usize, element: AnyElement, cx: &mut Context<Self>) -> AnyElement {
        let destination = self.rows.get(row_index).and_then(|row| drop_destination(row, &self.sidebar_snapshot)).cloned();
        let destination_id = destination.as_ref().map(|project| project.workspace_id.clone());
        let is_aimed_at = cx.has_active_drag() && destination_id.is_some() && self.drop_project_id == destination_id;
        div()
            .w_full()
            .when(is_aimed_at, |row| row.bg(Theme::global(cx).active))
            .on_drag_move(cx.listener(move |this, event: &DragMoveEvent<SessionMenuTarget>, _, cx| {
                if event.bounds.contains(&event.event.position) {
                    this.aim_session_at(destination_id.clone(), cx);
                }
            }))
            .when_some(destination, |row, project| {
                row.on_drop(cx.listener(move |this, session: &SessionMenuTarget, window, cx| {
                    this.aim_session_at(None, cx);
                    session.move_to_project(&project.path, window, cx);
                }))
            })
            .child(element)
            .into_any_element()
    }

    pub(super) fn aim_session_at(&mut self, project_id: Option<String>, cx: &mut Context<Self>) {
        if self.drop_project_id != project_id {
            self.drop_project_id = project_id;
            cx.notify();
        }
    }
}
