use super::*;

impl SessionsPage {
    pub(super) fn sessions_here(&mut self, listing: SessionPageListing<'_>, cx: &mut Context<Self>) -> Div {
        let SessionPageListing { sessions, matches, groups, grouping, is_filtered, is_busy, snapshot } = listing;
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let locale = snapshot.locale.as_str();
        let count = sessions.map(|_| matches.len());
        let heading = if snapshot.workspace_id == Model::INDEPENDENT_WORKSPACE_ID {
            pick(locale, "Sessões", "Sessions")
        } else {
            pick(locale, "Neste projeto", "In this project")
        };
        let mut here = ui::panel(theme).child(ui::panel_header(heading, count, theme));
        let message = |text: &str| div().p(px(16.)).text_color(theme.muted).child(text.to_owned());
        here = match sessions {
            None => match &self.error {
                Some(error) => {
                    let workspace = snapshot.workspace_id.clone();
                    let retry = ui::button("sessions-retry", pick(locale, "Tentar de novo", "Try again"))
                        .on_click(cx.listener(move |this, _, window, cx| this.load_sessions(workspace.clone(), window, cx)));
                    let text = format!(
                        "{} {error}",
                        pick(locale, "Não foi possível carregar as sessões.", "Could not load the sessions.")
                    );
                    here.child(
                        div()
                            .p(px(12.))
                            .flex()
                            .items_center()
                            .gap(px(12.))
                            .child(div().flex_1().text_color(theme.error).child(text))
                            .child(retry),
                    )
                }
                None => here.child(div().p(px(12.)).flex().flex_col().gap(px(8.)).children([0; 3].map(|_| ui::skeleton(28., theme)))),
            },
            Some(0) if !is_filtered => {
                here.child(art::empty_state(EmptyState { art: Art::Sessions, title: pick(locale, "Nenhuma sessão", "No sessions"), text: None, is_compact: false }, theme).h_auto())
            }
            Some(_) if matches.is_empty() && !(grouping == SessionGrouping::Folder && !groups.is_empty() && !is_filtered) => here.child(message(
                pick(locale, "Nenhum resultado", "No results"),
            )),
            Some(_) => {
                let groups = group_sessions(
                    matches,
                    SessionGroups {
                        grouping,
                        folders: groups,
                        agent_name: |engine: &str| theme.agents.name(engine).to_owned(),
                        hide_empty: is_filtered,
                        now_ms: chrono::Utc::now().timestamp_millis(),
                    },
                );
                if matches.len() > VIRTUAL_OVER {
                    here.child(self.virtual_groups(
                        groups,
                        SessionGroupingOptions {
                            by: grouping,
                            workspace: snapshot.workspace_name.clone(),
                            busy: is_busy,
                            locale: locale.to_owned(),
                        },
                        cx,
                    ))
                } else {
                    let mut body = div().p(px(6.)).flex().flex_col().gap(px(8.));
                    for (index, group) in groups.iter().enumerate() {
                        body = body.child(self.group(
                            index,
                            group,
                            GroupDisplay { by: grouping, workspace: &snapshot.workspace_name, busy: is_busy, locale },
                            cx,
                        ));
                    }
                    here.child(body)
                }
            }
        };
        here
    }

    pub(super) fn sessions_elsewhere(
        &self,
        elsewhere: &[BackgroundSession],
        busy: bool,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let heading = pick(locale, "Em outros projetos", "In other projects");
        ui::panel(theme)
            .child(ui::panel_header(heading, Some(elsewhere.len()), theme))
            .children(elsewhere.iter().enumerate().map(|(index, session)| {
                self.background_row(index, session, busy, cx)
            }))
    }

    pub(super) fn background_row(
        &self,
        index: usize,
        session: &BackgroundSession,
        busy: bool,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let locale = self.model.read(cx).store.locale();
        let now = chrono::Utc::now().timestamp_millis();
        let session_id = session.id.clone();
        let state = if session.waiting { SessionState::Waiting } else { SessionState::Running };
        let title =
            if session.title.is_empty() { pick(locale, "Sem título", "Untitled").to_owned() } else { session.title.clone() };
        let target = SessionMenuTarget::background(&self.model, session, cx);
        let tip = target.snooze_tooltip(locale);
        let open = div()
            .id("open-background-session")
            .flex()
            .flex_1()
            .min_w_0()
            .min_h(theme.control.md)
            .px(px(8.))
            .py(px(8.))
            .items_center()
            .gap(px(8.))
            .when_some(tip, |row, tip| row.tooltip(crate::shell::tooltip(tip)))
            .when(!busy, |row| row.tab_index(0).on_click(cx.listener(move |this, _, window, cx| {
                this.act("sessionOpen", json!({ "id": session_id }), true, WindowScope { window, cx });
            })))
            .child(agent_badge(&session.engine, false, theme))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).child(title))
                    .child(ui::mono(session.workspace.clone(), theme).truncate()),
            )
            .child(status_badges(
                SessionStatus { index, state, unseen: false, started_at: session.started_at.as_deref(), now },
                locale,
                theme,
            ));
        div()
            .id(("elsewhere", index))
            .mx(px(6.))
            .flex()
            .items_center()
            .gap(px(4.))
            .pr(px(4.))
            .rounded(theme.radius)
            .hover(|style| style.bg(theme.hover))
            .child(open)
            .child(session_menu_button("actions", target, busy, cx))
    }

    pub(super) fn manage_workspaces(
        &self,
        slice: &SidebarSnapshot,
        busy: bool,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let open = self.workspaces_open;
        let hover = theme.hover;
        let disclosure = div()
            .id("workspaces-toggle")
            .tab_index(0)
            .w_full()
            .px(px(12.))
            .py(px(8.))
            .flex()
            .items_center()
            .gap(px(8.))
            .rounded(theme.radius_xl)
            .text_color(theme.muted)
            .font_weight(FontWeight::MEDIUM)
            .hover(move |style| style.bg(hover))
            .child(kit::icon("Layers", theme.icon.md, theme.subtle))
            .child(div().flex_1().child(pick(locale, "Gerenciar projetos", "Manage projects")))
            .child(kit::icon(if open { "ChevronDown" } else { "ChevronRight" }, theme.icon.xs, theme.subtle))
            .on_click(cx.listener(|this, _, _, cx| {
                this.workspaces_open = !this.workspaces_open;
                cx.notify();
            }));
        let mut manage = ui::panel(theme).child(disclosure);
        if open {
            manage = manage.child(self.workspaces(slice, busy, locale, cx));
        }
        manage
    }
}
