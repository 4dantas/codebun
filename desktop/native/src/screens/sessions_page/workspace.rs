use super::*;

impl SessionsPage {
    pub(super) fn open_area(
        &self,
        SessionEntry { index, session, subproject }: SessionEntry<'_>,
        busy: bool,
        locale: &str,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let theme = Theme::global(cx).clone();
        let now = chrono::Utc::now().timestamp_millis();
        let held = session.is_held_locked();
        let name: SharedString = match session.title.as_str() {
            "" => pick(locale, "Sem título", "Untitled").into(),
            title => title.to_owned().into(),
        };
        let time = session.display_time_iso();
        let relative = format_relative(time, locale, now);
        let snooze = snooze_tooltip(session.snoozed, session.snoozed_until.as_deref(), locale);
        let (id, current) = (session.id.clone(), session.current);
        let status = status_badges(
            SessionStatus { index, state: session.state, unseen: session.unseen, started_at: session.started_at.as_deref(), now },
            locale,
            &theme,
        );
        div()
            .id(("session", index))
            .when_some(snooze, |row, snooze| row.tooltip(crate::shell::tooltip(snooze)))
            .flex_1()
            .min_w_0()
            .min_h(theme.control.md)
            .px(px(8.))
            .py(px(8.))
            .flex()
            .items_center()
            .gap(px(8.))
            .when(!held && !busy, |el| {
                el.tab_index(0).focus_visible(|style| style.bg(theme.active)).on_click(cx.listener(move |this, _, window, cx| {
                    if current {
                        this.model.update(cx, |model, cx| model.navigate("agent", cx));
                    } else {
                        this.act("sessionOpen", json!({"id": id}), true, WindowScope { window, cx });
                    }
                }))
            })
            .child(agent_badge(&session.engine, held, &theme))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .font_weight(FontWeight::MEDIUM)
                            .when(held, |name| name.text_color(theme.muted))
                            .child(name),
                    )
                    .children(subproject.map(|project| ui::mono(project, &theme).truncate())),
            )
            .child(status)
            .when(held, |el| el.child(kit::icon("Lock", theme.icon.xs, theme.subtle)))
            .when(!relative.is_empty(), |el| {
                let full = date_time(time, locale);
                el.child(
                    div()
                        .id(("session-time", index))
                        .child(ui::mono(relative, &theme))
                        .tooltip(crate::design::key_badge::tooltip(full)),
                )
            })
    }

    pub(super) fn row(
        &self,
        SessionEntry { index, session, subproject }: SessionEntry<'_>,
        busy: bool,
        locale: &str,
        cx: &mut Context<Self>,
    ) -> Div {
        let theme = Theme::global(cx);
        let (current, hover, chrome, radius) = (session.current, theme.hover, theme.chrome, theme.radius);
        let marker = current.then(|| kit::selection_marker(theme));
        let workspace_id = self.model.read(cx).current_workspace_id();
        let target = SessionMenuTarget::current(&self.model, session, workspace_id, cx);
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .pr(px(4.))
            .rounded(radius)
            .relative()
            .when(current, |el| el.bg(chrome))
            .hover(move |style| style.bg(hover))
            .child(self.open_area(SessionEntry { index, session, subproject }, busy, locale, cx))
            .child(session_menu_button(("session-menu", index), target, busy, cx))
            .children(marker)
    }

    pub(super) fn group_header(
        &self,
        index: usize,
        group: &SessionGroup<ResolvedSession>,
        locale: &str,
        cx: &mut Context<Self>,
    ) -> Div {
        let theme = Theme::global(cx).clone();
        let label = group_label(&group.key, group.label.as_deref(), locale);
        let mut header = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(8.))
            .pt(px(6.))
            .pb(px(2.))
            .when(group.folder, |header| header.child(kit::icon("Layers", theme.icon.sm, theme.subtle)))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(theme.text_xs.size)
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme.muted)
                    .child(label.clone()),
            )
            .child(ui::mono(group.sessions.len().to_string(), &theme));
        if group.folder {
            let view = cx.entity().downgrade();
            let (id, name) = (group.key.clone(), label.clone());
            let (rename, delete) = (pick(locale, "Renomear grupo", "Rename group"), pick(locale, "Apagar grupo", "Delete group"));
            let title = pick(locale, "Ações do grupo {name}", "Actions for group {name}").replace("{name}", &label);
            header = header.child(actions_dropdown(("folder-menu", index), title, &theme).dropdown_menu(
                move |menu: PopupMenu, _, _| {
                    let (rename_view, delete_view) = (view.clone(), view.clone());
                    let (rename_id, name, delete_id) = (id.clone(), name.clone(), id.clone());
                    menu.item(PopupMenuItem::new(rename).on_click(move |_, window, cx| {
                        let _ = rename_view
                            .update(cx, |this, cx| this.ask_group_name(Some((rename_id.clone(), name.clone())), window, cx));
                    }))
                    .item(PopupMenuItem::new(delete).on_click(move |_, window, cx| {
                        let _ = delete_view.update(cx, |this, cx| {
                            change_group(&this.model, GroupCommand::delete(&delete_id), WindowScope { window, cx }, |_, _, _| {});
                        });
                    }))
                },
            ));
        }
        header
    }

    pub(super) fn empty_group(locale: &str, cx: &App) -> Div {
        div().px(px(12.)).py(px(8.)).child(ui::note(pick(locale, "Nenhuma sessão aqui.", "No sessions here."), Theme::global(cx)))
    }

    pub(super) fn group(
        &self,
        index: usize,
        group: &SessionGroup<ResolvedSession>,
        GroupDisplay { by, workspace, busy, locale }: GroupDisplay<'_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let mut column = div().flex().flex_col().gap(px(2.)).child(self.group_header(index, group, locale, cx));
        if group.sessions.is_empty() {
            return column.child(Self::empty_group(locale, cx));
        }
        for position in 0..group.sessions.len() {
            column = column.child(self.group_row(index, group, GroupRowState { position, by, workspace, busy, locale }, cx));
        }
        column
    }

    pub(super) fn group_row(
        &self,
        index: usize,
        group: &SessionGroup<ResolvedSession>,
        GroupRowState { position, by, workspace, busy, locale }: GroupRowState<'_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let session = &group.sessions[position];
        let subproject = session.project.clone().filter(|project| by != SessionGrouping::Project && project != workspace);
        self.row(SessionEntry { index: index * 10_000 + position, session, subproject }, busy, locale, cx)
    }

    pub(super) fn virtual_groups(
        &mut self,
        groups: Vec<SessionGroup<ResolvedSession>>,
        SessionGroupingOptions { by, workspace, busy, locale }: SessionGroupingOptions,
        cx: &mut Context<Self>,
    ) -> Div {
        let lines = lines(&groups.iter().map(|group| group.sessions.len()).collect::<Vec<_>>());
        if self.scroll.item_count() != lines.len() {
            self.scroll.reset(lines.len());
        }
        let groups = Rc::new(groups);
        let draw = cx.processor(move |this: &mut Self, line_index: usize, _: &mut Window, cx: &mut Context<Self>| {
            let line = match lines[line_index] {
                Line::Header(group) => this.group_header(group, &groups[group], &locale, cx),
                Line::Empty(_) => Self::empty_group(&locale, cx),
                Line::Row(group, position) => this.group_row(
                    group,
                    &groups[group],
                    GroupRowState { position, by, workspace: &workspace, busy, locale: &locale },
                    cx,
                ),
            };
            div().w_full().pb(px(2.)).child(line).into_any_element()
        });
        div().h(px(560.)).p(px(6.)).child(list(self.scroll.clone(), draw).size_full())
    }

    pub(super) fn current_workspace(&self, slice: &SidebarSnapshot, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let hover = theme.hover;
        let home = std::env::var("HOME").unwrap_or_default();
        let source = slice.workspace_source.clone().or_else(|| slice.workspace_folders.first().map(|folder| folder.path.clone()));
        let mut current =
            ui::panel(&theme).flex_1().min_w_0().child(ui::panel_header(pick(locale, "Projeto", "Project"), None, &theme)).child(
                div()
                    .px(px(16.))
                    .py(px(8.))
                    .border_b_1()
                    .border_color(theme.line_subtle)
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).child(slice.workspace_name.clone()))
                    .children(source.as_deref().map(|path| ui::mono(abbreviate_home_under(path, &home), &theme).truncate())),
            );
        for (index, folder) in slice.workspace_folders.iter().enumerate() {
            let active = Some(&folder.id) == slice.workspace_active_root_id.as_ref();
            let (glyph, color) = if active { ("Check", theme.accent) } else { ("Folder", theme.subtle) };
            let id = folder.id.clone();
            let mut row = workspace_line(&theme, WorkspaceLabel { glyph, color, name: folder.name.clone(), path: abbreviate_home_under(&folder.path, &home) })
                .when(folder.repository.is_some(), |row| row.child(kit::icon("GitBranch", theme.icon.xs, theme.subtle)))
                .when(active, |row| row.child(ui::badge(pick(locale, "ativa", "active"), theme.accent, &theme)))
                .when(!folder.available, |row| row.child(ui::badge(pick(locale, "indisponível", "unavailable"), theme.warning, &theme)))
                .id(("root", index));
            if !busy && !active && folder.available {
                row = row.tab_index(0).hover(move |style| style.bg(hover)).on_click(cx.listener(move |this, _, window, cx| {
                    this.act("rootSelect", json!({"id": id}), false, WindowScope { window, cx })
                }));
            }
            current = current.child(row);
        }

        current
    }

    pub(super) fn recent_workspaces(&self, slice: &SidebarSnapshot, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let pick_folder = ui::button("workspace-pick", pick(locale, "Abrir projeto…", "Open project…")).disabled(busy).on_click(
            cx.listener(|this, _, window, cx| this.act("workspacePick", Value::Null, false, WindowScope { window, cx })),
        );
        let mut recent = ui::panel(&theme)
            .flex_1()
            .min_w_0()
            .child(ui::panel_header(pick(locale, "Projetos recentes", "Recent projects"), None, &theme).child(pick_folder));
        let empty = |text: String| div().p(px(12.)).text_color(theme.muted).child(text);
        recent = match &self.recent {
            None => recent.child(div().p(px(12.)).child(ui::skeleton(32., &theme))),
            Some(Err(error)) => recent.child(empty(format!(
                "{} {error}",
                pick(locale, "Não foi possível carregar os projetos recentes.", "Could not load the recent projects.")
            ))),
            Some(Ok(paths)) if paths.is_empty() => recent.child(empty(pick(locale, "Nada aberto ainda.", "Nothing opened yet.").into())),
            Some(Ok(paths)) => recent.children(paths.iter().enumerate().map(|(index, path)| {
                self.recent_project_row(RecentProject { index, path }, slice, busy, cx)
            })),
        };
        recent
    }

    pub(super) fn recent_project_row(
        &self,
        RecentProject { index, path }: RecentProject<'_>,
        slice: &SidebarSnapshot,
        busy: bool,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let locale = &slice.locale;
        let home = std::env::var("HOME").unwrap_or_default();
        let here =
            slice.workspace_source.as_deref().or_else(|| slice.workspace_folders.first().map(|folder| folder.path.as_str()))
                == Some(path);
        let project = slice.projects.iter().find(|project| project.path == path);
        let is_missing = project.is_some_and(|project| project.missing);
        let file = Path::new(path);
        let name = file.file_name().map_or_else(|| path.to_owned(), |name| name.to_string_lossy().into_owned());
        let parent = file.parent().map(|parent| abbreviate_home_under(&parent.to_string_lossy(), &home)).unwrap_or_default();
        let glyph = if path.ends_with(".code-workspace") { "Layers" } else { "Folder" };
        let path = path.to_owned();
        workspace_line(theme, WorkspaceLabel { glyph, color: theme.subtle, name, path: parent })
            .id(("recent", index))
            .when(is_missing, |row| {
                row.text_color(theme.muted)
                    .tooltip(crate::shell::tooltip(missing_project_tooltip(locale)))
                    .child(missing_project_badge(locale, theme))
            })
            .when(here && !is_missing, |row| row.child(ui::badge(pick(locale, "aberto", "open now"), theme.muted, theme)))
            .when(!busy && (!here || is_missing), |row| {
                row.tab_index(0).hover(|style| style.bg(theme.hover)).on_click(cx.listener(move |this, _, window, cx| {
                    let command = if is_missing { "projectRelocate" } else { "workspaceOpen" };
                    this.act(command, json!({ "path": path }), false, WindowScope { window, cx });
                }))
            })
    }

    pub(super) fn workspaces(&self, slice: &SidebarSnapshot, busy: bool, locale: &str, cx: &mut Context<Self>) -> Div {
        let line_color = Theme::global(cx).line_subtle;
        div()
            .flex()
            .items_start()
            .gap(px(16.))
            .p(px(12.))
            .border_t_1()
            .border_color(line_color)
            .when(slice.workspace_id != Model::INDEPENDENT_WORKSPACE_ID, |panels| panels.child(self.current_workspace(slice, busy, locale, cx)))
            .child(self.recent_workspaces(slice, busy, locale, cx))
    }
}
