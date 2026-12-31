use super::*;

impl QuestionDialog {
    pub(super) fn go(&mut self, step: usize, window: &mut Window, cx: &mut Context<Dialogs>) {
        if step != self.step && step < self.answers.len() {
            let previous = &self.controls[self.step];
            let focus_was_in_step = previous.options.iter().any(|focus| focus.is_focused(window))
                || previous.field.focus_handle(cx).is_some_and(|focus| focus.is_focused(window));
            let nav_focus_will_be_lost =
                (step == 0 && self.back.is_focused(window)) || (step + 1 == self.answers.len() && self.next.is_focused(window));
            cx.emit(QuestionPreview::Closed);
            cx.notify();
            self.step = step;
            if focus_was_in_step || nav_focus_will_be_lost {
                let current = &self.controls[step];
                self.chosen_option(step)
                    .or_else(|| current.options.first().cloned())
                    .or_else(|| current.field.focus_handle(cx))
                    .unwrap_or_else(|| current.chip.clone())
                    .focus(window, cx);
            }
            window.refresh();
        }
    }

    pub(super) fn select(&mut self, index: usize, window: &mut Window, cx: &mut Context<Dialogs>) {
        let question = &self.request.questions[self.step];
        let Some(option) = question.options.get(index) else {
            return;
        };
        self.answers[self.step].pick(option, question.multiple);
        if self.request.is_visual() {
            let preview =
                self.chosen_index(self.step).filter(|choice| question.previews.get(*choice).is_some_and(Option::is_some));
            cx.emit(preview.map_or(QuestionPreview::Closed, QuestionPreview::Selected));
            cx.notify();
        }
        self.controls[self.step].options[index].focus(window, cx);
        self.show_note_of_choice(self.step, window, cx);
        window.refresh();
    }

    pub(super) fn chosen_option(&self, step: usize) -> Option<FocusHandle> {
        let choice = self.chosen_index(step)?;
        self.controls[step].options.get(choice).cloned()
    }

    pub(super) fn chosen_index(&self, step: usize) -> Option<usize> {
        let answer = &self.answers[step];
        let choice = answer.options.last().filter(|_| !answer.custom)?;
        self.request.questions[step].options.iter().position(|option| option == choice)
    }

    pub(super) fn current_preview_mut(&mut self) -> Option<&mut StepPreview> {
        self.previews[self.step].as_mut()
    }

    pub(super) fn show_note_of_choice(&mut self, step: usize, window: &mut Window, cx: &mut App) {
        let choice = self.chosen_index(step);
        let Some(preview) = &mut self.previews[step] else { return };
        let note = choice
            .and_then(|choice| self.answers[step].notes.get(&self.request.questions[step].options[choice]))
            .cloned()
            .unwrap_or_default();
        preview.is_note_open = !note.is_empty();
        preview.note.update(cx, |input, cx| input.set_value(note, window, cx));
    }

    pub(super) fn open_note(&mut self, window: &mut Window, cx: &mut Context<Dialogs>) {
        if let Some(preview) = self.current_preview_mut() {
            preview.is_note_open = true;
            preview.note.focus_handle(cx).focus(window, cx);
        }
    }

    pub(super) fn open_other_answer(&mut self, window: &mut Window, cx: &mut Context<Dialogs>) {
        cx.emit(QuestionPreview::Closed);
        self.answers[self.step].answer_freely();
        if let Some(focus) = self.controls[self.step].field.focus_handle(cx) {
            focus.focus(window, cx);
        }
    }

    pub(super) fn focus_neighbour(&mut self, is_forward: bool, window: &mut Window, cx: &mut Context<Dialogs>) {
        let options = &self.controls[self.step].options;
        let Some(focused) = options.iter().position(|focus| focus.is_focused(window)) else { return };
        let neighbour = if is_forward { focused + 1 } else { focused + options.len() - 1 } % options.len();
        if self.request.questions[self.step].multiple {
            options[neighbour].focus(window, cx);
        } else {
            self.select(neighbour, window, cx);
        }
    }

    pub(in super::super) fn advance(&mut self, window: &mut Window, cx: &mut Context<Dialogs>) -> bool {
        if !self.answered(self.step) {
            return false;
        }
        if self.step + 1 < self.answers.len() {
            self.go(self.step + 1, window, cx);
            return false;
        }
        match (0..self.answers.len()).find(|step| !self.answered(*step)) {
            Some(unanswered) => {
                self.go(unanswered, window, cx);
                false
            }
            None => true,
        }
    }
}
