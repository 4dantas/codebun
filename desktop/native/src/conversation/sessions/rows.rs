use super::*;

impl SessionsView {
    pub(super) fn render_virtual_item(
        &mut self,
        row_index: usize,
        shows_relative_times: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let Some(row) = self.rows.get(row_index).cloned() else {
            return div().into_any_element();
        };
        match row {
            VirtualRow::SessionRow { row_key, session } => self
                .render_session_row(row_key, session, shows_relative_times, window, cx)
                .into_any_element(),
            VirtualRow::SkeletonRow => self.render_skeleton_row(cx).into_any_element(),
            VirtualRow::ErrorRow(error) => self.render_error_row(error, cx).into_any_element(),
            VirtualRow::EmptyFiltered => self.render_empty_filtered(cx).into_any_element(),
            VirtualRow::ShowMore { project_path, hidden, expanded } => {
                self.render_show_more(project_path, hidden, expanded, cx).into_any_element()
            }
            VirtualRow::ProjectHint(text) => self.render_project_hint(text, cx).into_any_element(),
            VirtualRow::CurrentProject { name, path, summary } => self.render_current_project(name, path, summary, window, cx).into_any_element(),
            VirtualRow::ProjectFolder { project, summary } => {
                self.render_project_header(&project, summary, window, cx).into_any_element()
            }
            VirtualRow::ProjectSession { session, project } => self.render_project_session_row(&session, &project, cx).into_any_element(),
            VirtualRow::ElsewhereSession(session) => self.render_elsewhere_row(&session, cx).into_any_element(),
            VirtualRow::UnlistedWorkspace(first) => self.render_unlisted_workspace(&first, cx).into_any_element(),
            VirtualRow::ArchivedProjectsToggle(count) => {
                self.render_archived_projects_toggle(count, cx).into_any_element()
            }
            VirtualRow::ArchivedProject(project) => self.render_archived_project(&project, cx).into_any_element(),
            VirtualRow::Search(row) => self.render_search_row(row, row_index, cx),
        }
    }

