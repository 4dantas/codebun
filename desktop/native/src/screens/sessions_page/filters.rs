use super::*;

impl SessionsPage {
    pub(super) fn matching_here(&self, here: Vec<ResolvedSession>, query: &str, workspace_name: &str, agents: &crate::design::agents::Agents) -> Vec<ResolvedSession> {
        here
            .into_iter()
            .filter(|session| matches_session(session, SessionQuery { query, filter: self.filter, workspace_name: session.project.as_deref().unwrap_or(workspace_name) }, agents))
            .collect()
    }

    pub(super) fn matching_elsewhere(
        &self,
        elsewhere: Vec<BackgroundSession>,
        query: &str,
        agents: &crate::design::agents::Agents,
    ) -> Vec<BackgroundSession> {
        elsewhere
            .into_iter()
            .filter(|background| {
                let state = if background.waiting { SessionState::Waiting } else { SessionState::Running };
                let session = ResolvedSession {
                    id: background.id.clone(),
                    title: background.title.clone(),
                    engine: background.engine.clone(),
                    created_at: String::new(),
                    current: false,
                    held_elsewhere: false,
                    folder: None,
                    project: None,
                    running: true,
                    waiting: background.waiting,
                    state,
                    started_at: None,
                    updated_at: None,
                    finished_at: None,
                    unseen: false,
                    starred: false,
                    archived: false,
                    snoozed: false,
                    snoozed_until: None,
                    needs_you: false,
                };
                matches_session(
                    &session,
                    SessionQuery { query, filter: self.filter, workspace_name: &background.workspace },
                    agents,
                )
            })
            .collect()
    }

    pub(super) fn keep_elapsed_times_fresh(&mut self, running: bool, cx: &mut Context<Self>) {
        if !running {
            self.tick = None;
        } else if self.tick.is_none() {
            self.tick = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_secs(15)).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        return;
                    }
                }
            }));
        }
    }

    pub(super) fn page_header(
        &self,
        workspace_name: &str,
        busy: bool,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let in_project = !crate::host::store::is_machine_session(&self.model.read(cx).store.snapshot);
        let new = ui::primary("session-new", pick(locale, "Nova sessão", "New session"))
            .when(in_project, |button| button.tooltip(pick(locale, "Iniciar uma nova conversa neste projeto.", "Start a new conversation in this project.")))
            .disabled(busy)
            .on_click(cx.listener(|this, _, window, cx| this.act("sessionNew", Value::Null, true, WindowScope { window, cx })));
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(kit::page_header(pick(locale, "Sessões", "Sessions"), theme).w_auto().mb_0())
            .child(new.flex_shrink_0())
            .when(in_project, |header| header.child(ui::badge(workspace_name.to_owned(), theme.muted, theme).min_w_0().truncate()))
    }

    pub(super) fn toolbar(
        &self,
        by: SessionGrouping,
        busy: bool,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let key = |value: &str, label: &str| (SharedString::from(value.to_owned()), SharedString::from(label.to_owned()));
        let filter = match self.filter {
            SessionFilter::All => "all",
            SessionFilter::Working => "working",
            SessionFilter::Waiting => "waiting",
            SessionFilter::Finished => "finished",
            SessionFilter::Archived => "archived",
            SessionFilter::Snoozed => "snoozed",
        };
        let statuses = vec![
            key("all", SessionFilter::All.label(locale)),
            key("working", SessionFilter::Working.label(locale)),
            key("waiting", SessionFilter::Waiting.label(locale)),
            key("finished", SessionFilter::Finished.label(locale)),
            key("archived", SessionFilter::Archived.label(locale)),
            key("snoozed", SessionFilter::Snoozed.label(locale)),
        ];
        let status = ui::select(
            SelectOptions { id: "sessions-status", options: statuses, selected_key: filter, is_disabled: false },
            ui::pick_handler(|this: &mut Self, value: SharedString, _, cx| {
                this.filter = match value.as_ref() {
                    "working" => SessionFilter::Working,
                    "waiting" => SessionFilter::Waiting,
                    "finished" => SessionFilter::Finished,
                    "archived" => SessionFilter::Archived,
                    "snoozed" => SessionFilter::Snoozed,
                    _ => SessionFilter::All,
                };
                cx.notify();
            }),
            cx,
        );
        let groupings = vec![
            key("folder", pick(locale, "Por grupo", "By group")),
            key("project", pick(locale, "Por pasta", "By folder")),
            key("agent", pick(locale, "Por agente", "By agent")),
            key("date", pick(locale, "Por data", "By date")),
        ];
        let by_key = match by {
            SessionGrouping::Folder => "folder",
            SessionGrouping::Project => "project",
            SessionGrouping::Agent => "agent",
            SessionGrouping::Date => "date",
        };
        let grouping = ui::select(
            SelectOptions { id: "sessions-group", options: groupings, selected_key: by_key, is_disabled: false },
            ui::pick_handler(|this: &mut Self, value: SharedString, _, cx| {
                this.grouping = Some(match value.as_ref() {
                    "folder" => SessionGrouping::Folder,
                    "project" => SessionGrouping::Project,
                    "agent" => SessionGrouping::Agent,
                    _ => SessionGrouping::Date,
                });
                cx.notify();
            }),
            cx,
        );
        let add_label = pick(locale, "Novo grupo", "New group");
        ui::panel(theme)
            .flex_row()
            .items_center()
            .gap(px(8.))
            .p(px(8.))
            .child(div().flex_1().min_w_0().child(kit::search_input(&self.search, theme)))
            .child(status)
            .child(grouping)
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new("folder-new", "FolderPlus", add_label, theme),
                    busy,
                    cx.listener(|this, _, window, cx| {
                        this.ask_group_name(None, window, cx)
                    }),
                ),
            )
    }

    pub(super) fn clear_filters(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = pick(locale, "Limpar filtros", "Clear filters");
        kit::icon_button("sessions-clear", "RotateCcw", label, theme).on_click(cx.listener(|this, _, window, cx| {
            this.filter = SessionFilter::All;
            this.search.update(cx, |search, cx| search.set_value("", window, cx));
            cx.notify();
        }))
    }
}
