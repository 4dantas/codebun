use super::*;

impl Composer {
    pub(super) fn load_models(&mut self, cx: &mut Context<Self>) {
        let Some(scope) = models_scope(&self.view) else { return };
        if !self.view.models.is_empty() {
            self.model.read(cx).call("callModels", json!({ "engine": scope.1, "refresh": true }), cx).detach();
            return;
        }
        if self.models_read.as_ref().is_some_and(|(owner, _)| *owner == scope) {
            return;
        }
        self.models_error = None;
        let answer = self.model.read(cx).call("models", Value::Null, cx);
        let asked = scope.clone();
        let task = cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.models_read = None;
                if models_scope(&this.view).as_ref() == Some(&asked) {
                    match answer {
                        Ok(Value::Array(models)) => {
                            this.fetched = Some((asked.1, models));
                            this.view = read_snapshot(&this.model.read(cx).store, this.fetched.as_ref());
                        }
                        Ok(_) => {}
                        Err(error) => {
                            this.models_error = Some(error.trim().lines().next().unwrap_or_default().to_owned());
                        }
                    }
                }
                cx.notify();
            });
        });
        self.models_read = Some((scope, task));
        cx.notify();
    }

    pub(super) fn draft_actions(field: Div, cx: &mut Context<Self>) -> Div {
        field
            .capture_action(cx.listener(|this, _: &Paste, window, cx| this.paste_excerpt(window, cx)))
            .capture_action(cx.listener(|this, _: &Paste, window, cx| this.paste(window, cx)))
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| this.popup_move(-1, cx)))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| this.popup_move(1, cx)))
            .capture_action(cx.listener(|this, _: &IndentInline, window, cx| this.popup_choose(None, true, window, cx)))
            .capture_action(cx.listener(|this, enter: &Enter, window, cx| {
                if !enter.shift && !enter.secondary {
                    this.popup_choose(None, false, window, cx);
                }
            }))
            .capture_action(cx.listener(|this, _: &Escape, window, cx| this.popup_close(window, cx)))
            .capture_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                if newline(&event.keystroke) {
                    this.insert_at_caret("\n", false, window, cx);
                    cx.stop_propagation();
                }
            }))
    }
}
