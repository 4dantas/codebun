use crate::design::WindowScope;
use super::rows::session_status_tooltip;
use super::*;

#[derive(Clone)]
pub(crate) struct SessionMenuTarget {
    model: Entity<Model>,
    session_id: String,
    title: String,
    workspace_id: String,
    project_path: Option<String>,
    group: Option<String>,
    is_starred: bool,
    is_archived: bool,
    is_snoozed: bool,
    can_snooze: bool,
    snoozed_until: Option<String>,
}

impl SessionMenuTarget {
    pub(crate) fn current(model: &Entity<Model>, session: &ResolvedSession, workspace_id: &str, cx: &App) -> Self {
        Self {
            model: model.clone(),
            session_id: session.id.clone(),
            title: session.title.clone(),
            workspace_id: workspace_id.to_owned(),
            project_path: crate::shell::project_path(&model.read(cx).store.snapshot).map(str::to_owned),
            group: session.folder.clone(),
            is_starred: session.starred,
            is_archived: session.archived,
            is_snoozed: session.snoozed,
            can_snooze: !session.running && !session.needs_you,
            snoozed_until: session.snoozed_until.clone(),
        }
    }

    pub(crate) fn other(
        model: &Entity<Model>, session: &SessionSummary, workspace_id: &str, path: &str,
    ) -> Self {
        Self {
            model: model.clone(),
            session_id: session.id.clone(),
            title: session.title.clone(),
            workspace_id: workspace_id.to_owned(),
            project_path: Some(path.to_owned()),
            group: None,
            is_starred: session.starred == Some(true),
            is_archived: session.archived == Some(true),
            is_snoozed: session.snoozed == Some(true),
            can_snooze: session.running != Some(true) && session.needs_you != Some(true),
            snoozed_until: session.snoozed_until.clone(),
        }
    }

    pub(crate) fn background(model: &Entity<Model>, session: &BackgroundSession, cx: &App) -> Self {
        let model_state = model.read(cx);
        let path = background_project_path(session, &model_state.store.snapshot);
        if let Some((path, summary)) = path.and_then(|path| find_project_session(model_state, path, &session.id).map(|summary| (path, summary))) {
            return Self::other(model, summary, &session.workspace_id, path);
        }
        Self {
            model: model.clone(),
            session_id: session.id.clone(),
            title: session.title.clone(),
            workspace_id: session.workspace_id.clone(),
            project_path: path.map(str::to_owned),
            group: None,
            is_starred: false,
            is_archived: false,
            is_snoozed: false,
            can_snooze: false,
            snoozed_until: None,
        }
    }

    pub(super) fn title(&self) -> &str {
        &self.title
    }

    pub(super) fn rename(&self, title: String, window: &mut Window, cx: &mut App) {
        self.execute(SessionCommand::new("sessionRename", json!({ "title": title })), window, cx);
    }

    pub(super) fn move_to_project(&self, path: &str, window: &mut Window, cx: &mut App) {
        self.execute(SessionCommand::move_to_project(path), window, cx);
    }

    pub(super) fn is_independent(&self) -> bool {
        self.workspace_id == Model::INDEPENDENT_WORKSPACE_ID
    }

    pub(crate) fn snooze_tooltip(&self, locale: &str) -> Option<String> {
        snooze_tooltip(self.is_snoozed, self.snoozed_until.as_deref(), locale)
    }

    fn is_current_project(&self, cx: &App) -> bool {
        !self.workspace_id.is_empty()
            && self.model.read(cx).current_workspace_id() == self.workspace_id
    }
}

pub(crate) fn background_project_path<'a>(session: &'a BackgroundSession, snapshot: &'a Value) -> Option<&'a str> {
    if session.workspace_id == Model::INDEPENDENT_WORKSPACE_ID {
        return Some(Model::INDEPENDENT_SESSIONS_PATH);
    }
    snapshot["projects"].as_array().into_iter().flatten()
        .find(|project| project["workspaceId"] == session.workspace_id)
        .and_then(|project| project["path"].as_str())
        .or(session.workspace_path.as_deref())
}

