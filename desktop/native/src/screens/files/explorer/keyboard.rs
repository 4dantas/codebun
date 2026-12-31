use std::time::{Duration, Instant};

use gpui_kit::component::input::Escape;

use super::*;
use crate::screens::files::rename::RenameSymbol;
use crate::screens::files::model::type_ahead;

const TYPE_AHEAD_PAUSE: Duration = Duration::from_millis(600);

struct CursorMove {
    position: isize,
    shift: bool,
    control: bool,
}

struct NavigationRow<'a> {
    rows: &'a [Row],
    index: Option<usize>,
    row: Option<&'a Row>,
}

impl Explorer {
    pub(super) fn on_key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if !self.focus.is_focused(window) || self.busy || event.keystroke.modifiers.alt {
            return;
        }
        let rows = self.row_list();
        let index = self.cursor.as_ref().and_then(|cursor| rows.iter().position(|row| row.path == *cursor));
        let row = index.map(|index| rows[index].clone());
        let modifiers = event.keystroke.modifiers;
        let control = modifiers.control || modifiers.platform;
        let key = event.keystroke.key.as_str();
        if control && self.run_selection_shortcut(key, row.as_ref(), window, cx) {
            cx.stop_propagation();
            return;
        }
        if self.run_navigation_key(event, NavigationRow { rows: &rows, index, row: row.as_ref() }, cx) {
            cx.stop_propagation();
        }
    }

    fn run_selection_shortcut(&mut self, key: &str, row: Option<&Row>, window: &mut Window, cx: &mut Context<Self>) -> bool {
        match key {
            "a" => self.select_all(cx),
            "c" | "x" => self.remember(row, key == "x", window, cx),
            "v" => self.paste(row, window, cx),
            _ => return false,
        }
        true
    }

    fn run_navigation_key(
        &mut self,
        event: &KeyDownEvent,
        NavigationRow { rows, index, row }: NavigationRow<'_>,
        cx: &mut Context<Self>,
    ) -> bool {
        let modifiers = event.keystroke.modifiers;
        let control = modifiers.control || modifiers.platform;
        let key = event.keystroke.key.as_str();
        let shift = modifiers.shift;
        let go = |this: &mut Self, position: isize, cx: &mut Context<Self>| this.move_cursor(rows, CursorMove { position, shift, control }, cx);
        let position = index.map_or(-1, |index| index as isize);
        let folder = row.filter(|row| row.kind != Kind::File && self.openable(row));
        let is_expanded = folder.is_some_and(|row| self.expanded.contains(&row.path));
        match key {
            "down" => go(self, position + 1, cx),
            "up" => go(self, position - 1, cx),
            "home" => go(self, 0, cx),
            "end" => go(self, rows.len() as isize - 1, cx),
            "right" if folder.is_some() => {
                if is_expanded {
                    go(self, position + 1, cx)
                } else {
                    let path = folder.unwrap().path.clone();
                    self.expand(&[path], true, cx)
                }
            }
            "left" if is_expanded => {
                let path = folder.unwrap().path.clone();
                self.expand(&[path], false, cx)
            }
            "left" if row.is_some() => {
                let depth = row.unwrap().depth;
                if let Some(parent) = rows[..index.unwrap()].iter().rposition(|other| other.depth < depth) {
                    go(self, parent as isize, cx);
                }
            }
            "escape" if !self.selection.is_empty() => {
                self.selection.clear();
                cx.notify();
            }
            _ if row.is_some_and(|row| self.run_row_shortcut(key, row, cx)) => {}
            _ => {
                let Some(typed) = event.keystroke.key_char.clone().filter(|typed| !control && typed.chars().count() == 1) else {
                    return false;
                };
                if let Some(found) = self.type_ahead_match(rows, index, typed) {
                    go(self, found as isize, cx);
                }
            }
        }
        true
    }

    fn run_row_shortcut(&mut self, key: &str, row: &Row, cx: &mut Context<Self>) -> bool {
        match key {
            "enter" => self.activate(row, true, cx),
            "space" => self.select(row, false, true, cx),
            "delete" => {
                let paths = self.selection_or_row(Some(row));
                if !paths.is_empty() {
                    cx.emit(ExplorerEvent::Trash(paths));
                }
            }
            _ => return false,
        }
        true
    }

    fn move_cursor(&mut self, rows: &[Row], CursorMove { position, shift, control }: CursorMove, cx: &mut Context<Self>) {
        if rows.is_empty() {
            return;
        }
        let target = rows[position.clamp(0, rows.len() as isize - 1) as usize].clone();
        if control {
            self.cursor = Some(target.path.clone());
        } else {
            self.select(&target, shift, false, cx);
        }
        if let Some(line) = self.row_index(&target.path) {
            self.scroll.scroll_to_item(line, ScrollStrategy::Nearest);
        }
        cx.notify();
    }

    fn type_ahead_match(&mut self, rows: &[Row], index: Option<usize>, typed: String) -> Option<usize> {
        let now = Instant::now();
        let prefix = if now.duration_since(self.type_ahead_buffer.1) < TYPE_AHEAD_PAUSE {
            format!("{}{typed}", self.type_ahead_buffer.0)
        } else {
            typed
        };
        self.type_ahead_buffer = (prefix.clone(), now);
        type_ahead(rows, index, &prefix)
    }

    pub(super) fn rename_under_cursor(&mut self, _: &RenameSymbol, window: &mut Window, cx: &mut Context<Self>) {
        let under_cursor = self.cursor.as_ref().and_then(|cursor| self.row_list().into_iter().find(|row| row.path == *cursor));
        match under_cursor {
            Some(row) if self.focus.is_focused(window) && !self.busy => self.start_rename(&row, window, cx),
            _ => cx.propagate(),
        }
    }

    pub(super) fn escape(&mut self, _: &Escape, window: &mut Window, cx: &mut Context<Self>) {
        if self.name.is_some() {
            self.focus.focus(window, cx);
            self.finish(None, window, cx);
        } else if self.filtering(cx) {
            self.query.update(cx, |query, cx| query.set_value("", window, cx));
            self.search(window, cx);
        } else {
            cx.propagate();
        }
    }
}
