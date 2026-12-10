use super::*;

pub(super) struct ProjectFolders<'a> {
    pub current: Option<&'a ProjectSummary>,
    pub listed: Vec<&'a ProjectSummary>,
    pub archived: Vec<&'a ProjectSummary>,
    pub running_by_workspace: Vec<Vec<&'a BackgroundSession>>,
    pub unlisted_running: Vec<Vec<&'a BackgroundSession>>,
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
    let groups = elsewhere_by_workspace(background, here);
    let running_ids: Vec<&str> = groups.iter().map(|group| group[0].workspace_id.as_str()).collect();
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
    }
}

fn folder_header_frame(theme: &Theme) -> Div {
    div().h(theme.control.md + PROJECT_TOP_GAP).w_full().pt(PROJECT_TOP_GAP)
}

fn folder_actions(menu: Option<AnyElement>, new_session: AnyElement, window: &Window, theme: &Theme) -> Div {
    let buttons = div().flex().items_center().children(menu).child(new_session);
    if window.last_input_was_keyboard() {
        return buttons;
    }
    div().absolute().right(theme.icon.xs + px(12.0)).h_full().flex().items_center()
        .invisible().group_hover("sessions-disclosure", |style| style.visible())
        .child(buttons.bg(theme.hover))
}

fn folder_chevron(is_expanded: bool, theme: &Theme) -> Svg {
    kit::icon(if is_expanded { "ChevronDown" } else { "ChevronRight" }, theme.icon.xs, theme.muted)
}

#[derive(Clone)]
struct ProjectMenuTarget {
    view: WeakEntity<SessionsView>,
    path: String,
    name: String,
    locale: String,
    archived: bool,
}

