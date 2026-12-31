use super::*;

impl FileTab {
    pub fn toggle_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.previewable() {
            let mode = if self.mode == Mode::Preview { Mode::Code } else { Mode::Preview };
            self.set_mode(mode, window, cx);
        }
    }

    pub(super) fn set_mode(&mut self, mode: Mode, window: &mut Window, cx: &mut Context<Self>) {
        self.mode = mode;
        self.refresh_preview(cx);
        self.focus(window, cx);
        cx.notify();
    }

    pub(super) fn previewable(&self) -> bool {
        (is_markdown(&self.name) || has_external_preview(&self.name)) && matches!(self.load, Load::Text { .. })
    }

    pub(crate) fn refresh_preview(&mut self, cx: &mut Context<Self>) {
        if !is_markdown(&self.name) || (self.mode == Mode::Code && self.model.read(cx).store.ui.view != "agent") {
            return;
        }
        let Some(editor) = &self.editor else { return };
        let text = editor.read(cx).value();
        match &self.preview {
            Some(view) => view.update(cx, |view, cx| view.set_text(&text, cx)),
            None => self.preview = Some(MarkdownDocument::open(&self.path, editor.clone(), &self.model, cx)),
        }
    }
}
