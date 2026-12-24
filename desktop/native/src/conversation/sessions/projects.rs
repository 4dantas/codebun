use crate::design::glyph::Glyph;
use crate::shell::project_editor::{ProjectTarget, edit_project_label, locate_folder_label, missing_project_badge, missing_project_tooltip, open_project_editor};
use super::*;
use super::sections::SidebarDragPreview;

pub(super) struct ProjectFolders<'a> {
    pub current: Option<&'a ProjectSummary>,
    pub listed: Vec<&'a ProjectSummary>,
    pub archived: Vec<&'a ProjectSummary>,
    pub running_by_workspace: Vec<Vec<&'a BackgroundSession>>,
    pub unlisted_running: Vec<Vec<&'a BackgroundSession>>,
    pub independent_running: Vec<&'a BackgroundSession>,
}

impl<'a> ProjectFolders<'a> {
    pub fn running_in(&self, workspace_id: &str) -> &[&'a BackgroundSession] {
        self.running_by_workspace
            .iter()
            .find(|group| group[0].workspace_id == workspace_id)
            .map_or(&[], Vec::as_slice)
    }
}

pub(super) fn project_folders<'a>(
    projects: &'a [ProjectSummary],
    background: &'a [BackgroundSession],
    here: &str,
) -> ProjectFolders<'a> {
    let (independent_groups, groups): (Vec<_>, Vec<_>) = elsewhere_by_workspace(background, here)
        .into_iter()
        .partition(|group| group[0].workspace_id == Model::INDEPENDENT_WORKSPACE_ID);
    let running_ids: Vec<&str> = groups.iter()
        .filter(|group| group.iter().any(|session| background_state(session).is_active()))
        .map(|group| group[0].workspace_id.as_str()).collect();
    let is_running = |project: &ProjectSummary| running_ids.contains(&project.workspace_id.as_str());
    let is_current = |project: &ProjectSummary| project.current || project.workspace_id == here;
    let current = projects.iter().find(|project| is_current(project));
    let listed = projects.iter().filter(|project| is_current(project) || !project.archived || is_running(project)).collect();
    let archived = projects.iter().filter(|project| !is_current(project) && project.archived && !is_running(project)).collect();
    let (running_by_workspace, unlisted_running) = groups
        .into_iter()
        .partition(|group| projects.iter().any(|project| project.workspace_id == group[0].workspace_id));
    ProjectFolders {
        current,
        listed,
        archived,
        running_by_workspace,
        unlisted_running,
        independent_running: independent_groups.into_iter().flatten().collect(),
    }
}

pub(super) struct ListedPage {
    pub rows: Vec<VirtualRow>,
    pub shown_recents: usize,
    pub hidden: usize,
}

pub(super) struct ListedProject<'a> {
    pub home: &'a SessionHome,
    pub history: &'a [SessionSummary],
    pub background: &'a [&'a BackgroundSession],
}

pub(super) fn listed_session_page(
    project: ListedProject<'_>,
    limit: usize,
    matches: impl Fn(&ResolvedSession) -> bool,
) -> ListedPage {
    let ListedProject { home, history, background } = project;
    let stored: HashMap<_, _> = history.iter().map(|session| (session.id.as_str(), session)).collect();
    let live: HashMap<_, _> = background.iter().map(|&session| (session.id.as_str(), session)).collect();
    let resolved: Vec<_> = history.iter().filter_map(|summary| {
        let status = live.get(summary.id.as_str()).copied();
        let active = status.filter(|session| background_state(session).is_active());
        let session = resolve_session(summary, false, None, active);
        (status.is_some() || matches(&session)).then_some(session)
    }).collect();
    let (starred, recents) = partition_sidebar_sections(&resolved);
    let (shown, hidden) = visible_recents(recents, limit, |session| live.contains_key(session.id.as_str()));
    let shown_recents = shown.len();
    let mut rows: Vec<_> = background.iter()
        .filter(|session| !stored.contains_key(session.id.as_str()))
        .map(|session| VirtualRow::ElsewhereSession((*session).clone()))
        .collect();
    rows.extend(starred.into_iter().chain(shown).map(|session| {
        let key = session.id.as_str();
        match live.get(key) {
            Some(background) => VirtualRow::ElsewhereSession((*background).clone()),
            None => VirtualRow::ListedSession { session: stored[key].clone(), home: home.clone() },
        }
    }));
    ListedPage { rows, shown_recents, hidden }
}

