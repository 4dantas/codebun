use super::*;

impl Board {
    pub(in super::super) fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let keys = &event.keystroke;
        let has_command_modifier = keys.modifiers.control || keys.modifiers.platform;
        if self.typing.is_some() {
            if keys.key == "escape" || (has_command_modifier && keys.key == "enter") {
                self.commit_text(cx);
                self.focus.focus(window, cx);
                cx.stop_propagation();
            }
            return;
        }
        if self.read_only && !(has_command_modifier && matches!(keys.key.as_str(), "=" | "+" | "-" | "c" | "a")) {
            return;
        }
        if !self.apply_shortcut(event, window, cx) {
            return;
        }
        cx.stop_propagation();
    }

    pub(super) fn apply_shortcut(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let keys = &event.keystroke;
        let has_command_modifier = keys.modifiers.control || keys.modifiers.platform;
        let is_shift_pressed = keys.modifiers.shift;
        match keys.key.as_str() {
            "z" if has_command_modifier && is_shift_pressed => self.redo(cx),
            "z" if has_command_modifier => self.undo(cx),
            "y" if has_command_modifier => self.redo(cx),
            "s" if has_command_modifier && self.path.is_none() => return false,
            "s" if has_command_modifier => self.save(cx).detach(),
            "c" if has_command_modifier => self.copy(cx),
            "x" if has_command_modifier => {
                self.copy(cx);
                self.delete(cx);
            }
            "v" if has_command_modifier => self.paste(cx),
            "d" if has_command_modifier => self.duplicate(cx),
            "a" if has_command_modifier => {
                self.selection = self.scene.live().filter(|(_, element)| !locked(element)).map(|(index, _)| index).collect();
                self.tool = Tool::Select;
                cx.notify();
            }
            "l" if has_command_modifier && is_shift_pressed => self.toggle_lock(cx),
            "]" | "}" if has_command_modifier => self.reorder(if is_shift_pressed || keys.key == "}" { Order::Front } else { Order::Forward }, cx),
            "[" | "{" if has_command_modifier => self.reorder(if is_shift_pressed || keys.key == "{" { Order::Back } else { Order::Backward }, cx),
            "delete" | "backspace" => self.delete(cx),
            "enter" if self.selection_without_bound_labels().len() == 1 => self.edit_selected_text(window, cx),
            "escape" if self.compact_style_open => {
                self.compact_style_open = false;
                cx.notify();
            }
            "escape" => {
                if self.selection.is_empty() && self.tool == Tool::Select {
                    return false;
                }
                self.selection.clear();
                self.tool = Tool::Select;
                cx.notify();
            }
            "=" | "+" if has_command_modifier => self.zoom_at(1.25, self.center(), cx),
            "-" if has_command_modifier => self.zoom_at(0.8, self.center(), cx),
            "q" if !has_command_modifier && !keys.modifiers.alt => self.toggle_repeated_drawing(cx),
            key if !has_command_modifier && !keys.modifiers.alt && self.drag.is_none() => {
                let Some(tool) = Tool::by_key(key) else { return false };
                self.choose_tool(tool, cx);
            }
            _ => return false,
        }
        true
    }
}
