use crate::design::WindowScope;
use crate::shell::MenuLabel;
use gpui_kit::*;
use gpui_kit::component::menu::PopupMenu;
use gpui_kit::component::menu::PopupMenuItem;
use serde_json::Value;
use serde_json::json;
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::theme::Theme;
use super::commands::run_command;
use super::popup_menu::entry_with_icon_size;
use super::project_editor::{ProjectTarget, edit_project_label, open_project_editor};
use super::recent::{abbreviate_home, recent_entries};

const RECENT_IN_MENU: usize = 6;

pub(crate) fn build_workspace_menu(
    model: &Entity<Model>,
    recent_paths: &[String],
    cx: &App,
) -> impl FnOnce(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu + 'static {
    let model = model.clone();
    let store = &model.read(cx).store;
    let locale = store.locale();
    let workspace = &store.snapshot["conversation"]["workspace"];
    let project = ProjectTarget::current(&store.snapshot);
    let active = workspace["activeRootId"].clone();
    let folders = workspace["folders"].as_array().filter(|_| project.is_some()).cloned().unwrap_or_default();
    let source = workspace["source"].as_str().map(str::to_owned);
    let current = folders.iter().find(|folder| folder["id"] == active);
    let open: Vec<&str> = source.as_deref().into_iter().chain(current.and_then(|folder| folder["path"].as_str())).collect();
    let recent = recent_entries(recent_paths, &open);
    move |mut menu, _, cx| {
        let icon_size = Theme::global(cx).icon.md;
        if !folders.is_empty() {
            menu = menu.item(PopupMenuItem::label(pick(locale, "Pastas", "Folders")));
        }
        for folder in &folders {
            let (model, id) = (model.clone(), folder["id"].clone());
            menu = menu.item(
                entry_with_icon_size(
                    icon_size,
                    MenuLabel {
                        label: folder["name"].as_str().unwrap_or_default().to_owned(),
                        hint: abbreviate_home(folder["path"].as_str().unwrap_or_default()),
                        icon: None,
                    },
                    move |window, cx| run_command(&model, "rootSelect", json!({ "id": id }), WindowScope { window, cx }),
                )
                .checked(folder["id"] == active)
                .disabled(folder["available"] == false),
            );
        }
        if !recent.is_empty() {
            menu = menu.item(PopupMenuItem::label(pick(locale, "Recentes", "Recent")));
        }
        for recent_entry in recent.into_iter().take(RECENT_IN_MENU) {
            let (model, path) = (model.clone(), recent_entry.path);
            menu = menu.item(entry_with_icon_size(icon_size, MenuLabel { label: recent_entry.name, hint: recent_entry.place, icon: None }, move |window, cx| {
                run_command(&model, "workspaceOpen", json!({ "path": path }), WindowScope { window, cx })
            }));
        }
        project_menu_actions(menu.separator(), &model, project, cx).item(entry_with_icon_size(
            icon_size,
            MenuLabel {
                label: pick(locale, "Abrir projeto…", "Open project…"), hint: "Ctrl+Shift+O", icon: Some("FolderOpen")
            },
            move |window, cx| run_command(&model, "workspacePick", Value::Null, WindowScope { window, cx }),
        ))
    }
}

pub(super) fn project_menu_actions(
    menu: PopupMenu,
    model: &Entity<Model>,
    project: Option<ProjectTarget>,
    cx: &App,
) -> PopupMenu {
    let icon_size = Theme::global(cx).icon.md;
    let locale = model.read(cx).store.locale();
    let add_model = model.clone();
    let edit_model = model.clone();
    let is_available = project.is_some();
    let add_path = project.as_ref().map(|project| project.path.clone());
    menu.item(
        entry_with_icon_size(
            icon_size,
            MenuLabel { label: edit_project_label(locale), hint: "", icon: Some("Pencil") },
            move |window, cx| {
                if let Some(project) = &project {
                    open_project_editor(edit_model.clone(), project.clone(), window, cx);
                }
            },
        )
        .disabled(!is_available),
    )
    .item(
        entry_with_icon_size(
            icon_size,
            MenuLabel {
                label: pick(locale, "Adicionar pasta ao projeto…", "Add folder to project…"),
                hint: "",
                icon: Some("FolderPlus"),
            },
            move |window, cx| {
                if let Some(path) = &add_path {
                    run_command(&add_model, "projectFolderAdd", json!({ "path": path }), WindowScope { window, cx });
                }
            },
        )
        .disabled(!is_available),
    )
}
