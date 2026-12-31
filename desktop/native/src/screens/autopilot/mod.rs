mod controls;
mod frames;
mod input;
mod permission;
mod screen;
pub mod settings;
pub(crate) mod setup;
mod state;
mod view;

use gpui_kit::{App, KeyBinding, NoAction};

pub(crate) use screen::SCREEN_CONTEXT;
pub(crate) use view::AutopilotView;
pub(crate) use state::read_screens;

pub(crate) fn bind_screen_keys(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("tab", NoAction {}, Some(SCREEN_CONTEXT)),
        KeyBinding::new("shift-tab", NoAction {}, Some(SCREEN_CONTEXT)),
    ]);
}