    pub(super) fn render_session_row(
        &mut self,
        row_key: SharedString,
        session: ResolvedSession,
        shows_relative_times: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> impl IntoElement {
        self.forget_released_control(window);
        let focus = self.session_row_focus(&row_key, cx);
        let open_focus = focus.open.clone();
        let actions_focus = focus.actions.clone();
        let is_focused = open_focus.is_focused(window) && window.last_input_was_keyboard();
        let is_hovered = self.hovered_row.as_ref() == Some(&row_key);
        let is_menu_open = self.open_menu_row.as_ref() == Some(&row_key);
        let show_actions = is_hovered || is_menu_open || actions_focus.contains_focused(window, cx);

        let theme = Theme::global(cx);
        let rel_time = if !session.running && !session.waiting && !session.unseen {
            format_relative(session.display_time_iso(), &self.sidebar_snapshot.locale, self.now_ms)
        } else {
            String::new()
        };
        let title = if session.title.is_empty() {
            pick(&self.sidebar_snapshot.locale, "Sem título", "Untitled").to_owned()
        } else {
            session.title.clone()
        };
        let names = (title.as_str(), theme.agents.name(&session.engine));
        let tooltip = session_row_tooltip(&session, names, &rel_time, &self.sidebar_snapshot.locale, self.now_ms);
        let displayed_time = if shows_relative_times && !show_actions { rel_time } else { String::new() };

        let open_button = self.render_session_open_button(
            &row_key, &session, &open_focus, title, tooltip, displayed_time, theme, cx,
        );
        let actions = self.render_session_actions(&row_key, &session, &actions_focus, show_actions, theme, cx);
        div().h(theme.control.sm + ROW_GAP).w_full().pb(ROW_GAP).pl(NESTED_ROW_INDENT).child(
            render_session_row_frame(row_key, session.current, is_focused, theme, cx)
                .child(open_button)
                .child(actions),
        )
    }

    fn session_row_focus(&mut self, row_key: &SharedString, cx: &App) -> &SessionRowFocus {
        self
            .row_focus
            .entry(row_key.clone())
            .or_insert_with(|| SessionRowFocus {
                open: cx.focus_handle().tab_stop(true),
                actions: cx.focus_handle(),
            })
    }

    fn render_session_open_button(
        &self,
        row_key: &SharedString,
        session: &ResolvedSession,
        open_focus: &FocusHandle,
        name: String,
        tip: String,
        rel_time: String,
        theme: &Theme,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let held = session.is_held_locked();
        let disabled = self.is_busy() || held;
        let is_current = session.current;
        let open_id = session.id.clone();
        let rename_id = session.id.clone();
        let rename_title = session.title.clone();
        let rename_key = row_key.clone();
        let rename_input = self.render_rename_input(cx).filter(|_| self.is_renaming(row_key));
        let is_renaming = rename_input.is_some();
        let jump_shortcut = self.jump_number(row_key).filter(|_| !held).map(jump_shortcut_label);
        div()
            .id(SharedString::from(format!("row-btn:{row_key}")))
            .when(!disabled, |element| element.track_focus(open_focus).tab_stop(true))
            .min_h(theme.control.sm)
            .h(theme.control.sm)
            .min_w_0()
            .flex_1()
            .flex()
            .items_center()
            .gap(px(8.0))
            .py(px(4.0))
            .pl(px(8.0))
            .pr(px(4.0))
            .rounded(theme.radius)
            .tooltip(crate::design::key_badge::tooltip_with_shortcut(tip.into(), jump_shortcut))
            .when(!held && !is_renaming, |element| {
                element.on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                    if event.click_count() >= 2 {
                        this.start_rename(rename_key.clone(), rename_id.clone(), rename_title.clone(), window, cx);
                    } else if !is_current && !this.is_busy() {
                        this.run_act(
                            "sessionOpen",
                            json!({ "id": open_id }),
                            window,
                            cx,
                        );
                    }
                }))
            })
            .child(render_engine_mark(&session.engine, theme.icon.sm, held, theme))
            .child(match rename_input {
                Some(input) => input,
                None => div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .font_weight(if is_current {
                        FontWeight::MEDIUM
                    } else {
                        FontWeight::NORMAL
                    })
                    .text_color(if is_current {
                        theme.fg
                    } else if held {
                        theme.muted
                    } else {
                        theme.fg
                    })
                    .child(name),
            })
            .child(self.render_session_accessories(row_key, session, rel_time, theme))
    }

    fn render_session_accessories(
        &self, row_key: &SharedString, session: &ResolvedSession, rel_time: String, theme: &Theme,
    ) -> Div {
        let locale = &self.sidebar_snapshot.locale;
        let held_label = held_elsewhere_label(locale);
        let held = session.is_held_locked();
        let number_badge = if held { None } else { self.jump_number_badge(row_key, theme) };
        let are_numbers_covering = number_badge.is_some();
        let status_and_time = div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.0))
            .when(are_numbers_covering, |element| element.opacity(0.0))
            .when_some(
                render_session_status_compact(
                    session,
                    locale,
                    self.now_ms,
                    theme,
                ),
                |element, status| element.child(status),
            )
            .children(self.pressure_row_alert(&session.id, theme))
            .when(held, |element| {
                element.child(
                    div()
                        .id(SharedString::from(format!("row-lock:{row_key}")))
                        .size(theme.icon.md)
                        .flex()
                        .items_center()
                        .justify_center()
                        .tooltip(crate::design::key_badge::plain_tooltip(held_label))
                        .child(
                            kit::icon("Lock", theme.icon.xs, theme.subtle),
                        ),
                )
            })
            .when(
                !rel_time.is_empty(),
                |element| {
                    element.child(
                        div()
                            .flex_shrink_0()
                            .font_family(theme.mono.clone())
                            .text_size(theme.text_xs.size)
                            .line_height(theme.text_xs.line)
                            .text_color(theme.subtle)
                            .child(rel_time),
                    )
                },
            );
        div().relative().h_full().flex_shrink_0().flex().items_center().child(status_and_time).when_some(number_badge, |element, badge| element.child(badge))
    }

    fn render_session_actions(
        &self,
        row_key: &SharedString,
        session: &ResolvedSession,
        actions_focus: &FocusHandle,
        show_actions: bool,
        theme: &Theme,
        cx: &Context<Self>,
    ) -> Stateful<Div> {
        let locale = &self.sidebar_snapshot.locale;
        let star_label = session_star_label(session.starred, locale);
        let actions_label = pick(locale, "Ações da sessão", "Session actions");
        let menu_target = SessionMenuTarget::current(&self.model, session, &self.sidebar_snapshot.workspace_id, cx);
        let is_starred = session.starred;
        let star_id = session.id.clone();
        let open_key = row_key.clone();
        let view_for_open = cx.entity().downgrade();
        let busy = self.is_busy();
        let row_action = |id: &str, label, icon: Icon| {
            Button::new(SharedString::from(format!("row-{id}:{row_key}")))
                .custom(
                    ButtonCustomVariant::new(cx)
                        .foreground(theme.muted)
                        .hover_foreground(theme.fg)
                        .hover(theme.hover)
                        .active(theme.active),
                )
                .small()
                .p_0()
                .size(theme.control.xs)
                .rounded(theme.radius)
                .disabled(busy)
                .accessibility_label(label)
                .tooltip(label)
                .child(icon.with_size(theme.icon.sm))
        };
        div()
            .id(SharedString::from(format!("row-actions:{row_key}")))
            .track_focus(actions_focus)
            .tab_stop(false)
            .flex_shrink_0()
            .flex()
            .items_center()
            .when(!show_actions, |actions| actions.absolute().right_0().opacity(0.0))
            .child(
                row_action(
                    "star",
                    star_label,
                    Icon::default()
                        .path(kit::icon_path(session_star_glyph(is_starred)))
                        .when(is_starred, |icon| icon.text_color(theme.warning)),
                )
                .toggled(is_starred)
                .when(is_starred, |button| button.bg(theme.chrome))
                .on_click(cx.listener(
                    move |this, _, window, cx| {
                        this.run_change(
                            "setSessionStarred",
                            json!({ "id": star_id, "starred": !is_starred }),
                            window,
                            cx,
                        );
                    },
                )),
            )
            .child(
                row_action(
                    "menu",
                    actions_label,
                    Icon::default().path(kit::icon_path("Ellipsis")),
                )
                .dropdown_menu_with_anchor(
                    Anchor::BottomRight,
                    move |menu, window, cx| session_actions_menu(menu, &menu_target, window, cx),
                )
                .on_open_change(
                    move |open, _, cx| {
                        if let Some(view) = view_for_open.upgrade() {
                            view.update(cx, |this, cx| {
                                if *open {
                                    this.open_menu_row = Some(open_key.clone());
                                } else if this.open_menu_row.as_ref()
                                    == Some(&open_key)
                                {
                                    this.open_menu_row = None;
                                }
                                cx.notify();
                            });
                        }
                    },
                ),
            )
    }

}

