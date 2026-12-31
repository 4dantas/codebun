pub(crate) mod github;
pub(crate) mod preview_controls;
pub(crate) mod screen_requests;
mod commands;
pub(crate) mod dialogs;
mod popup_menu;
pub(crate) mod project_editor;
mod recent;
pub(crate) mod scope_choices;
mod status_bar;
mod title_bar;
pub(crate) mod views;
mod widgets;
mod workspace_menu;
#[cfg(test)]
mod tests;

pub(crate) use commands::*;
pub(crate) use popup_menu::{MenuAnchor, MenuLabel, Popup, entry, menu_at, toggle_menu};
pub(crate) use recent::*;
pub(crate) use crate::design::format::abbreviate_home_under;
pub(crate) use crate::design::key_badge::tooltip;
pub(crate) use status_bar::StatusBar;
pub(crate) use title_bar::{TitleBarCallbacks, TitleBarView, window_controls::title_bar_options};
#[cfg(target_os = "macos")]
pub(crate) use title_bar::window_controls::align_traffic_lights;
pub(crate) use views::ViewItem;
pub(crate) use widgets::*;
pub(crate) use workspace_menu::build_workspace_menu;