fn find_project_session<'a>(model: &'a Model, path: &str, session_id: &str) -> Option<&'a SessionSummary> {
    model.project_sessions(path)?.as_ref().ok()?.iter().find(|session| session.id == session_id)
}

pub(super) fn session_star_label(is_starred: bool, locale: &str) -> &'static str {
    if is_starred { pick(locale, "Desfavoritar", "Unstar") } else { pick(locale, "Favoritar", "Star") }
}

pub(super) fn session_star_glyph(is_starred: bool) -> &'static str {
    if is_starred { "Star.active" } else { "Star" }
}

pub(crate) struct SessionTime<'a> {
    pub(crate) relative_time: &'a str,
    pub(crate) locale: &'a str,
    pub(crate) now_ms: i64,
}

pub(super) fn session_row_tooltip(
    session: &ResolvedSession,
    names: (&str, &str),
    SessionTime { relative_time, locale, now_ms }: SessionTime<'_>,
) -> String {
    let mut parts = vec![names.0.to_owned(), names.1.to_owned()];
    parts.extend(session_status_tooltip(session, locale, now_ms));
    parts.extend(snooze_tooltip(session.snoozed, session.snoozed_until.as_deref(), locale));
    if session.is_held_locked() {
        parts.push(held_elsewhere_label(locale).to_owned());
    } else if !relative_time.is_empty() {
        parts.push(relative_time.to_owned());
    }
    parts.join(" · ")
}

pub(super) fn held_elsewhere_label(locale: &str) -> &'static str {
    pick(locale, "aberta em outra janela ou terminal", "open in another window or terminal")
}

pub(crate) fn session_menu_button(
    button_id: impl Into<ElementId>, target: SessionMenuTarget, is_busy: bool, cx: &App,
) -> impl IntoElement {
    let theme = Theme::global(cx);
    let label = pick(target.model.read(cx).store.locale(), "Ações da sessão", "Session actions");
    Button::new(button_id)
        .ghost()
        .small()
        .size(theme.control.xs)
        .rounded(theme.radius_md)
        .p_0()
        .disabled(is_busy)
        .accessibility_label(label)
        .tooltip(label)
        .child(kit::icon("Ellipsis", theme.icon.sm, theme.muted))
        .dropdown_menu_with_anchor(Anchor::BottomRight, move |menu, window, cx| session_actions_menu(menu, &target, window, cx))
}

pub(crate) fn session_actions_menu(
    menu: PopupMenu, target: &SessionMenuTarget, window: &mut Window, cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let locale = target.model.read(cx).store.locale().to_owned();
    let theme = Theme::global(cx).clone();
    let menu = menu.item(rename_item(target, &locale, &theme))
        .item(command_item(
            target, session_star_label(target.is_starred, &locale), menu_icon(session_star_glyph(target.is_starred), &theme),
            SessionCommand::new("setSessionStarred", json!({ "starred": !target.is_starred })),
        ));
    let menu = append_group_menu(menu, target, window, cx);
    let menu = append_project_menu(menu, target, window, cx);
    let menu = append_snooze_menu(menu, target, window, cx);
    let (label, icon) = if target.is_archived {
        (pick(&locale, "Desarquivar", "Unarchive"), "ArchiveRestore")
    } else {
        (pick(&locale, "Arquivar", "Archive"), "Archive")
    };
    let menu = menu.item(command_item(
        target, label, menu_icon(icon, &theme),
        SessionCommand::new("sessionArchive", json!({ "archived": !target.is_archived })),
    ));
    let menu = if target.is_current_project(cx) {
        menu.item(command_item(
            target, pick(&locale, "Duplicar", "Duplicate"), menu_icon("Copy", &theme),
            SessionCommand::new("sessionDuplicate", json!({})),
        ))
    } else {
        menu
    };
    menu.separator().item(delete_item(target, &locale, &theme))
}

