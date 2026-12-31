use super::*;

pub(super) fn project_actions_menu(
    menu: PopupMenu,
    target: &ProjectMenuTarget,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let theme = &Theme::global(cx).clone();
    let locale = &target.locale;
    let edit_view = target.view.clone();
    let project = project_target(&target.project);
    let menu = if target.project.missing {
        menu.item(
            PopupMenuItem::new(locate_folder_label(locale))
                .icon(project_menu_icon("FolderOpen", theme))
                .on_click(project_command_on_click(target, "projectRelocate", json!({ "path": target.project.path }))),
        )
    } else if target.project.current {
        menu
    } else {
        menu.item(
            PopupMenuItem::new(pick(locale, "Abrir projeto", "Open project"))
                .icon(project_menu_icon("FolderOpen", theme))
                .on_click(project_command_on_click(target, "workspaceOpen", json!({ "path": target.project.path }))),
        )
    };
    let menu = menu.item(PopupMenuItem::new(edit_project_label(locale)).icon(project_menu_icon("Pencil", theme)).on_click(
        move |_, window, cx| {
            if let Some(view) = edit_view.upgrade() {
                open_project_editor(view.read(cx).model.clone(), project.clone(), window, cx);
            }
        },
    ));
    let menu = append_archive_action(menu, target, target.project.archived, theme);
    let menu = append_space_destinations(menu, target, window, cx);
    append_removal_action(menu, target, theme)
}

pub(super) fn append_space_destinations(
    menu: PopupMenu,
    target: &ProjectMenuTarget,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let Some(view) = target.view.upgrade() else { return menu };
    let snapshot = &view.read(cx).sidebar_snapshot;
    let spaces = snapshot.project_spaces.spaces.clone();
    if spaces.len() < 2 {
        return menu;
    }
    let label = pick(&target.locale, "Mover para espaço", "Move to space");
    let icon = project_menu_icon("Layers", Theme::global(cx));
    let target = target.clone();
    menu.submenu_with_icon(Some(icon), label, window, cx, move |menu, _, cx| {
        spaces.iter().fold(menu.check_side(Side::Right), |menu, space| {
            let current = space.workspace_ids.contains(&target.project.workspace_id);
            let input = json!({ "path": target.project.path, "spaceId": space.id });
            menu.item(
                PopupMenuItem::new(space.label(&target.locale))
                    .icon(space.menu_icon(Theme::global(cx)))
                    .checked(current)
                    .disabled(current)
                    .on_click(project_command_on_click(&target, "projectMoveToSpace", input)),
            )
        })
    })
}

pub(super) fn append_archive_action(menu: PopupMenu, target: &ProjectMenuTarget, is_archived: bool, theme: &Theme) -> PopupMenu {
    let locale = &target.locale;
    let (archive_label, archive_icon) = if is_archived {
        (pick(locale, "Desarquivar projeto", "Unarchive project"), "ArchiveRestore")
    } else {
        (pick(locale, "Arquivar projeto", "Archive project"), "Archive")
    };
    menu.item(PopupMenuItem::new(archive_label).icon(project_menu_icon(archive_icon, theme)).on_click(project_command_on_click(
        target,
        "projectArchive",
        json!({ "path": target.project.path, "workspaceId": target.project.workspace_id, "archived": !is_archived }),
    )))
}

pub(super) fn append_removal_action(menu: PopupMenu, target: &ProjectMenuTarget, theme: &Theme) -> PopupMenu {
    let locale = &target.locale;
    let removal = target.clone();
    menu.item(PopupMenuItem::separator()).item(
        PopupMenuItem::new(pick(locale, "Remover projeto…", "Remove project…"))
            .icon(project_menu_icon("Trash2", theme))
            .on_click(move |_, window, cx| {
                let view = removal.view.clone();
                let input = json!({ "path": removal.project.path, "workspaceId": removal.project.workspace_id });
                confirm_remove_project(&removal.project, &removal.locale, WindowScope { window, cx }, move |window, cx| {
                    if let Some(view) = view.upgrade() {
                        view.update(cx, |this, cx| this.run_act("projectRemove", input.clone(), window, cx));
                    }
                });
            }),
    )
}

pub(super) fn project_menu_icon(name: &str, theme: &Theme) -> Icon {
    Icon::default().path(kit::icon_path(name)).with_size(theme.icon.md)
}

pub(super) fn project_command_on_click(
    target: &ProjectMenuTarget,
    command: &'static str,
    input: Value,
) -> impl Fn(&ClickEvent, &mut Window, &mut App) + 'static {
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
