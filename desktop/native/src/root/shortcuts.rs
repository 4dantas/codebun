use gpui_kit::{Modifiers, SharedString};

use crate::conversation::sessions::SessionStep;
use crate::design::key_badge::is_terminal_toggle_key;
use crate::screens::settings::ZoomStep;
use crate::shell::ViewItem;

#[derive(Clone, Copy, Default)]
pub(super) struct ShortcutContext {
    pub(super) terminal: bool,
    pub(super) composer: bool,
    pub(super) editor: bool,
    pub(super) workbench: bool,
    pub(super) dialog: bool,
    pub(super) whiteboard: bool,
    pub(super) files: bool,
    pub(super) chat: bool,
    pub(super) session_row_focused: bool,
}

#[derive(Debug, PartialEq)]
pub(super) enum Shortcut {
    Palette,
    Search,
    Symbols,
    Sidebar,
    Panel,
    OpenFile,
    OpenFolder,
    NewWindow,
    View(SharedString),
    Agent,
    Inspector,
    WorkspaceMenu,
    Space(usize),
    Zoom(ZoomStep),
    Session(SessionStep),
    RenameSession,
}

fn zoom_step(key: &str) -> Option<ZoomStep> {
    match key {
        "=" | "+" => Some(ZoomStep::In),
        "-" | "_" => Some(ZoomStep::Out),
        "0" => Some(ZoomStep::Reset),
        _ => None,
    }
}

fn session_step(key: &str, modifiers: &Modifiers) -> Option<SessionStep> {
    if modifiers.alt || !(modifiers.control || modifiers.platform) {
        return None;
    }
    match (key, modifiers.shift) {
        ("{", _) | ("[", true) => Some(SessionStep::Previous),
        ("}", _) | ("]", true) => Some(SessionStep::Next),
        (_, false) => key.parse().ok().filter(|number| (1..=9).contains(number)).map(SessionStep::Jump),
        _ => None,
    }
}

pub(super) fn shortcut(key: &str, modifiers: &Modifiers, shortcut_context: ShortcutContext, views: &[ViewItem]) -> Option<Shortcut> {
    let has_command_modifier = modifiers.control || modifiers.platform;
    let is_unmodified = !has_command_modifier && !modifiers.alt && !modifiers.shift && !modifiers.function;
    let is_terminal_toggle = has_command_modifier && is_terminal_toggle_key(key);
    if has_command_modifier && !modifiers.alt && !shortcut_context.whiteboard {
        let is_files_forward = shortcut_context.files && (key == "_" || key == "-" && modifiers.shift);
        if let Some(step) = zoom_step(key).filter(|_| !is_files_forward) {
            return Some(Shortcut::Zoom(step));
        }
    }
    if (shortcut_context.terminal && !is_terminal_toggle) || shortcut_context.dialog {
        return None;
    }
    let is_command_chord = has_command_modifier && !modifiers.shift && !modifiers.alt;
    if shortcut_context.workbench && (is_command_chord && key == "k" || is_unmodified && key == "f10") {
        return Some(Shortcut::Palette);
    }
    if has_command_modifier
        && !modifiers.alt
        && let Some(action) = window_shortcut(key, modifiers, &shortcut_context)
    {
        return Some(action);
    }
    if !shortcut_context.workbench {
        return None;
    }
    if is_unmodified {
        function_key_shortcut(key, &shortcut_context, views)
    } else {
        workbench_shortcut(key, modifiers, &shortcut_context)
    }
}

fn window_shortcut(key: &str, modifiers: &Modifiers, shortcut_context: &ShortcutContext) -> Option<Shortcut> {
    match key {
        "n" if modifiers.shift => Some(Shortcut::NewWindow),
        "o" if modifiers.shift => Some(Shortcut::OpenFolder),
        "o" if !shortcut_context.composer => Some(Shortcut::OpenFile),
        _ => None,
    }
}

fn workbench_shortcut(key: &str, modifiers: &Modifiers, shortcut_context: &ShortcutContext) -> Option<Shortcut> {
    let has_command_modifier = modifiers.control || modifiers.platform;
    if has_command_modifier && modifiers.alt && !modifiers.shift
        && let Ok(number @ 0..=9) = key.parse::<usize>() {
        return Some(Shortcut::Space(number));
    }
    if shortcut_context.chat
        && let Some(step) = session_step(key, modifiers)
    {
        return Some(Shortcut::Session(step));
    }
    if !has_command_modifier {
        return None;
    }
    if is_terminal_toggle_key(key) {
        return Some(Shortcut::Panel);
    }
    match (key, modifiers.shift, modifiers.alt) {
        ("p", false, false) => Some(Shortcut::Search),
        ("t", false, false) => Some(Shortcut::Symbols),
        ("b", false, false) => Some(Shortcut::Sidebar),
        (",", false, false) => Some(Shortcut::View("settings".into())),
        ("x", true, false) => Some(Shortcut::View("plugins".into())),
        _ => None,
    }
}

fn function_key_shortcut(key: &str, shortcut_context: &ShortcutContext, views: &[ViewItem]) -> Option<Shortcut> {
    match key {
        "f2" if shortcut_context.session_row_focused => Some(Shortcut::RenameSession),
        "f2" if shortcut_context.editor => None,
        "f2" => Some(Shortcut::WorkspaceMenu),
        "f4" => Some(Shortcut::Agent),
        "f5" => Some(Shortcut::Inspector),
        "f3" if shortcut_context.editor => None,
        _ if key.starts_with('f') && key.len() > 1 => views.iter()
            .find(|view| view.shortcut.as_deref().is_some_and(|shortcut| shortcut.eq_ignore_ascii_case(key)))
            .map(|view| Shortcut::View(view.id.clone())),
        _ => None,
    }
}