fn rename_item(target: &SessionMenuTarget, locale: &str, theme: &Theme) -> PopupMenuItem {
    let target = target.clone();
    PopupMenuItem::new(pick(locale, "Renomear", "Rename"))
        .icon(menu_icon("Pencil", theme))
        .on_click(move |_, window, cx| {
            let target = target.clone();
            let locale = target.model.read(cx).store.locale().to_owned();
            let heading = pick(&locale, "Renomear sessão", "Rename session");
            let placeholder = pick(&locale, "Título da sessão", "Session title");
            ask_name(NamePrompt { heading, placeholder, current: target.title.clone(), locale }, window, cx, move |title, window, cx| {
                target.execute(SessionCommand::new("sessionRename", json!({ "title": title })), window, cx);
            });
        })
}

fn delete_item(target: &SessionMenuTarget, locale: &str, theme: &Theme) -> PopupMenuItem {
    let target = target.clone();
    PopupMenuItem::new(pick(locale, "Excluir", "Delete")).icon(menu_icon("Trash2", theme)).on_click(move |_, window, cx| {
        let locale = target.model.read(cx).store.locale().to_owned();
        let deletion = target.clone();
        confirm_delete(&target.title, &locale, WindowScope { window, cx }, move |window, cx| {
            deletion.execute(SessionCommand::new("sessionDelete", json!({})), window, cx);
        });
    })
}

fn append_group_menu(menu: PopupMenu, target: &SessionMenuTarget, window: &mut Window, cx: &mut Context<PopupMenu>) -> PopupMenu {
    if !target.is_current_project(cx) {
        return menu;
    }
    let model = target.model.read(cx);
    let locale = model.store.locale().to_owned();
    let groups = model.session_groups(&target.workspace_id).unwrap_or_default().to_vec();
    let icon = menu_icon("Layers", Theme::global(cx));
    let target = target.clone();
    menu.submenu_with_icon(Some(icon), pick(&locale, "Mover para grupo", "Move to group"), window, cx, move |menu, _, cx| {
        let move_item = |label: SharedString, group: Option<&str>| {
            let command = SessionCommand::new("sessionMove", json!({ "folder": group }));
            let checked = target.group.as_deref() == group;
            command_item(&target, label, None, command).checked(checked).disabled(checked)
        };
        let menu = menu.item(move_item(pick(&locale, "Sem grupo", "No group").into(), None));
        let menu = groups.iter().fold(menu, |menu, group| {
            menu.item(move_item(group.name.clone().into(), Some(&group.id)))
        });
        let target = target.clone();
        menu.separator().item(
            PopupMenuItem::new(pick(&locale, "Novo grupo…", "New group…"))
                .icon(menu_icon("FolderPlus", Theme::global(cx)))
                .on_click(move |_, window, cx| target.ask_new_group(window, cx)),
        )
    })
}

fn append_project_menu(menu: PopupMenu, target: &SessionMenuTarget, window: &mut Window, cx: &mut Context<PopupMenu>) -> PopupMenu {
    let store = &target.model.read(cx).store;
    let locale = store.locale();
    let projects = SidebarSnapshot::from_store(store).projects;
    let destinations: Vec<_> = projects.into_iter().filter(|project| {
        project.accepts_sessions() && project.workspace_id != target.workspace_id
            && target.project_path.as_deref() != Some(project.path.as_str())
    }).collect();
    let label = pick(locale, "Mover para projeto", "Move to project");
    let icon = menu_icon("ArrowRightLeft", Theme::global(cx));
    if destinations.is_empty() {
        return menu.item(PopupMenuItem::new(label).icon(icon).disabled(true));
    }
    let target = target.clone();
    menu.submenu_with_icon(Some(icon), label, window, cx, move |menu, _, cx| {
        destinations.iter().fold(menu, |menu, project| {
            menu.item(command_item(
                &target, project.name.clone(), menu_icon("Folder", Theme::global(cx)), SessionCommand::move_to_project(&project.path),
            ))
        })
    })
}

