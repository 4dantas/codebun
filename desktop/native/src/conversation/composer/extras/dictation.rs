use super::*;

impl Composer {
    pub(in crate::conversation::composer) fn shortcuts(recording: &Entity<Recording>, window: &mut Window, cx: &mut Context<Self>) -> [Subscription; 2] {
        let window_id = window.window_handle().window_id();
        let keys = cx.observe_keystrokes(move |this: &mut Self, event, window, cx| {
            let modifiers = event.keystroke.modifiers;
            if !(modifiers.control || modifiers.platform) || modifiers.shift || modifiers.alt || window.window_handle().window_id() != window_id {
                return;
            }
            if window.has_active_dialog(cx) || this.model.read(cx).store.ui.view != "agent" {
                return;
            }
            match event.keystroke.key.as_str() {
                "o" => this.start_mention(window, cx),
                "m" => this.dictate(window, cx),
                _ => {}
            }
        });
        let finish = cx.subscribe_in(recording, window, |this, _, _: &Finish, window, cx| this.dictate(window, cx));
        [keys, finish]
    }

    pub(in crate::conversation::composer) fn dictate(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let dictation_status = self.model.read(cx).store.snapshot.pointer("/voice/dictation").and_then(Value::as_str).map(str::to_owned);
        let (supported, installed) = self.view.voice;
        if !supported || self.view.calling || !self.view.connected {
            return;
        }
        match dictation_status.as_deref() {
            None if !installed => crate::conversation::agent::voice::open_setup(&self.model, window, cx),
            None => {
                self.extras.has_dictated_piece = false;
                self.input.update(cx, |input, cx| input.focus(window, cx));
                self.run("dictationStart", Value::Null, window, cx);
            }
            Some("recording") => {
                let answer = self.model.read(cx).call("dictationStop", Value::Null, cx);
                let origin = self.view.conversation.clone();
                cx.spawn_in(window, async move |this, cx| {
                    let answer = answer.await;
                    let _ = this.update_in(cx, |this, window, cx| match answer {
                        Ok(_) if this.view.conversation != origin => {}
                        Ok(Value::Null) => {}
                        Ok(heard) => {
                            let heard = heard.as_str().unwrap_or_default().trim().to_owned();
                            if !heard.is_empty() {
                                this.insert_at_caret(&heard, true, window, cx);
                            } else if !this.extras.has_dictated_piece {
                                let note = pick(
                                    &this.view.locale,
                                    "Nenhuma fala transcrita. Verifique o microfone e tente de novo.",
                                    "No speech transcribed. Check the microphone and try again.",
                                );
                                window.push_notification(Notification::info(note), cx);
                            }
                        }
                        Err(error) => crate::conversation::agent::toast(error, window, cx),
                    });
                })
                .detach();
            }
            _ => {}
        }
    }

    pub(in crate::conversation::composer) fn mic(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.view.locale.as_str();
        let (supported, _) = self.view.voice;
        let off = !supported || self.view.calling || !self.view.connected;
        let label = if !supported {
            pick(locale, "A voz local não tem versão para este sistema", "The local voice has no build for this system")
        } else if self.view.calling {
            pick(locale, "O microfone está na ligação", "The microphone is on the call")
        } else if self.view.dictation {
            pick(locale, "Finalizar gravação (Ctrl+M)", "Finish recording (Ctrl+M)")
        } else {
            pick(locale, "Ditar (Ctrl+M)", "Dictate (Ctrl+M)")
        };
        ghost_pill_button("composer-mic", theme.control.sm, theme)
            .rounded(theme.radius)
            .when(off, |this| this.opacity(0.5))
            .when(self.view.dictation, |this| this.text_color(theme.error))
            .child(icon("Mic", theme.icon.md))
            .tooltip(tip(label))
            .on_click(cx.listener(|this, _, window, cx| this.dictate(window, cx)))
    }
}