impl SessionsView {
    pub(super) fn project_tree_rows(&self, current_session_rows: Vec<VirtualRow>, summary: FolderSummary) -> Vec<VirtualRow> {
        let snapshot = &self.sidebar_snapshot;
        let background: Vec<BackgroundSession> = snapshot.background.iter().chain(&self.finished_elsewhere).cloned().collect();
        let folders = project_folders(&snapshot.projects, &background, &snapshot.workspace_id);
        let mut rows = Vec::with_capacity(current_session_rows.len() + folders.listed.len() + 4);
        let mut current_session_rows = Some(current_session_rows);
        if folders.current.is_none() {
            self.push_current_project_rows(&mut rows, None, current_session_rows.take().unwrap_or_default(), summary);
        }
        for project in &folders.listed {
            if folders.current.is_some_and(|current| std::ptr::eq(current, *project)) {
                self.push_current_project_rows(&mut rows, Some(project), current_session_rows.take().unwrap_or_default(), summary);
            } else {
                self.push_project_folder_rows(&mut rows, project, folders.running_in(&project.workspace_id));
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
        rows
    }

    fn push_current_project_rows(&self, rows: &mut Vec<VirtualRow>, current: Option<&ProjectSummary>, session_rows: Vec<VirtualRow>, summary: FolderSummary) {
        let snapshot = &self.sidebar_snapshot;
        rows.push(VirtualRow::CurrentProject {
            summary,
            name: current.map_or(snapshot.workspace_name.clone(), |project| project.name.clone()).into(),
            path: current.map(|project| project.path.clone()).or_else(|| snapshot.workspace_source.clone()),
        });
        if self.is_current_project_collapsed {
            return;
        }
        rows.extend(session_rows);
    }

    fn push_project_folder_rows(&self, rows: &mut Vec<VirtualRow>, project: &ProjectSummary, running: &[&BackgroundSession]) {
        let cached_sessions = self.project_sessions.get(&project.path);
        let summary = FolderSummary::from_background(running, cached_sessions.and_then(|sessions| sessions.as_deref().ok()));
        rows.push(VirtualRow::ProjectFolder { project: project.clone(), summary });
        if !self.expanded_projects.contains(&project.path) {
            return;
        }
        rows.extend(running.iter().map(|session| VirtualRow::ElsewhereSession((*session).clone())));
        let locale = &self.sidebar_snapshot.locale;
        match cached_sessions {
            None => rows.push(VirtualRow::ProjectHint(pick(locale, "Carregando…", "Loading…").into())),
            Some(Err(error)) => rows.push(VirtualRow::ProjectHint(error.clone().into())),
            Some(Ok(sessions)) => {
                let idle: Vec<VirtualRow> = sessions
                    .iter()
                    .filter(|session| session.archived != Some(true) && !running.iter().any(|live| live.id == session.id))
                    .cloned()
                    .map(VirtualRow::ProjectSession)
                    .collect();
                if idle.is_empty() && running.is_empty() {
                    rows.push(VirtualRow::ProjectHint(no_conversations_hint(locale)));
                }
                let project_path = Some(project.path.clone());
                let limit = self.shown_session_limit(&project_path);
                let hidden = idle.len().saturating_sub(limit);
                let shown_count = idle.len() - hidden;
                rows.extend(idle.into_iter().take(limit));
                rows.extend(self.show_more_row(project_path, shown_count, hidden));
            }
        }
    }

    pub(super) fn render_project_hint(&self, text: SharedString, cx: &App) -> Div {
        let theme = Theme::global(cx);
        tree_row(theme).child(
            div()
                .h(theme.control.sm)
                .pl(px(28.0))
                .flex()
                .items_center()
                .text_size(theme.text_xs.size)
                .text_color(theme.subtle)
                .child(div().min_w_0().truncate().child(text)),
        )
    }

    pub(super) fn render_current_project(&self, name: SharedString, path: Option<String>, summary: FolderSummary, window: &Window, cx: &mut Context<Self>) -> Div {
        let new_session_button = self.new_session_button("project-current", None, cx);
        let theme = Theme::global(cx);
        let is_expanded = !self.is_current_project_collapsed;
        let header = project_row("project-current", theme)
            .group("sessions-disclosure")
            .role(Role::Button)
            .tab_index(0)
            .focus_visible(|style| style.bg(theme.active))
            .aria_label(summary.folder_label(&name, is_expanded, &self.sidebar_snapshot.locale))
            .aria_expanded(is_expanded)
            .text_color(theme.fg)
            .font_weight(FontWeight::MEDIUM)
            .hover(|style| style.bg(theme.hover))
            .when_some(path, |row, path| row.tooltip(crate::design::key_badge::plain_tooltip(path)))
            .on_click(cx.listener(|this, _, _, cx| {
                this.is_current_project_collapsed = !this.is_current_project_collapsed;
                this.rebuild_rows(cx);
                cx.notify();
            }))
            .child(kit::icon(if is_expanded { "FolderOpen" } else { "Folder" }, theme.icon.sm, theme.accent))
            .child(div().min_w_0().flex_1().truncate().child(name))
            .children(summary.collapsed_details(is_expanded, theme))
            .child(folder_actions(None, new_session_button, window, theme))
            .child(folder_chevron(is_expanded, theme));
        folder_header_frame(theme).child(header.relative().h(theme.control.md))
    }

    pub(super) fn render_project_header(&self, project: &ProjectSummary, summary: FolderSummary, window: &Window, cx: &mut Context<Self>) -> Div {
        let is_expanded = self.expanded_projects.contains(&project.path);
        let menu_button = self.project_menu_button(project, cx);
        let new_session_button = self.new_session_button(&project.path, Some(project.path.clone()), cx);
        let theme = Theme::global(cx);
        let path = project.path.clone();
        let tip = project.path.clone();
        let header = project_row(SharedString::from(format!("project:{}", project.path)), theme)
            .group("sessions-disclosure")
            .role(Role::Button)
            .tab_index(0)
            .focus_visible(|style| style.bg(theme.active))
            .aria_label(summary.folder_label(&project.name, is_expanded, &self.sidebar_snapshot.locale))
            .aria_expanded(is_expanded)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .hover(|style| style.bg(theme.hover).text_color(theme.fg))
            .tooltip(crate::design::key_badge::plain_tooltip(tip))
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                this.toggle_project(path.clone(), cx);
                let is_double_click = event.click_count() == 2;
                if is_double_click && !this.is_busy() {
                    this.run_change("workspaceOpen", json!({ "path": path }), window, cx);
                }
            }))
            .child(kit::icon(if is_expanded { "FolderOpen" } else { "Folder" }, theme.icon.sm, theme.subtle))
            .child(div().min_w_0().flex_1().truncate().child(project.name.clone()))
            .children(summary.collapsed_details(is_expanded, theme))
            .child(folder_actions(Some(menu_button), new_session_button, window, theme))
            .child(folder_chevron(is_expanded, theme));
        folder_header_frame(theme).child(header.relative().h(theme.control.md))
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
            path: project.path.clone(),
            name: project.name.clone(),
            locale: locale.clone(),
            archived: project.archived,
        };
        Button::new(SharedString::from(format!("project-menu:{}", project.path)))
            .ghost()
            .small()
            .size(theme.control.xs)
            .p_0()
            .disabled(self.is_busy())
            .accessibility_label(label)
            .tooltip(label)
            .child(kit::icon("Ellipsis", theme.icon.sm, theme.subtle))
            .dropdown_menu_with_anchor(Anchor::BottomRight, move |menu, _, cx| project_actions_menu(menu, &target, Theme::global(cx)))
            .into_any_element()
    }

    pub(super) fn render_project_session_row(&self, session: &SessionSummary, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let busy = self.is_busy();
        let title = if session.title.is_empty() { pick(locale, "Sem título", "Untitled").to_owned() } else { session.title.clone() };
        let is_locked = session.held_elsewhere;
        let tip = if is_locked { format!("{title} · {}", held_elsewhere_label(locale)) } else { title.clone() };
        let updated = format_relative(session.updated_at.as_deref().unwrap_or(&session.created_at), locale, self.now_ms);
        let id = session.id.clone();
        let row = project_row(SharedString::from(format!("project-session:{}", session.id)), theme)
            .pl(px(28.0))
            .tooltip(crate::design::key_badge::plain_tooltip(tip))
            .when(is_locked, |row| row.opacity(0.5))
            .when(!busy && !is_locked, |row| {
                row.hover(|style| style.bg(theme.hover)).on_click(cx.listener(move |this, _, window, cx| {
                    this.run_act("sessionOpen", json!({ "id": id }), window, cx);
                }))
            })
            .child(render_engine_mark(&session.engine, theme.icon.sm, false, theme))
            .child(div().min_w_0().flex_1().truncate().text_color(theme.fg).child(title))
            .child(relative_time_label(updated, theme));
        tree_row(theme).child(row)
    }

    pub(super) fn render_archived_projects_toggle(&self, count: usize, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let label = format!("{} ({count})", pick(locale, "Arquivados", "Archived"));
        let header = project_row("projects-archived", theme)
            .group("sessions-disclosure")
            .role(Role::Button)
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
        let menu_button = self.project_menu_button(project, cx);
        let theme = Theme::global(cx);
        let tip = project.path.clone();
        let row = project_row(SharedString::from(format!("project-archived:{}", project.path)), theme)
            .group("sessions-disclosure")
            .pl(px(28.0))
            .text_color(theme.muted)
            .tooltip(crate::design::key_badge::plain_tooltip(tip))
            .child(kit::icon("Folder", theme.icon.sm, theme.subtle))
            .child(div().min_w_0().flex_1().truncate().child(project.name.clone()))
            .child(revealed_on_row_hover(menu_button));
        tree_row(theme).child(row)
    }

    pub(super) fn render_unlisted_workspace(&self, first: &BackgroundSession, cx: &mut Context<Self>) -> Div {
        let busy = self.is_busy();
        let theme = Theme::global(cx);
        let path = first.workspace_path.clone();
        let tip = path.clone().unwrap_or_else(|| first.workspace.clone());
        let header = project_row(SharedString::from(format!("elsewhere-ws:{}", first.workspace_id)), theme)
            .text_color(theme.muted)
            .tooltip(crate::design::key_badge::plain_tooltip(tip))
            .child(kit::icon("FolderOpen", theme.icon.sm, theme.subtle))
            .child(div().min_w_0().flex_1().truncate().child(first.workspace.clone()))
            .when_some(path.filter(|_| !busy), |heading, path| {
                heading.hover(|style| style.bg(theme.hover).text_color(theme.fg)).on_click(cx.listener(move |this, _, window, cx| {
                    this.run_change("workspaceOpen", json!({ "path": path }), window, cx);
                }))
            });
        tree_row(theme).child(header)
    }

    pub(super) fn render_elsewhere_row(
        &self,
        session: &BackgroundSession,
        cx: &mut Context<Self>,
    ) -> Div {
        let busy = self.is_busy();
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let title = if session.title.is_empty() {
            pick(locale, "Sem título", "Untitled").to_owned()
        } else {
            session.title.clone()
        };
        let waiting = session.waiting || session.state.as_deref() == Some("waiting");
        let finished = is_background_finished(session);
        let tip = if waiting {
            format!("{title} · {}", pick(locale, "aguardando você", "waiting for you"))
        } else if finished {
            format!("{title} · {}", pick(locale, "concluída", "finished"))
        } else {
            title.clone()
        };
        let elapsed = if waiting || finished {
            String::new()
        } else {
            elapsed_label(session.started_at.as_deref(), self.now_ms)
        };
        let id = session.id.clone();

        let row = div()
            .id(SharedString::from(format!("elsewhere:{}", session.id)))
            .h(theme.control.sm)
            .w_full()
            .pl(px(28.0))
            .pr(px(8.0))
            .rounded(theme.radius)
            .flex()
            .items_center()
            .gap(px(8.0))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .tooltip(crate::design::key_badge::plain_tooltip(tip))
            .when(!busy, |element| {
                element.hover(|style| style.bg(theme.hover)).on_click(cx.listener(move |this, _, window, cx| {
                    this.run_act("sessionOpen", json!({ "id": id }), window, cx);
                }))
            })
            .child(render_engine_mark(&session.engine, theme.icon.sm, false, theme))
            .child(div().min_w_0().flex_1().truncate().text_color(theme.fg).child(title))
            .child(if waiting {
                kit::icon("CircleAlert", theme.icon.sm, theme.warning)
                    .into_any_element()
            } else if finished {
                kit::icon("CheckCircle2", theme.icon.sm, theme.success)
                    .into_any_element()
            } else {
                div()
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .gap(px(4.0))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .text_color(theme.info)
                    .child(activity_dot(false, theme))
                    .when(!elapsed.is_empty(), |element| element.child(elapsed))
                    .into_any_element()
            });
        tree_row(theme).child(row)
    }

    fn toggle_project(&mut self, path: String, cx: &mut Context<Self>) {
        if self.expanded_projects.remove(&path) {
            self.rebuild_rows(cx);
            cx.notify();
            return;
        }
        self.expanded_projects.insert(path.clone());
        self.fetch_project_sessions(path, cx);
        self.rebuild_rows(cx);
        cx.notify();
    }

    pub(super) fn refresh_expanded_projects(&mut self, cx: &mut Context<Self>) {
        let listed: Vec<String> = self.sidebar_snapshot.projects.iter().map(|project| project.path.clone()).collect();
        self.expanded_projects.retain(|path| listed.contains(path));
        self.project_sessions.retain(|path, _| listed.contains(path));
        for path in self.expanded_projects.clone() {
            self.fetch_project_sessions(path, cx);
        }
    }

    fn fetch_project_sessions(&mut self, path: String, cx: &mut Context<Self>) {
        let call = self.model.read(cx).call("projectSessions", json!({ "path": path }), cx);
        cx.spawn(async move |this, cx| {
            let sessions = call.await.and_then(|answer| serde_json::from_value::<Vec<SessionSummary>>(answer).map_err(|error| error.to_string()));
            let _ = this.update(cx, |this, cx| {
                if this.expanded_projects.contains(&path) {
                    this.project_sessions.insert(path, sessions);
                    this.rebuild_rows(cx);
                    cx.notify();
                }
            });
        })
        .detach();
    }
}

