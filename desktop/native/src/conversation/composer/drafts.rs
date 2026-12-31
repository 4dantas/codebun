use super::*;

pub(super) fn outgoing_command(view: &ComposerSnapshot, draft: &str, attachments: &[Value]) -> Option<(&'static str, Value)> {
    if view.dictation.is_some() || !view.connected {
        return None;
    }
    if let Some(question) = draft.strip_prefix("/btw")
        && (question.is_empty() || question.starts_with(char::is_whitespace))
    {
        return Some(("askSideConversation", json!({ "question": question.trim_start() })));
    }
    if view.switching || !view.is_principal_connected || (draft.trim().is_empty() && attachments.is_empty()) {
        return None;
    }
    Some(("submit", json!({ "text": draft, "attachments": attachments })))
}

pub(super) fn queues_draft(view: &ComposerSnapshot, draft: &str, attachments: &[Value]) -> bool {
    view.busy
        && (!draft.starts_with('/') || !attachments.is_empty())
        && outgoing_command(view, draft, attachments).is_some_and(|(command, _)| command == "submit")
}

pub(super) fn append_draft(text: &str, attachments: &mut Vec<Value>, incoming: &Value) -> String {
    for attachment in list(incoming, "/attachments") {
        if !attachments.iter().any(|held| is_same_attachment(held, attachment)) {
            attachments.push(attachment.clone());
        }
    }
    let returned_text = incoming.get("text").and_then(Value::as_str).unwrap_or_default();
    let returned_text = if returned_text == text { "" } else { returned_text };
    [text, returned_text].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n\n")
}

pub(super) fn rejected_draft(command: &str, input: &Value) -> Option<Value> {
    match command {
        "submit" | "steer" => Some(input.clone()),
        "askSideConversation" => Some(json!({"text": format!("/btw {}", text(input, "question")?)})),
        _ => None,
    }
}

impl Composer {
    pub(super) fn restore_session_draft(&mut self, conversation: &str, window: &mut Window, cx: &mut Context<Self>) {
        let snapshot = &self.model.read(cx).store.snapshot;
        let draft = &snapshot["draft"];
        self.host_draft = (text(draft, "text").unwrap_or_default(), list(draft, "/attachments").to_vec());
        let (written, attachments) = self.draft_writes.pending_draft(conversation).unwrap_or(&self.host_draft).clone();
        self.attachments = attachments;
        self.adopt_draft(conversation, &written);
        let end = written.len();
        self.fill(written, window, cx);
        self.input.update(cx, |input, cx| input.set_selected_range(end..end, cx));
    }

    pub(super) fn count_toolkit(&mut self, cx: &mut Context<Self>) {
        if self.view.conversation.is_empty() {
            return;
        }
        let key = self.view.toolkit.clone();
        let engine = key.split('\0').next().unwrap_or_default();
        let answer = self.model.read(cx).call("agentResources", json!({ "engine": engine }), cx);
        self.toolkit_read = Some(cx.spawn(async move |this, cx| {
            let Ok(resources @ Value::Object(_)) = answer.await else { return };
            let _ = this.update(cx, |this, cx| {
                this.resources.insert(key, resources);
                cx.notify();
            });
        }));
    }

    pub(super) fn fill(&mut self, value: String, window: &mut Window, cx: &mut Context<Self>) {
        self.prompt_dismissed = false;
        self.learned_prompts.clear_draft();
        self.input.update(cx, |input, cx| input.set_value(value, window, cx));
        self.highlight(cx);
        cx.notify();
    }

    pub(super) fn save_later(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.save = Some(cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(DRAFT_SAVE_DEBOUNCE).await;
            let _ = this.update_in(cx, |this, window, cx| this.save_now(window, cx));
        }));
    }

    pub(super) fn save_now(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.flush_prompt_learning(cx);
        if self.view.conversation.is_empty() || self.extras.deriving {
            return;
        }
        let conversation = self.view.conversation.clone();
        let draft = (self.input.read(cx).value().to_string(), self.attachments.clone());
        let Some(request_number) = self.draft_writes.start_write(&conversation, draft.clone(), &self.host_draft) else { return };
        let input = json!({ "conversationId": conversation, "text": draft.0, "attachments": draft.1 });
        let answer = self.model.read(cx).call("saveDraft", input, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                if !this.draft_writes.complete_write(&conversation, request_number, answer.is_ok()) {
                    return;
                }
                if let Err(error) = answer {
                    let message = pick(&this.view.locale, "Não foi possível salvar o rascunho", "Could not save the draft");
                    window.push_notification(Notification::error(format!("{message}. {error}")), cx);
                } else if this.view.conversation == conversation {
                    this.host_draft = draft;
                }
            });
        })
        .detach();
    }
}
