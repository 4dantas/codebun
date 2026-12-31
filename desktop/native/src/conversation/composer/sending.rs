use super::*;

impl Composer {
    pub(super) fn run(&self, name: &'static str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        let sent = input.clone();
        let asked_in = self.view.conversation.clone();
        let answer = self.model.read(cx).call(name, input, cx);
        cx.spawn_in(window, async move |this, cx| {
            if let Err(error) = answer.await {
                let _ = this.update_in(cx, |this, window, cx| {
                    if let Some(draft) = rejected_draft(name, &sent) {
                        if this.view.conversation == asked_in {
                            this.restore_rejected_message(&draft, window, cx);
                        } else {
                            this.rejected_drafts.entry(asked_in).or_default().push(draft);
                        }
                    }
                    window.push_notification(Notification::error(error), cx);
                });
            }
        })
        .detach();
    }

    pub(super) fn restore_rejected_message(&mut self, draft: &Value, window: &mut Window, cx: &mut Context<Self>) {
        if self.priority_send.as_ref().is_some_and(|priority| priority.matches_draft(draft)) {
            self.clear_priority_send(cx);
        }
        let typed = self.input.read(cx).value();
        let next = append_draft(&typed, &mut self.attachments, draft);
        self.reindex(&next);
        self.fill(next, window, cx);
        self.save_later(window, cx);
    }

    pub(super) fn send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.view.dictation.is_some() {
            return self.dictate(window, cx);
        }
        if !self.extras.pending.is_empty() {
            return;
        }
        let draft = self.input.read(cx).value().to_string();
        let Some((name, input)) = outgoing_command(&self.view, &draft, &self.attachments) else {
            let view = &self.view;
            if view.connected && !view.is_principal_connected && view.dictation.is_none() && !draft.trim().is_empty() {
                let message = pick(
                    &view.locale,
                    "O agente está desconectado. Troque de agente ou reconecte.",
                    "The agent is disconnected. Switch agent or reconnect.",
                );
                window.push_notification(Notification::error(message), cx);
            }
            return;
        };
        if name == "submit" {
            self.learn_prompt(&draft, cx);
            self.attachments.clear();
            self.host_draft = Default::default();
            self.draft_writes.discard_pending(&self.view.conversation);
            self.save = None;
        }
        self.reindex("");
        self.extras.mention = None;
        self.fill(String::new(), window, cx);
        if name == "askSideConversation" {
            self.save_later(window, cx);
        }
        self.run(name, input, window, cx);
    }

    pub(super) fn send_now(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let draft = self.input.read(cx).value().to_string();
        let Some((name, input)) = steer::steer_command(&self.view, &draft, &self.attachments) else {
            return;
        };
        if !self.extras.pending.is_empty() {
            return;
        }
        if name == "queueSendNow" {
            return self.run(name, input, window, cx);
        }
        self.learn_prompt(&draft, cx);
        self.save_now(window, cx);
        self.host_draft = Default::default();
        self.draft_writes.discard_pending(&self.view.conversation);
        self.save = None;
        self.reindex("");
        self.extras.mention = None;
        self.fill(String::new(), window, cx);
        self.run(name, input, window, cx);
    }
}