fn append_snooze_menu(menu: PopupMenu, target: &SessionMenuTarget, window: &mut Window, cx: &mut Context<PopupMenu>) -> PopupMenu {
    let locale = target.model.read(cx).store.locale();
    let icon = menu_icon("Clock", Theme::global(cx));
    if target.is_snoozed {
        return menu.item(command_item(
            target, pick(locale, "Retomar", "Resume"), icon,
            SessionCommand::new("sessionSnooze", json!({ "snoozed": false })),
        ));
    }
    if !target.can_snooze {
        return menu;
    }
    let choices = [
        (pick(locale, "1 hora", "1 hour"), Some("hour")),
        (pick(locale, "Até amanhã", "Until tomorrow"), Some("tomorrow")),
        (pick(locale, "1 semana", "1 week"), Some("week")),
        (pick(locale, "Sem prazo", "Indefinitely"), None),
    ];
    let target = target.clone();
    menu.submenu_with_icon(Some(icon), pick(locale, "Adiar", "Snooze"), window, cx, move |menu, _, _| {
        choices.iter().fold(menu, |menu, (label, duration)| {
            let mut input = json!({ "snoozed": true });
            if let Some(duration) = duration {
                input["duration"] = json!(duration);
            }
            menu.item(command_item(&target, *label, None, SessionCommand::new("sessionSnooze", input)))
        })
    })
}

fn menu_icon(name: &str, theme: &Theme) -> Icon {
    Icon::default().path(kit::icon_path(name)).with_size(theme.icon.md)
}

fn command_item(
    target: &SessionMenuTarget, label: impl Into<SharedString>, icon: impl Into<Option<Icon>>, command: SessionCommand,
) -> PopupMenuItem {
    let target = target.clone();
    PopupMenuItem::new(label).when_some(icon.into(), |item, icon| item.icon(icon))
        .on_click(move |_, window, cx| target.execute(command.clone(), window, cx))
}

#[derive(Clone)]
struct SessionCommand {
    name: &'static str,
    input: Value,
}

impl SessionCommand {
    fn new(name: &'static str, input: Value) -> Self {
        Self { name, input }
    }

    fn move_to_project(path: &str) -> Self {
        Self::new("sessionMoveToProject", json!({ "path": path }))
    }
}

impl SessionMenuTarget {
    fn execute(&self, mut command: SessionCommand, window: &mut Window, cx: &mut App) {
        if matches!(command.name, "sessionMove" | "sessionDuplicate") && !self.is_current_project(cx) {
            return;
        }
        command.input["id"] = json!(self.session_id);
        let reply = self.model.read(cx).call(command.name, command.input.clone(), cx);
        let target = self.clone();
        window.spawn(cx, async move |cx| {
            let response = reply.await;
            let _ = cx.update(|window, cx| match response {
                Ok(_) => target.refresh_after_command(command, cx),
                Err(error) => crate::shell::toast_error(error, window, cx),
            });
        }).detach();
    }

    fn refresh_after_command(&self, command: SessionCommand, cx: &mut App) {
        self.model.update(cx, |model, cx| {
            if let Some(path) = &self.project_path {
                model.refresh_external_project_sessions(path, cx);
            }
            if let Some(path) = command.input["path"].as_str() {
                model.refresh_external_project_sessions(path, cx);
            }
            if command.name == "sessionDuplicate" && model.store.ui.view == "sessions" {
                model.navigate("agent", cx);
            }
        });
    }

    fn ask_new_group(&self, window: &mut Window, cx: &mut App) {
        let locale = self.model.read(cx).store.locale().to_owned();
        let prompt = NamePrompt {
            heading: pick(&locale, "Novo grupo", "New group"),
            placeholder: pick(&locale, "Nome do grupo", "Group name"),
            current: String::new(),
            locale,
        };
        let target = self.clone();
        ask_name(prompt, window, cx, move |name, window, cx| {
            if !target.is_current_project(cx) {
                return;
            }
            let target = target.clone();
            let model = target.model.clone();
            change_group(&model, GroupCommand::create(name), WindowScope { window, cx }, move |answer, window, cx| {
                if let Some(group_id) = answer["id"].as_str() {
                    target.execute(SessionCommand::new("sessionMove", json!({ "folder": group_id })), window, cx);
                }
            });
        });
    }
}
