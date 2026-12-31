use super::*;

impl FileTab {
    #[cfg(test)]
    pub fn diagnostic_count(&self, cx: &App) -> usize {
        self.editor.as_ref().and_then(|editor| editor.read(cx).diagnostics().map(|set| set.len())).unwrap_or(0)
    }

    #[cfg(test)]
    pub fn cursor_line(&self, cx: &App) -> Option<u32> {
        Some(self.editor.as_ref()?.read(cx).cursor_position().line + 1)
    }

    pub fn caret_report(&self, cx: &App) -> Option<super::super::editor_state_report::CaretReport> {
        let (line, column) = self.cursor_location(cx)?;
        let editor = self.editor.as_ref()?.read(cx);
        let selection = super::super::editor_state_report::selection_report(editor.text(), editor.selected_range(), &self.path);
        Some(super::super::editor_state_report::CaretReport { line, column, selection })
    }

    pub fn cursor_location(&self, cx: &App) -> Option<(u32, u32)> {
        let editor = self.editor.as_ref().filter(|_| !self.is_jump_pending && matches!(self.load, Load::Text { .. }))?;
        let cursor = editor.read(cx).cursor_position();
        Some((cursor.line + 1, cursor.character + 1))
    }

    pub fn go_to(&mut self, line: u32, column: u32, window: &mut Window, cx: &mut Context<Self>) {
        if self.mode == Mode::Preview {
            self.mode = Mode::Code;
        }
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| {
                editor.set_cursor_position(Position::new(line.saturating_sub(1), column.saturating_sub(1)), window, cx)
            });
        }
        cx.notify();
    }

    pub fn open_go_to_line(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.editor.is_none() {
            return;
        }
        let ui_locale = self.ui_locale(cx);
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(text::goto_placeholder(ui_locale)));
        let subscription = cx.subscribe_in(&input, window, |this, input, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => {
                if let Some((line, column)) = parse_line(&input.read(cx).value()) {
                    this.go_to_line_input = None;
                    this.go_to(line, column, window, cx);
                }
            }
            InputEvent::Blur => {
                this.go_to_line_input = None;
                cx.notify();
            }
            _ => {}
        });
        self._subscriptions.push(subscription);
        input.read(cx).focus_handle(cx).focus(window, cx);
        self.go_to_line_input = Some(input);
        cx.notify();
    }
}
