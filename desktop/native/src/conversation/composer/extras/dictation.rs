use super::*;
use gpui_kit::base::A11yDisabledExt as _;

fn microphone_action(status: Option<&str>, locale: &str) -> (&'static str, bool) {
    match status {
        None => (pick(locale, "Ditar (Ctrl+M)", "Dictate (Ctrl+M)"), true),
        Some("recording") => (pick(locale, "Finalizar gravação (Ctrl+M)", "Finish recording (Ctrl+M)"), true),
        Some("starting") => (pick(locale, "Abrindo microfone…", "Opening microphone…"), false),
        Some(_) => (pick(locale, "Transcrevendo…", "Transcribing…"), false),
    }
}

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
        let (supported, can_dictate) = self.view.voice;
        if !(supported || can_dictate) || self.view.calling || !self.view.connected {
            return;
        }
        match self.view.dictation.as_deref() {
            None if !can_dictate => crate::conversation::agent::voice::open_setup(&self.model, window, cx),
            None => {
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
                            } else {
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

    pub(in crate::conversation::composer) fn mic(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let locale = self.view.locale.as_str();
        let (supported, can_dictate) = self.view.voice;
        let status = self.view.dictation.as_deref();
        let (label, can_activate) = if !(supported || can_dictate) {
            (pick(locale, "A voz local não tem versão para este sistema", "The local voice has no build for this system"), false)
        } else if self.view.calling {
            (pick(locale, "O microfone está na ligação", "The microphone is on the call"), false)
        } else {
            microphone_action(status, locale)
        };
        let enabled = can_activate && self.view.connected;
        ghost_pill_button("composer-mic", theme.control.sm, theme)
            .rounded(theme.radius)
            .role(Role::Button)
            .aria_label(label)
            .when(!enabled, |button| button.opacity(0.5))
            .when(status == Some("recording"), |button| button.text_color(theme.error))
            .child(icon("Mic", theme.icon.md))
            .tooltip(tip(label))
            .when(enabled, |button| {
                focus_toolbar_button(button, theme, theme.raised)
                    .on_click(cx.listener(|this, _, window, cx| this.dictate(window, cx)))
            })
            .a11y_disabled(!enabled)
    }
}

#[cfg(test)]
mod tests {
    use super::microphone_action;

    #[test]
    fn only_idle_and_recording_offer_microphone_actions() {
        assert_eq!(microphone_action(None, "pt"), ("Ditar (Ctrl+M)", true));
        assert_eq!(microphone_action(Some("recording"), "pt"), ("Finalizar gravação (Ctrl+M)", true));
        assert_eq!(microphone_action(Some("starting"), "pt"), ("Abrindo microfone…", false));
        assert_eq!(microphone_action(Some("transcribing"), "pt"), ("Transcrevendo…", false));
    }
}