fn folder_header_frame(theme: &Theme) -> Div {
    div().h(theme.control.md + PROJECT_TOP_GAP).w_full().pt(PROJECT_TOP_GAP)
}

fn folder_actions(menu: Option<AnyElement>, new_session: AnyElement, window: &Window) -> Div {
    let add = div().child(new_session)
        .when(!window.last_input_was_keyboard(), |button| button.invisible().group_hover("sessions-disclosure", |style| style.visible()));
    div().flex().flex_shrink_0().items_center().children(menu).child(add)
}

fn project_label(name: impl Into<SharedString>, path: Option<String>) -> Stateful<Div> {
    div().id("project-label").min_w_0().flex_1().truncate().child(name.into())
        .when_some(path, |label, path| label.tooltip(crate::design::key_badge::path_tooltip(path)))
}

fn folder_chevron(is_expanded: bool, theme: &Theme) -> Glyph {
    kit::icon(if is_expanded { "ChevronDown" } else { "ChevronRight" }, theme.icon.xs, theme.muted)
}

#[derive(Clone)]
struct ProjectMenuTarget {
    view: WeakEntity<SessionsView>,
    project: ProjectSummary,
    locale: String,
}

#[derive(Clone)]
struct ProjectDrag {
    workspace_id: String,
    space_id: String,
    position: usize,
}

impl ProjectDrag {
    fn can_drop_on(&self, target: &Self) -> bool {
        self.space_id == target.space_id && self.workspace_id != target.workspace_id
    }
}

