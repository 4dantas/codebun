use super::*;

impl FileTab {
    pub(super) fn save_draft_later(&mut self, cx: &mut Context<Self>) {
        if self.recovery.is_some() {
            return;
        }
        self.draft_timer = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(300)).await;
            this.update(cx, |this, cx| this.save_draft(cx)).ok();
        }));
    }

    pub(super) fn save_draft(&mut self, cx: &mut Context<Self>) {
        let Some(text) = self.text(cx) else { return };
        let failed = self.storage.write_draft(&Draft::new(&self.path, text, self.base.clone())).is_err();
        if failed != self.has_draft_failure {
            self.has_draft_failure = failed;
            cx.notify();
        }
    }

    pub fn discard_draft(&mut self, cx: &mut Context<Self>) -> bool {
        self.draft_timer = None;
        let is_discarded = self.storage.discard_draft(&self.path).is_ok();
        self.has_draft_failure = !is_discarded;
        cx.notify();
        is_discarded
    }

    pub(super) fn restore_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = self.recovery.take() else { return };
        let format = draft.base.format.or(self.base.format);
        self.base = Base { format, ..draft.base.clone() };
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| {
                editor.set_readonly(false, cx);
                editor.replace_all(draft.text.clone(), window, cx);
            });
        }
        if let Some(disk) = self.recovery_disk.clone().filter(|disk| draft.changed(&disk.base())) {
            self.conflict = Some(disk);
        }
        let dirty = self.text(cx).is_some_and(|text| text != self.base.text);
        self.set_dirty(dirty, cx);
        cx.notify();
    }

    pub(super) fn drop_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.discard_draft(cx) {
            return;
        }
        self.recovery = None;
        match self.recovery_disk.clone() {
            Some(disk) if !self.missing => self.show_disk_text(&disk, window, cx),
            _ => self.start(window, cx),
        }
    }
}