pub(super) fn no_conversations_hint(locale: &str) -> SharedString {
    pick(locale, "Nenhuma conversa ainda", "No conversations yet").into()
}

fn tree_row(theme: &Theme) -> Div {
    div().h(theme.control.sm + ROW_GAP).w_full().pb(ROW_GAP)
}

fn revealed_on_row_hover(child: impl IntoElement) -> Div {
    div().flex_shrink_0().opacity(0.0).group_hover("sessions-disclosure", |style| style.opacity(1.0)).child(child)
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

fn project_row(id: impl Into<ElementId>, theme: &Theme) -> Stateful<Div> {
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

fn project_actions_menu(menu: PopupMenu, target: &ProjectMenuTarget, theme: &Theme) -> PopupMenu {
    let locale = target.locale.as_str();
    let menu_icon = |name| Icon::default().path(kit::icon_path(name)).with_size(theme.icon.md);
    let run = |target: &ProjectMenuTarget, command: &'static str, input: Value| {
        let view = target.view.clone();
        move |_: &ClickEvent, window: &mut Window, cx: &mut App| {
            if let Some(view) = view.upgrade() {
                view.update(cx, |this, cx| this.run_change(command, input.clone(), window, cx));
            }
        }
    };
    let (archive_label, archive_icon) = if target.archived {
        (pick(locale, "Desarquivar projeto", "Unarchive project"), "ArchiveRestore")
    } else {
        (pick(locale, "Arquivar projeto", "Archive project"), "Archive")
    };
    let removal = target.clone();
    menu.item(
        PopupMenuItem::new(pick(locale, "Abrir projeto", "Open project"))
            .icon(menu_icon("FolderOpen"))
            .on_click(run(target, "workspaceOpen", json!({ "path": target.path }))),
    )
    .item(
        PopupMenuItem::new(archive_label)
            .icon(menu_icon(archive_icon))
            .on_click(run(target, "projectArchive", json!({ "path": target.path, "archived": !target.archived }))),
    )
    .item(PopupMenuItem::separator())
    .item(
        PopupMenuItem::new(pick(locale, "Remover projeto…", "Remove project…"))
            .icon(menu_icon("Trash2"))
            .on_click(move |_, window, cx| {
                let (view, path) = (removal.view.clone(), removal.path.clone());
                confirm_remove_project(&removal.name, &removal.locale, window, cx, move |window, cx| {
                    if let Some(view) = view.upgrade() {
                        view.update(cx, |this, cx| this.run_act("projectRemove", json!({ "path": path }), window, cx));
                    }
                });
            }),
    )
}