impl SessionsView {
    pub(super) fn sidebar_tree_rows(&self, current_session_rows: Vec<VirtualRow>, summary: FolderSummary, cx: &App) -> Vec<VirtualRow> {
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
                self.push_listed_session_rows(rows, &SessionHome::independent(), "", &folders.independent_running, cx);
            }
        };
        let append_projects = |rows: &mut Vec<VirtualRow>| {
            if !is_independent && folders.current.is_none() && !snapshot.shows_another_space() && !snapshot.workspace_id.is_empty() {
                self.push_current_project_rows(rows, None, project_sessions.take().unwrap_or_default(), summary);
            }
            for project in &folders.listed {
                if folders.current.is_some_and(|current| std::ptr::eq(current, *project)) {
                    self.push_current_project_rows(rows, Some(project), project_sessions.take().unwrap_or_default(), summary);
                } else {
                    self.push_project_folder_rows(rows, project, folders.running_in(&project.workspace_id), cx);
                }
            }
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
        };
        self.sections.append_in_order(&mut rows, append_sessions, append_projects);
        rows
    }

    fn push_current_project_rows(&self, rows: &mut Vec<VirtualRow>, current: Option<&ProjectSummary>, session_rows: Vec<VirtualRow>, summary: FolderSummary) {
        let snapshot = &self.sidebar_snapshot;
        rows.push(VirtualRow::CurrentProject {
            summary,
            name: current.map_or(snapshot.workspace_name.clone(), |project| project.name.clone()).into(),
            path: current.map(|project| project.path.clone())
                .or_else(|| snapshot.workspace_source.clone())
                .or_else(|| snapshot.workspace_folders.first().map(|folder| folder.path.clone())),
        });
        if self.is_current_project_collapsed || current.is_some_and(|project| project.missing) {
            return;
        }
        rows.extend(session_rows);
    }

    fn push_project_folder_rows(&self, rows: &mut Vec<VirtualRow>, project: &ProjectSummary, running: &[&BackgroundSession], cx: &App) {
        let cached_sessions = self.model.read(cx).project_sessions(&project.path);
        let summary = FolderSummary::from_background(running, cached_sessions.and_then(|sessions| sessions.as_deref().ok()));
        rows.push(VirtualRow::ProjectFolder { project: project.clone(), summary });
        if project.missing || !self.expanded_projects.contains(&project.path) {
            return;
        }
        self.push_listed_session_rows(rows, &SessionHome::of_project(project), &project.name, running, cx);
    }

    fn push_listed_session_rows(&self, rows: &mut Vec<VirtualRow>, home: &SessionHome, search_name: &str, running: &[&BackgroundSession], cx: &App) {
        let shows_running = !matches!(self.filter, SessionFilter::Archived | SessionFilter::Snoozed);
        let background = if shows_running { running } else { &[] };
        let sessions = self.model.read(cx).project_sessions(&home.path);
        if let Some(Ok(sessions)) = sessions {
            let limit = self.shown_session_limit(&home.workspace_id);
            let project = ListedProject { home, history: sessions, background };
            let page = listed_session_page(project, limit, |session| {
                matches_session(session, &self.query, self.filter, search_name, &self.sidebar_snapshot.agents)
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

    pub(super) fn render_project_hint(&self, text: SharedString, cx: &App) -> Div {
        let theme = Theme::global(cx);
        tree_row(theme).child(
            div()
                .h(theme.control.sm)
                .pl(NESTED_ROW_INDENT + px(8.0))
                .flex()
                .items_center()
                .text_size(theme.text_xs.size)
                .text_color(theme.subtle)
                .child(div().min_w_0().truncate().child(text)),
        )
    }

    fn draggable_project_header(&self, header: Stateful<Div>, project: &ProjectSummary, cx: &Context<Self>) -> Stateful<Div> {
        if project.archived || self.is_busy() {
            return header;
        }
        let snapshot = &self.sidebar_snapshot;
        let Some(position) = snapshot.projects.iter().position(|entry| entry.workspace_id == project.workspace_id) else {
            return header;
        };
        let target = ProjectDrag {
            workspace_id: project.workspace_id.clone(),
            space_id: snapshot.project_spaces.selected_id.clone(),
            position,
        };
        let destination = target.clone();
        let title = SharedString::from(project.name.clone());
        let theme = Theme::global(cx);
        let (highlight, accent) = (theme.active, theme.accent);
        header.cursor(CursorStyle::OpenHand)
            .on_drag(target.clone(), move |_, cursor_offset, _, cx| {
                cx.new(|_| SidebarDragPreview { title: title.clone(), cursor_offset })
            })
            .drag_over::<ProjectDrag>(move |style, dragged, _, _| {
                if !dragged.can_drop_on(&target) {
                    return style;
                }
                let marker = style.bg(highlight).border_color(accent);
                if dragged.position < position { marker.border_b_2() } else { marker.border_t_2() }
            })
            .on_drop(cx.listener(move |this, dragged: &ProjectDrag, window, cx| {
                if dragged.can_drop_on(&destination) {
                    this.run_act("projectReorder", json!({
                        "workspaceId": dragged.workspace_id,
                        "targetWorkspaceId": destination.workspace_id,
                        "spaceId": destination.space_id,
                    }), window, cx);
                }
            }))
    }

    pub(super) fn render_current_project(&self, name: SharedString, path: Option<String>, summary: FolderSummary, window: &Window, cx: &mut Context<Self>) -> Div {
        let current = self.sidebar_snapshot.projects.iter()
            .find(|project| path.as_deref() == Some(project.path.as_str()));
        if let Some(project) = current.filter(|project| project.missing) {
            let row = self.render_missing_project(project, cx);
            return folder_header_frame(Theme::global(cx)).child(row);
        }
        let new_session_button = self.new_session_button("project-current", None, cx);
        let menu_button = current.map(|project| self.project_menu_button(project, cx));
        let theme = Theme::global(cx);
        let is_expanded = !self.is_current_project_collapsed;
        let header = project_row("project-current", theme)
            .when_some(current, |header, project| self.draggable_project_header(header, project, cx))
            .group("sessions-disclosure")
            .role(Role::Button)
            .tab_index(0)
            .focus_visible(|style| style.bg(theme.active))
            .aria_label(summary.folder_label(&name, is_expanded, &self.sidebar_snapshot.locale))
            .aria_expanded(is_expanded)
            .text_color(theme.fg)
            .font_weight(FontWeight::MEDIUM)
            .hover(|style| style.bg(theme.hover))
            .on_click(cx.listener(|this, _, _, cx| {
                this.is_current_project_collapsed = !this.is_current_project_collapsed;
                this.rebuild_rows(cx);
                cx.notify();
            }))
            .child(kit::icon(if is_expanded { "FolderOpen" } else { "Folder" }, theme.icon.sm, theme.accent))
            .child(project_label(name, path))
            .children(summary.collapsed_details(is_expanded, theme))
            .child(folder_actions(menu_button, new_session_button, window))
            .child(folder_chevron(is_expanded, theme));
        folder_header_frame(theme).child(header.relative().h(theme.control.md))
    }

    pub(super) fn render_project_header(&self, project: &ProjectSummary, summary: FolderSummary, window: &Window, cx: &mut Context<Self>) -> Div {
        let is_expanded = self.expanded_projects.contains(&project.path);
        if project.missing {
            let row = self.render_missing_project(project, cx);
            return folder_header_frame(Theme::global(cx)).child(row);
        }
        let menu_button = self.project_menu_button(project, cx);
        let new_session_button = self.new_session_button(&project.path, Some(project.path.clone()), cx);
        let theme = Theme::global(cx);
        let path = project.path.clone();
        let tip = project.path.clone();
        let header = project_row(SharedString::from(format!("project:{}", project.path)), theme);
        let header = self.draggable_project_header(header, project, cx)
            .group("sessions-disclosure")
            .role(Role::Button)
            .tab_index(0)
            .focus_visible(|style| style.bg(theme.active))
            .aria_label(summary.folder_label(&project.name, is_expanded, &self.sidebar_snapshot.locale))
            .aria_expanded(is_expanded)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .hover(|style| style.bg(theme.hover).text_color(theme.fg))
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                this.toggle_project(path.clone(), cx);
                let is_double_click = event.click_count() == 2;
                if is_double_click && !this.is_busy() {
                    this.run_change("workspaceOpen", json!({ "path": path }), window, cx);
                }
            }))
            .child(kit::icon(if is_expanded { "FolderOpen" } else { "Folder" }, theme.icon.sm, theme.subtle))
            .child(project_label(project.name.clone(), Some(tip)))
            .children(summary.collapsed_details(is_expanded, theme))
            .child(folder_actions(Some(menu_button), new_session_button, window))
            .child(folder_chevron(is_expanded, theme));
        folder_header_frame(theme).child(header.relative().h(theme.control.md))
    }

    fn render_missing_project(&self, project: &ProjectSummary, cx: &mut Context<Self>) -> Stateful<Div> {
        let menu = self.project_menu_button(project, cx);
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let path = project.path.clone();
        let header = project_row(SharedString::from(format!("project-missing:{path}")), theme);
        self.draggable_project_header(header, project, cx)
            .h(theme.control.md)
            .text_color(theme.muted)
            .child(
                div().id("locate-project-folder").role(Role::Button).tab_index(0)
                    .aria_label(format!("{} · {}", locate_folder_label(locale), project.name))
                    .flex().flex_1().min_w_0().h_full().items_center().gap(px(8.0))
                    .rounded(theme.radius).hover(|style| style.bg(theme.hover))
                    .tooltip(crate::shell::tooltip(missing_project_tooltip(locale)))
                    .on_click(cx.listener(move |this, _, window, cx| {
                        this.run_act("projectRelocate", json!({ "path": path }), window, cx);
                    }))
                    .child(kit::icon("Folder", theme.icon.sm, theme.muted))
                    .child(div().min_w_0().flex_1().truncate().child(project.name.clone()))
                    .child(missing_project_badge(locale, theme)),
            )
            .child(menu)
    }

    fn new_session_button(&self, row_key: &str, workspace_path: Option<String>, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx).clone();
        let label = pick(&self.sidebar_snapshot.locale, "Nova sessão neste projeto", "New session in this project");
        let input = workspace_path.map_or(Value::Null, |path| json!({ "path": path }));
        kit::disabled_icon_button(
            kit::IconButton::new(SharedString::from(format!("project-new-session:{row_key}")), "Plus", label, &theme)
                .stop_mouse_down_propagation(),
            self.is_busy(),
            cx.listener(move |this, _, window, cx| {
                cx.stop_propagation();
                this.run_act("sessionNew", input.clone(), window, cx);
            }),
        )
        .into_any_element()
    }

    fn project_menu_button(&self, project: &ProjectSummary, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let label = pick(locale, "Ações do projeto", "Project actions");
        let target = ProjectMenuTarget {
            view: cx.entity().downgrade(),
            project: project.clone(),
            locale: locale.clone(),
        };
        Button::new(SharedString::from(format!("project-menu:{}", target.project.path)))
            .ghost()
            .small()
            .size(theme.control.xs)
            .rounded(theme.radius_md)
            .p_0()
            .disabled(self.is_busy())
            .accessibility_label(format!("{label} · {}", project.name))
            .tooltip(label)
            .child(kit::icon("Ellipsis", theme.icon.sm, theme.muted))
            .dropdown_menu_with_anchor(Anchor::BottomRight, move |menu, window, cx| {
                project_actions_menu(menu, &target, window, cx)
            })
            .into_any_element()
    }

    pub(super) fn render_listed_session_row(&mut self, session: &SessionSummary, home: &SessionHome, window: &Window, cx: &mut Context<Self>) -> Div {
        let row_key = project_session_key(&session.id);
        let focus = self.session_row_focus(&row_key, cx).open.clone();
        let is_focused = focus.is_focused(window) && window.last_input_was_keyboard();
        let rename_input = self.render_rename_input(cx).filter(|_| self.is_renaming(&row_key));
        let is_renaming = rename_input.is_some();
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let busy = self.is_busy();
        let title = if session.title.is_empty() { pick(locale, "Sem título", "Untitled").to_owned() } else { session.title.clone() };
        let is_locked = session.held_elsewhere;
        let snooze = snooze_tooltip(session.snoozed == Some(true), session.snoozed_until.as_deref(), locale);
        let tip = [Some(title.clone()), is_locked.then(|| held_elsewhere_label(locale).to_owned()), snooze]
            .into_iter().flatten().collect::<Vec<_>>().join(" · ");
        let updated = format_relative(session.updated_at.as_deref().unwrap_or(&session.created_at), locale, self.now_ms);
        let session_id = session.id.clone();
        let target = SessionMenuTarget::other(&self.model, session, &home.workspace_id, &home.path);
        let menu_target = target.clone();
        let row = project_row(row_key.clone(), theme)
            .pl(NESTED_ROW_INDENT + px(8.0))
            .when(is_focused, |row| row.bg(theme.chrome))
            .hover(|style| style.bg(theme.hover))
            .child(
                div().id("open-project-session").flex().flex_1().min_w_0().h_full().items_center().gap(px(8.0))
                    .tooltip(crate::shell::tooltip(tip))
                    .when(is_locked, |row| row.text_color(theme.muted))
                    .when(!busy && !is_locked && !is_renaming, |row| self.draggable_session(row, &target, &title).track_focus(&focus).tab_stop(true).on_click(cx.listener(move |this, _, window, cx| {
                        this.run_act("sessionOpen", json!({ "id": session_id }), window, cx);
                    })))
                    .child(render_engine_mark(&session.engine, theme.icon.sm, is_locked, theme))
                    .child(rename_input.unwrap_or_else(|| div().min_w_0().flex_1().truncate().child(title)))
                    .when(!is_renaming, |row| row.child(relative_time_label(updated, theme))),
            )
            .child(session_menu_button("actions", target, busy, cx))
            .context_menu(move |menu, window, cx| session_actions_menu(menu, &menu_target, window, cx));
        tree_row(theme).child(row)
    }

    pub(super) fn render_archived_projects_toggle(&self, count: usize, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let label = format!("{} ({count})", pick(locale, "Arquivados", "Archived"));
        let header = project_row("projects-archived", theme)
            .group("sessions-disclosure")
            .role(Role::Button)
            .tab_index(0)
            .focus_visible(|style| style.bg(theme.active).text_color(theme.fg))
            .aria_label(label.clone())
            .aria_expanded(self.archived_projects_open)
            .text_color(theme.subtle)
            .hover(|style| style.bg(theme.hover).text_color(theme.fg))
            .on_click(cx.listener(|this, _, _, cx| {
                this.archived_projects_open = !this.archived_projects_open;
                this.rebuild_rows(cx);
                cx.notify();
            }))
            .child(kit::icon("Archive", theme.icon.sm, theme.subtle))
            .child(div().min_w_0().flex_1().truncate().child(label))
            .child(disclosure_indicator(self.archived_projects_open, theme.muted, theme));
        tree_row(theme).child(header)
    }

    pub(super) fn render_archived_project(&self, project: &ProjectSummary, cx: &mut Context<Self>) -> Div {
        if project.missing {
            let row = self.render_missing_project(project, cx);
            let theme = Theme::global(cx);
            return tree_row(theme).child(row.h(theme.control.sm));
        }
        let menu_button = self.project_menu_button(project, cx);
        let theme = Theme::global(cx);
        let tip = project.path.clone();
        let row = project_row(SharedString::from(format!("project-archived:{}", project.path)), theme)
            .group("sessions-disclosure")
            .pl(NESTED_ROW_INDENT + px(8.0))
            .text_color(theme.muted)
            .child(kit::icon("Folder", theme.icon.sm, theme.subtle))
            .child(project_label(project.name.clone(), Some(tip)))
            .child(menu_button);
        tree_row(theme).child(row)
    }

    pub(super) fn render_unlisted_workspace(&self, first: &BackgroundSession, cx: &mut Context<Self>) -> Div {
        let busy = self.is_busy();
        let theme = Theme::global(cx);
        let path = first.workspace_path.clone();
        let tip = path.clone().unwrap_or_else(|| first.workspace.clone());
        let header = project_row(SharedString::from(format!("elsewhere-ws:{}", first.workspace_id)), theme)
            .text_color(theme.muted)
            .child(kit::icon("FolderOpen", theme.icon.sm, theme.subtle))
            .child(project_label(first.workspace.clone(), Some(tip)))
            .when_some(path.filter(|_| !busy), |heading, path| {
                heading.hover(|style| style.bg(theme.hover).text_color(theme.fg)).on_click(cx.listener(move |this, _, window, cx| {
                    this.run_change("workspaceOpen", json!({ "path": path }), window, cx);
                }))
            });
        tree_row(theme).child(header)
    }

    pub(super) fn render_elsewhere_row(
        &mut self,
        session: &BackgroundSession,
        window: &Window,
        cx: &mut Context<Self>,
    ) -> Div {
        let row_key = elsewhere_session_key(&session.id);
        let focus = self.session_row_focus(&row_key, cx).open.clone();
        let is_focused = focus.is_focused(window) && window.last_input_was_keyboard();
        let rename_input = self.render_rename_input(cx).filter(|_| self.is_renaming(&row_key));
        let is_renaming = rename_input.is_some();
        let busy = self.is_busy();
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let title = if session.title.is_empty() {
            pick(locale, "Sem título", "Untitled").to_owned()
        } else {
            session.title.clone()
        };
        let state = background_state(session);
        let tip = match state {
            SessionState::Waiting => format!("{title} · {}", pick(locale, "aguardando você", "waiting for you")),
            SessionState::Finished => format!("{title} · {}", pick(locale, "concluída", "finished")),
            SessionState::Failed => format!("{title} · {}", pick(locale, "falhou", "failed")),
            _ => title.clone(),
        };
        let elapsed = if state == SessionState::Running {
            elapsed_label(session.started_at.as_deref(), self.now_ms)
        } else {
            String::new()
        };
        let id = session.id.clone();

        let target = SessionMenuTarget::background(&self.model, session, cx);
        let tip = [Some(tip), target.snooze_tooltip(locale)].into_iter().flatten().collect::<Vec<_>>().join(" · ");
        let status = background_status(state, elapsed, theme);
        let menu_target = target.clone();
        let row = div()
            .id(row_key.clone())
            .when(is_focused, |row| row.bg(theme.chrome))
            .h(theme.control.sm)
            .w_full()
            .pl(NESTED_ROW_INDENT + px(8.0))
            .pr(px(8.0))
            .rounded(theme.radius)
            .flex()
            .items_center()
            .gap(px(8.0))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .hover(|style| style.bg(theme.hover))
            .child(
                div().id("open-background-session").flex().flex_1().min_w_0().h_full().items_center().gap(px(8.0))
                    .tooltip(crate::shell::tooltip(tip))
                    .when(!busy && !is_renaming, |row| self.draggable_session(row, &target, &title).track_focus(&focus).tab_stop(true).on_click(cx.listener(move |this, _, window, cx| {
                        this.run_act("sessionOpen", json!({ "id": id }), window, cx);
                    })))
                    .child(render_engine_mark(&session.engine, theme.icon.sm, false, theme))
                    .child(rename_input.unwrap_or_else(|| div().min_w_0().flex_1().truncate().text_color(theme.fg).child(title)))
                    .child(status),
            )
            .child(session_menu_button("actions", target, busy, cx))
            .context_menu(move |menu, window, cx| session_actions_menu(menu, &menu_target, window, cx));
        tree_row(theme).child(row)
    }

    pub(super) fn remember_project_expansion(&mut self) {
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

    fn toggle_project(&mut self, path: String, cx: &mut Context<Self>) {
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

    pub(super) fn refresh_expanded_projects(&mut self, cx: &mut Context<Self>) {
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

    pub(super) fn ensure_independent_sessions(&self, cx: &mut Context<Self>) {
        let snapshot = &self.sidebar_snapshot;
        if !snapshot.workspace_id.is_empty() && !snapshot.is_in_independent_workspace() {
            self.model.update(cx, |model, cx| model.ensure_project_sessions(Model::INDEPENDENT_SESSIONS_PATH.to_owned(), cx));
        }
    }

    pub(super) fn ensure_background_projects(&self, cx: &mut Context<Self>) {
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

fn background_status(state: SessionState, elapsed: String, theme: &Theme) -> AnyElement {
    let icon = match state {
        SessionState::Waiting => Some(("CircleAlert", theme.warning)),
        SessionState::Finished => Some(("CheckCircle2", theme.success)),
        SessionState::Failed => Some(("CircleAlert", theme.error)),
        _ => None,
    };
    if let Some((icon, color)) = icon {
        return kit::icon(icon, theme.icon.sm, color).into_any_element();
    }
    div().flex_shrink_0().flex().items_center().gap(px(4.0))
        .font_family(theme.mono.clone()).text_size(theme.text_xs.size).text_color(theme.info)
        .child(activity_dot(false, theme))
        .when(!elapsed.is_empty(), |row| row.child(elapsed))
        .into_any_element()
}

fn project_target(project: &ProjectSummary) -> ProjectTarget {
    ProjectTarget { path: project.path.clone(), name: project.name.clone() }
}

pub(super) fn tree_row(theme: &Theme) -> Div {
    div().h(theme.control.sm + ROW_GAP).w_full().pb(ROW_GAP)
}

fn relative_time_label(label: String, theme: &Theme) -> impl IntoElement {
    div()
        .flex_shrink_0()
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.subtle)
        .child(label)
}

pub(super) fn project_row(id: impl Into<ElementId>, theme: &Theme) -> Stateful<Div> {
    div()
        .id(id)
        .h(theme.control.sm)
        .w_full()
        .px(px(8.0))
        .rounded(theme.radius)
        .flex()
        .items_center()
        .gap(px(8.0))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
}

fn project_actions_menu(menu: PopupMenu, target: &ProjectMenuTarget, window: &mut Window, cx: &mut Context<PopupMenu>) -> PopupMenu {
    let theme = &Theme::global(cx).clone();
    let locale = &target.locale;
    let edit_view = target.view.clone();
    let project = project_target(&target.project);
    let menu = if target.project.missing {
        menu.item(PopupMenuItem::new(locate_folder_label(locale))
            .icon(project_menu_icon("FolderOpen", theme))
            .on_click(project_command_on_click(target, "projectRelocate", json!({ "path": target.project.path }))))
    } else if target.project.current {
        menu
    } else {
        menu.item(PopupMenuItem::new(pick(locale, "Abrir projeto", "Open project"))
            .icon(project_menu_icon("FolderOpen", theme))
            .on_click(project_command_on_click(target, "workspaceOpen", json!({ "path": target.project.path }))))
    };
    let menu = menu.item(
        PopupMenuItem::new(edit_project_label(locale))
            .icon(project_menu_icon("Pencil", theme))
            .on_click(move |_, window, cx| {
                if let Some(view) = edit_view.upgrade() {
                    open_project_editor(view.read(cx).model.clone(), project.clone(), window, cx);
                }
            }),
    );
    let menu = append_archive_action(menu, target, target.project.archived, theme);
    let menu = append_space_destinations(menu, target, window, cx);
    append_removal_action(menu, target, theme)
}

fn append_space_destinations(menu: PopupMenu, target: &ProjectMenuTarget, window: &mut Window, cx: &mut Context<PopupMenu>) -> PopupMenu {
    let Some(view) = target.view.upgrade() else { return menu };
    let snapshot = &view.read(cx).sidebar_snapshot;
    let spaces = snapshot.project_spaces.spaces.clone();
    if spaces.len() < 2 { return menu; }
    let label = pick(&target.locale, "Mover para espaço", "Move to space");
    let icon = project_menu_icon("Layers", Theme::global(cx));
    let target = target.clone();
    menu.submenu_with_icon(Some(icon), label, window, cx, move |menu, _, cx| {
        spaces.iter().fold(menu, |menu, space| {
            let current = space.workspace_ids.contains(&target.project.workspace_id);
            let input = json!({ "path": target.project.path, "spaceId": space.id });
            let theme = Theme::global(cx);
            let icon = if current { project_menu_icon("Check", theme) } else { space.menu_icon(theme) };
            menu.item(PopupMenuItem::new(space.label(&target.locale))
                .icon(icon).checked(current).disabled(current)
                .on_click(project_command_on_click(&target, "projectMoveToSpace", input)))
        })
    })
}

fn append_archive_action(menu: PopupMenu, target: &ProjectMenuTarget, is_archived: bool, theme: &Theme) -> PopupMenu {
    let locale = &target.locale;
    let (archive_label, archive_icon) = if is_archived {
        (pick(locale, "Desarquivar projeto", "Unarchive project"), "ArchiveRestore")
    } else {
        (pick(locale, "Arquivar projeto", "Archive project"), "Archive")
    };
    menu.item(
        PopupMenuItem::new(archive_label)
            .icon(project_menu_icon(archive_icon, theme))
            .on_click(project_command_on_click(target, "projectArchive", json!({ "path": target.project.path, "workspaceId": target.project.workspace_id, "archived": !is_archived }))),
    )
}

fn append_removal_action(menu: PopupMenu, target: &ProjectMenuTarget, theme: &Theme) -> PopupMenu {
    let locale = &target.locale;
    let removal = target.clone();
    menu.item(PopupMenuItem::separator())
    .item(
        PopupMenuItem::new(pick(locale, "Remover projeto…", "Remove project…"))
            .icon(project_menu_icon("Trash2", theme))
            .on_click(move |_, window, cx| {
                let view = removal.view.clone();
                let input = json!({ "path": removal.project.path, "workspaceId": removal.project.workspace_id });
                confirm_remove_project(&removal.project, &removal.locale, window, cx, move |window, cx| {
                    if let Some(view) = view.upgrade() {
                        view.update(cx, |this, cx| this.run_act("projectRemove", input.clone(), window, cx));
                    }
                });
            }),
    )
}

fn project_menu_icon(name: &str, theme: &Theme) -> Icon {
    Icon::default().path(kit::icon_path(name)).with_size(theme.icon.md)
}

fn project_command_on_click(target: &ProjectMenuTarget, command: &'static str, input: Value) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static {
    let view = target.view.clone();
    move |_, window, cx| {
        if let Some(view) = view.upgrade() {
            view.update(cx, |this, cx| {
                if matches!(command, "projectRelocate" | "projectArchive") {
                    this.run_act(command, input.clone(), window, cx);
                } else {
                    this.run_change(command, input.clone(), window, cx);
                }
            });
        }
    }
}
