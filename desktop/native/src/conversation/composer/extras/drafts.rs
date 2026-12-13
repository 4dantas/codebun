use super::*;

impl Composer {
    pub(in crate::conversation::composer) fn prepare(&mut self, payload: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let locale: &'static str = crate::design::i18n::detect_locale(&self.view.locale);
        if field(payload, "conversationId") != self.view.conversation {
            let note = pick(locale, "Abra esta conversa para usar as ações da mensagem.", "Open this conversation to use message actions.");
            return crate::conversation::agent::toast(note, window, cx);
        }
        let draft = payload["draft"].clone();
        if field(payload, "kind") == "quote" {
            merge_attachments(&mut self.attachments, list(&draft, "/attachments").to_vec());
            self.changed_context(window, cx);
        } else if field(payload, "kind") == "append" {
            let request = field(&draft, "text");
            let end = self.input.read(cx).value().len();
            self.input.update(cx, |input, cx| input.set_selected_range(end..end, cx));
            let addition = if end == 0 { request.to_owned() } else { format!("\n\n{request}") };
            self.insert_at_caret(&addition, false, window, cx);
        } else if self.is_empty(cx) {
            self.take_draft(&draft, false, window, cx);
        } else {
            let composer = cx.entity().downgrade();
            let origin = self.view.conversation.clone();
            window.open_dialog(cx, move |dialog, _, cx| {
                let theme = Theme::global(cx);
                let button = |id: &'static str, label: &'static str, append: bool| {
                    let (composer, draft, origin) = (composer.clone(), draft.clone(), origin.clone());
                    Button::new(id).small().label(label).on_click(move |_, window, cx| {
                        window.close_dialog(cx);
                        let _ = composer.update(cx, |this, cx| {
                            if this.view.conversation == origin {
                                this.take_draft(&draft, append, window, cx);
                            }
                        });
                    })
                };
                dialog
                    .w(px(460.))
                    .title(pick(locale, "Já existe um rascunho", "You already have a draft"))
                    .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(pick(
                        locale,
                        "Você pode acrescentar a mensagem ao rascunho atual ou substituí-lo. Nada será enviado automaticamente.",
                        "You can append the message to your current draft or replace it. Nothing will be sent automatically.",
                    )))
                    .child(
                        div()
                            .id("conflict-text")
                            .mt(px(12.))
                            .max_h(px(192.))
                            .overflow_y_scroll()
                            .rounded(theme.radius)
                            .bg(theme.surface)
                            .p(px(12.))
                            .font_family(theme.mono.clone())
                            .text_size(theme.text_code.size)
                            .line_height(theme.text_code.line)
                            .child(field(&draft, "text").to_owned()),
                    )
                    .child(
                        div()
                            .mt(px(16.))
                            .flex()
                            .justify_end()
                            .gap(px(8.))
                            .child(
                                Button::new("conflict-cancel")
                                    .small()
                                    .ghost()
                                    .label(pick(locale, "Cancelar", "Cancel"))
                                    .on_click(|_, window, cx| window.close_dialog(cx)),
                            )
                            .child(button("conflict-append", pick(locale, "Acrescentar ao rascunho", "Append to draft"), true))
                            .child(button("conflict-replace", pick(locale, "Substituir rascunho", "Replace draft"), false)),
                    )
            });
        }
    }

    fn take_draft(&mut self, draft: &Value, append: bool, window: &mut Window, cx: &mut Context<Self>) {
        let text = if append {
            let typed = self.input.read(cx).value();
            append_draft(&typed, &mut self.attachments, draft)
        } else {
            self.attachments = list(draft, "/attachments").to_vec();
            field(draft, "text").to_owned()
        };
        self.reindex(&text);
        self.fill(text, window, cx);
        self.input.update(cx, |input, cx| input.focus(window, cx));
        self.changed_context(window, cx);
    }

    pub(in crate::conversation::composer) fn derive(&mut self, payload: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.view.locale.clone();
        if field(payload, "conversationId") != self.view.conversation || self.extras.deriving {
            return;
        }
        if !self.extras.pending.is_empty() {
            let note = pick(
                &locale,
                "Aguarde os anexos terminarem de carregar antes de criar a conversa.",
                "Wait for attachments to finish loading before creating the conversation.",
            );
            return crate::conversation::agent::toast(note, window, cx);
        }
        let mut input = payload.clone();
        input["draft"] = json!({ "text": self.input.read(cx).value().to_string(), "attachments": self.attachments });
        self.extras.deriving = true;
        self.save = None;
        let origin = self.view.conversation.clone();
        let answer = self.model.read(cx).call("sessionDerive", input, cx);
        cx.spawn_in(window, async move |this, cx| {
            if let Err(error) = answer.await {
                let _ = this.update_in(cx, |this, window, cx| {
                    if this.view.conversation == origin {
                        this.extras.deriving = false;
                        this.changed_context(window, cx);
                    }
                    crate::conversation::agent::toast(error, window, cx);
                });
            }
        })
        .detach();
    }
}
