use gpui_kit::{Modifiers, SharedString};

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
    Zoom(ZoomStep),
}

fn zoom_step(key: &str) -> Option<ZoomStep> {
    match key {
        "=" | "+" => Some(ZoomStep::In),
        "-" | "_" => Some(ZoomStep::Out),
        "0" => Some(ZoomStep::Reset),
        _ => None,
    }
}

pub(super) fn shortcut(key: &str, modifiers: &Modifiers, shortcut_context: ShortcutContext, views: &[ViewItem]) -> Option<Shortcut> {
    let has_command_modifier = modifiers.control || modifiers.platform;
    let is_unmodified = !has_command_modifier && !modifiers.alt && !modifiers.shift && !modifiers.function;
    let is_command_chord = has_command_modifier && !modifiers.shift && !modifiers.alt;
    let is_terminal_toggle = has_command_modifier && is_terminal_toggle_key(key);
    if has_command_modifier && !modifiers.alt && !shortcut_context.whiteboard {
        if let Some(step) = zoom_step(key) {
            return Some(Shortcut::Zoom(step));
        }
    }
    if shortcut_context.terminal && !is_terminal_toggle {
        return None;
    }
    if shortcut_context.workbench && (is_command_chord && key == "k" || is_unmodified && key == "f10") {
        return Some(Shortcut::Palette);
    }
    if shortcut_context.dialog {
        return None;
    }
    if has_command_modifier && !modifiers.alt {
        match key {
            "n" if modifiers.shift => return Some(Shortcut::NewWindow),
            "o" if modifiers.shift => return Some(Shortcut::OpenFolder),
            "o" if !shortcut_context.composer => return Some(Shortcut::OpenFile),
            _ => {}
        }
    }
    if !shortcut_context.workbench {
        return None;
    }
    if is_command_chord && key == "p" {
        return Some(Shortcut::Search);
    }
    if is_command_chord && key == "t" {
        return Some(Shortcut::Symbols);
    }
    if is_command_chord && key == "b" {
        return Some(Shortcut::Sidebar);
    }
    if is_terminal_toggle {
        return Some(Shortcut::Panel);
    }
    if has_command_modifier && !modifiers.alt {
        return match (key, modifiers.shift) {
            (",", false) => Some(Shortcut::View("settings".into())),
            ("x", true) => Some(Shortcut::View("plugins".into())),
            _ => None,
        };
    }
    if !is_unmodified {
        return None;
    }
    match key {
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