impl SessionsView {
    fn render_skeleton_row(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        div()
            .h(VirtualRow::SkeletonRow.height(theme.control))
            .w_full()
            .px(px(8.0))
            .py(SKELETON_VERTICAL_PADDING)
            .child(
                div()
                    .h(theme.control.xs)
                    .w_full()
                    .rounded(theme.radius)
                    .bg(theme.raised),
            )
    }

    pub(super) fn render_error_row(&self, error: SharedString, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let retry_text = pick(locale, "Tentar de novo", "Try again");
        div()
            .h(error_row_height(theme.control))
            .w_full()
            .p(px(8.0))
            .flex()
            .flex_col()
            .gap(px(6.0))
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.error)
            .child(div().truncate().child(error))
            .child(
                div()
                    .id("sessions-retry-button")
                    .h(theme.control.xs)
                    .px(px(8.0))
                    .w(px(110.0))
                    .rounded_full()
                    .bg(theme.hover)
                    .text_color(theme.fg)
                    .flex()
                    .items_center()
                    .justify_center()
                    .hover(|style| style.bg(theme.active))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.sessions_error = None;
                        this.sessions_requested_for_workspace = None;
                        let workspace_id = this.sidebar_snapshot.workspace_id.clone();
                        this.request_sessions_reload(workspace_id, cx);
                        this.rebuild_rows(cx);
                        cx.notify();
                    }))
                    .child(retry_text),
            )
    }

    pub(super) fn render_empty_filtered(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let text = pick(locale, "Nenhum resultado", "No results");
        div()
            .h(theme.control.lg)
            .w_full()
            .pl(NESTED_ROW_INDENT + px(8.0))
            .pr(px(8.0))
            .py(px(8.0))
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.subtle)
            .truncate()
            .child(text)
    }

    pub(super) fn shown_session_limit(&self, project_path: &Option<String>) -> usize {
        self.shown_session_limits.get(project_path).copied().unwrap_or(RECENTS_SHOWN_BEFORE_SHOW_MORE)
    }

    pub(super) fn show_more_row(&self, project_path: Option<String>, shown: usize, hidden: usize) -> Option<VirtualRow> {
        let expanded = hidden == 0 && shown > RECENTS_SHOWN_BEFORE_SHOW_MORE && self.shown_session_limit(&project_path) > RECENTS_SHOWN_BEFORE_SHOW_MORE;
        (hidden > 0 || expanded).then_some(VirtualRow::ShowMore { project_path, hidden, expanded })
    }

    fn show_more_sessions(&mut self, project_path: Option<String>, expanded: bool, cx: &mut Context<Self>) {
        if expanded {
            self.shown_session_limits.remove(&project_path);
        } else {
            let limit = self.shown_session_limit(&project_path) + RECENTS_SHOWN_BEFORE_SHOW_MORE;
            self.shown_session_limits.insert(project_path, limit);
        }
        self.rebuild_rows(cx);
        cx.notify();
    }

    pub(super) fn render_show_more(&self, project_path: Option<String>, hidden: usize, expanded: bool, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let locale = &self.sidebar_snapshot.locale;
        let text = if expanded {
            pick(locale, "Mostrar menos", "Show less").to_owned()
        } else {
            format!("{} ({hidden})", pick(locale, "Mostrar mais", "Show more"))
        };
        div()
            .id(SharedString::from(format!("recents-more:{}", project_path.as_deref().unwrap_or_default())))
            .group("sessions-disclosure")
            .role(Role::Button)
            .aria_label(text.clone())
            .aria_expanded(expanded)
            .h(theme.control.sm)
            .w_full()
            .pl(NESTED_ROW_INDENT + px(8.0))
            .pr(px(8.0))
            .rounded(theme.radius)
            .flex()
            .items_center()
            .gap(px(6.0))
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.subtle)
            .hover(|style| style.text_color(theme.fg).bg(theme.hover))
            .on_click(cx.listener(move |this, _, _, cx| this.show_more_sessions(project_path.clone(), expanded, cx)))
            .child(disclosure_indicator(expanded, theme.subtle, theme))
            .child(text)
    }

}

