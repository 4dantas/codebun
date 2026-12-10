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
use super::recent::{abbreviate_home, recent_entries};

const RECENT_IN_MENU: usize = 6;

pub(crate) fn build_workspace_menu(
    model: &Entity<Model>,
    recent_paths: &[String],
    cx: &App,
) -> impl FnOnce(PopupMenu, &mut Window, &mut Context<PopupMenu>) -> PopupMenu + 'static {
    let model = model.clone();
    let store = &model.read(cx).store;
    let locale = if store.locale() == "pt" { "pt" } else { "en" };
    let workspace = &store.snapshot["conversation"]["workspace"];
    let has_workspace = store.snapshot["welcome"] != true && !workspace.is_null();
    let active = workspace["activeRootId"].clone();
    let folders = workspace["folders"].as_array().cloned().unwrap_or_default();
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
                    folder["name"].as_str().unwrap_or_default().to_owned(),
                    abbreviate_home(folder["path"].as_str().unwrap_or_default()),
                    None,
                    move |window, cx| run_command(&model, "rootSelect", json!({ "id": id }), window, cx),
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
            menu = menu.item(entry_with_icon_size(icon_size, recent_entry.name, recent_entry.place, None, move |window, cx| {
                run_command(&model, "workspaceOpen", json!({ "path": path }), window, cx)
            }));
        }
        let add_folder_model = model.clone();
        menu.separator().item(entry_with_icon_size(
            icon_size,
            pick(locale, "Adicionar pasta ao workspace…", "Add folder to workspace…"),
            "",
            Some("FolderPlus"),
            move |window, cx| run_command(&add_folder_model, "workspaceAddFolder", Value::Null, window, cx),
        ).disabled(!has_workspace)).item(entry_with_icon_size(
            icon_size,
            pick(locale, "Abrir workspace…", "Open workspace…"),
            "Ctrl+Shift+O",
            Some("FolderOpen"),
            move |window, cx| run_command(&model, "workspacePick", Value::Null, window, cx),
        ))
    }
}
