use super::*;

impl Dialogs {
    pub(super) fn modal(&mut self, payload: &Value, window: &mut Window, cx: &mut Context<Self>) {
        if payload.is_null() {
            if self.modal.take().is_none() {
                return;
            }
        } else {
            let Ok(next) = ModalView::decode(payload) else {
                return;
            };
            if let Some(id) = &next.replace_id
                && self.modal.as_ref().is_none_or(|menu| menu.view.id != *id)
            {
                return;
            }
            let generic = next.is_generic();
            if self.modal.is_none() {
                if !generic {
                    return;
                }
                self.covered_focus = self.question.as_ref().and_then(|question| {
                    window
                        .focused(cx)
                        .map(|focus| (question.request.id.clone(), focus))
                });
            }
            self.modal = generic.then(|| Menu::new(next, cx));
        }
        self.present(window, cx);
        self.restore_focus(window, cx);
    }

    pub(super) fn wait_for_dialog_close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        const DIALOG_POLL_INTERVAL: Duration = Duration::from_millis(400);
        if self.waiting_for_dialog.is_some() {
            return;
        }
        self.waiting_for_dialog = Some(cx.spawn_in(window, async move |view, cx| {
            loop {
                cx.background_executor().timer(DIALOG_POLL_INTERVAL).await;
                if cx.update(|window, cx| !window.has_active_dialog(cx)).unwrap_or(true) {
                    break;
                }
            }
            let _ = view.update_in(cx, |this, window, cx| {
                this.waiting_for_dialog.take();
                this.present(window, cx);
            });
        }));
    }

    pub(super) fn next_question(&self) -> Option<&Request> {
        if self.modal.is_some() || self.question.is_some() {
            return None;
        }
        self.pending.iter().find(|request| !self.is_deferred(request) && !self.sending.contains(&request.id))
    }

    pub(super) fn present(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(request) = self.next_question() {
            if !self.open && window.has_active_dialog(cx) {
                self.wait_for_dialog_close(window, cx);
                return;
            }
            let quiet = !self.open && window.focused_input(cx).is_some_and(|input| !input.value(cx).trim().is_empty());
            self.question = Some(self.open_question(request.clone(), quiet, window, cx));
            if self.open {
                self.focus(window, cx);
            }
        }
        self.waiting_for_dialog.take();

        cx.notify();
        let visible = self.modal.is_some() || self.question.as_ref().is_some_and(|question| !question.request.is_visual());
        match (self.open, visible) {
            (false, true) => {
                self.open = true;
                let view = cx.entity().downgrade();
                window.open_dialog(cx, move |dialog, window, cx| {
                    let Some(entity) = view.upgrade() else {
                        return dialog;
                    };
                    entity.read(cx).render(dialog, &view, window, cx)
                });
                self.focus(window, cx);
            }
            (true, false) => {
                self.open = false;
                window.close_dialog(cx);
            }
            (true, true) => window.refresh(),
            (false, false) => {}
        }
    }

    pub(super) fn reopen(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(request) = self.pending.iter().find(|request| request.id == id) else {
            return;
        };
        self.later.remove(id);
        if self.question.as_ref().is_none_or(|question| question.request.id != id) {
            let request = request.clone();
            if let Some(previous) = self.question.take() {
                self.keep_question_for_later(previous, cx);
            }
            self.question = Some(self.open_question(request, false, window, cx));
        }
        self.present(window, cx);
        self.focus(window, cx);
    }

    pub(super) fn open_question(
        &self,
        request: Request,
        quiet: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> QuestionDialog {
        let draft = questions::saved(&request.id, cx).cloned();
        let mut question = QuestionDialog::new(
            crate::shell::dialogs::questions::QuestionRequest { request, quiet, locale: &self.locale },
            &self.documents,
            window,
            cx,
        );
        if let Some(draft) = draft {
            question.restore_draft(draft, window, cx);
        }
        question
    }
}