fn render_session_row_frame(
    row_key: SharedString, is_current: bool, is_focused: bool, theme: &Theme, cx: &Context<SessionsView>,
) -> Stateful<Div> {
    let hover_key = row_key.clone();
    div()
        .id(SharedString::from(format!("row:{row_key}")))
        .relative()
        .h(theme.control.sm)
        .w_full()
        .flex()
        .items_center()
        .gap(px(2.0))
        .pr(px(2.0))
        .rounded(theme.radius)
        .when(is_current || is_focused, |element| element.bg(theme.chrome))
        .hover(|style| style.bg(theme.hover))
        .on_hover(cx.listener(move |this, hovered: &bool, _, cx| {
            if *hovered {
                if this.hovered_row.as_ref() != Some(&hover_key) {
                    this.hovered_row = Some(hover_key.clone());
                    cx.notify();
                }
            } else if this.hovered_row.as_ref() == Some(&hover_key) {
                this.hovered_row = None;
                cx.notify();
            }
        }))
        .when(is_current, |row| row.child(current_session_marker(theme)))
}

fn current_session_marker(theme: &Theme) -> Div {
    div()
        .absolute()
        .left(px(2.0))
        .top(px(6.0))
        .bottom(px(6.0))
        .w(px(2.0))
        .rounded_full()
        .bg(theme.accent)
}

pub(super) fn session_status_tooltip(session: &ResolvedSession, locale: &str, now_ms: i64) -> Option<String> {
    match session.state {
        SessionState::Idle => None,
        SessionState::Waiting if session.needs_you => {
            Some(pick(locale, "Precisa de você", "Needs you").to_owned())
        }
        SessionState::Waiting => {
            Some(pick(locale, "aguardando você", "waiting for you").to_owned())
        }
        SessionState::Running => {
            let time = elapsed_label(session.started_at.as_deref(), now_ms);
            if time.is_empty() {
                Some(pick(locale, "Trabalhando", "Working").to_owned())
            } else if locale == "pt" {
                Some(format!("Trabalhando · {time}"))
            } else {
                Some(format!("Working · {time}"))
            }
        }
        SessionState::Failed => Some(pick(locale, "falhou", "failed").to_owned()),
        SessionState::Finished => Some(
            if session.unseen {
                pick(locale, "Concluída · nova", "Done · new")
            } else {
                pick(locale, "Concluída", "Done")
            }
            .to_owned(),
        ),
    }
}
