use super::*;
use gpui_kit::base::A11yDisabledExt as _;

#[derive(Default)]
pub(super) struct DictationPreview {
    field: Option<Entity<TextareaState>>,
    text: String,
    confirmed_bytes: usize,
}

impl DictationPreview {
    fn replace_pending(&mut self, transcript: &str, is_confirmed: bool) {
        self.text.truncate(self.confirmed_bytes);
        let transcript = transcript.trim();
        if !self.text.is_empty() && !transcript.is_empty() {
            self.text.push(' ');
        }
        self.text.push_str(transcript);
        if is_confirmed {
            self.confirmed_bytes = self.text.len();
        }
    }
}

fn microphone_action(status: Option<&str>, locale: &str) -> (&'static str, bool) {
    match status {
        None => (pick(locale, "Ditar (Ctrl+M)", "Dictate (Ctrl+M)"), true),
        Some("recording") => (pick(locale, "Finalizar gravação (Ctrl+M)", "Finish recording (Ctrl+M)"), true),
        Some("starting") => (pick(locale, "Abrindo microfone…", "Opening microphone…"), false),
        Some(_) => (pick(locale, "Transcrevendo…", "Transcribing…"), false),
    }
}

impl Composer {
    pub(in crate::conversation::composer) fn message_field(&self) -> &Entity<TextareaState> {
        self.extras.dictation.field.as_ref().unwrap_or(&self.input)
    }

    pub(in crate::conversation::composer) fn clear_dictation_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let preview = std::mem::take(&mut self.extras.dictation);
        if let Some(field) = preview.field {
            if field.focus_handle(cx).is_focused(window) {
                self.input.focus_handle(cx).focus(window, cx);
            }
            cx.notify();
        }
    }

    pub(in crate::conversation::composer) fn preview_dictation(&mut self, piece: &str, is_confirmed: bool, window: &mut Window, cx: &mut Context<Self>) {
        let preview = &mut self.extras.dictation;
        preview.replace_pending(piece, is_confirmed);
        if preview.text.is_empty() {
            self.clear_dictation_preview(window, cx);
            return;
        }
        let field = preview.field.get_or_insert_with(|| {
            cx.new(|cx| TextareaState::new(window, cx).auto_grow(2, self.max_rows).submit_on_enter(true))
        });
        let draft = self.input.read(cx);
        let selection = draft.selected_range();
        let insertion = insertion_text(draft, &preview.text, true);
        let content = draft.content();
        let has_focus = self.input.focus_handle(cx).is_focused(window);
        field.update(cx, |input, cx| {
            input.set_value(content, window, cx);
            input.set_selected_range(selection, cx);
            input.replace(insertion, window, cx);
            if has_focus {
                input.focus(window, cx);
            }
        });
        cx.notify();
    }

    pub(in crate::conversation::composer) fn shortcuts(recording: &Entity<Recording>, window: &mut Window, cx: &mut Context<Self>) -> [Subscription; 2] {
        let window_id = window.window_handle().window_id();
        let keys = cx.observe_keystrokes(move |this: &mut Self, event, window, cx| {
            let modifiers = event.keystroke.modifiers;
            let has_invalid_modifiers = !(modifiers.control || modifiers.platform) || modifiers.shift || modifiers.alt;
            if has_invalid_modifiers || window.window_handle().window_id() != window_id {
                return;
            }
            if window.has_active_dialog(cx) || this.model.read(cx).store.ui.view != "agent" {
                return;
            }
            match event.keystroke.key.as_str() {
                "o" if this.extras.dictation.field.is_none() => this.start_mention(window, cx),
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
                            this.finish_dictation(heard.as_str().unwrap_or_default(), window, cx);
                        }
                        Err(error) => crate::conversation::agent::toast(error, window, cx),
                    });
                })
                .detach();
            }
            _ => {}
        }
    }

    fn finish_dictation(&mut self, transcript: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.clear_dictation_preview(window, cx);
        let transcript = transcript.trim();
        if transcript.is_empty() {
            let note = pick(
                &self.view.locale,
                "Nenhuma fala transcrita. Verifique o microfone e tente de novo.",
                "No speech transcribed. Check the microphone and try again.",
            );
            window.push_notification(Notification::info(note), cx);
        } else {
            let transcript = self.correct_dictation(transcript, cx);
            self.insert_at_caret(&transcript, true, window, cx);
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
    use super::{Composer, DictationPreview, Model, ModelEvent, Theme, microphone_action};
    use crate::host::{bridge::Bridge, store::Changed};
    use gpui_kit::{AnyWindowHandle, App, AppContext as _, Entity, Keystroke, WindowOptions, platform};
    use serde_json::{Value, json};

    const DRAFT: &str = "Ação 😀 antiga!";

    fn selected_word() -> std::ops::Range<usize> {
        "Ação 😀 ".len()..DRAFT.len() - 1
    }

    fn open_recording(model: &Entity<Model>, cx: &mut App) -> (AnyWindowHandle, Entity<Composer>) {
        let (handle, composer) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            cx.new(|cx| Composer::new(model.clone(), window, cx))
        }).unwrap();
        model.update(cx, |model, cx| {
            let changes = model.store.ready(json!({"snapshot": {
                "conversation": {"id": "chat"},
                "plugins": [{"id": "local", "connected": true}],
                "voice": {"dictation": "recording", "canDictate": true},
                "draft": {"text": DRAFT}
            }})).unwrap();
            cx.emit(ModelEvent::Changed(changes));
        });
        handle.update(cx, |_, window, cx| {
            let input = composer.read(cx).input.clone();
            input.update(cx, |input, cx| {
                input.focus(window, cx);
                input.set_selected_range(selected_word(), cx);
            });
        }).unwrap();
        (handle, composer)
    }

    #[test]
    fn dictation_previews_at_the_selection_without_committing_until_finished() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, composer) = open_recording(&model, cx);
            model.update(cx, |_, cx| {
                cx.emit(ModelEvent::Other("dictationPreview".into(), json!("nova")));
                cx.emit(ModelEvent::Other("dictationTextChunk".into(), json!("revisada")));
                cx.emit(ModelEvent::Other("dictationPreview".into(), json!("hoje")));
            });
            handle.update(cx, |_, window, cx| {
                window.draw(cx).clear(cx);
                let composer = composer.read(cx);
                assert_eq!(composer.message_field().read(cx).value().as_ref(), "Ação 😀 revisada hoje!");
                assert_eq!(composer.input.read(cx).value().as_ref(), DRAFT);
                window.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
            }).unwrap();
            let commands: Vec<Value> = requests.try_iter().map(|line| serde_json::from_str(&line).unwrap()).collect();
            assert_eq!(commands.iter().filter(|request| request["command"] == "dictationStop").count(), 1);
            assert!(!commands.iter().any(|request| request["command"] == "saveDraft" || request["command"] == "submit"));
            model.update(cx, |model, cx| {
                model.store.snapshot["voice"]["dictation"] = Value::Null;
                cx.emit(ModelEvent::Changed(Changed { snapshot: true, ..Changed::default() }));
                cx.emit(ModelEvent::Other("dictationPreview".into(), json!("atrasada")));
            });
            handle.update(cx, |_, window, cx| composer.update(cx, |composer, cx| {
                assert_eq!(composer.message_field().read(cx).value().as_ref(), DRAFT);
                assert_eq!(composer.input.read(cx).selected_range(), selected_word());
                composer.preview_dictation("outra", false, window, cx);
                assert_eq!(composer.message_field().read(cx).value().as_ref(), "Ação 😀 outra!");
                composer.finish_dictation(" corrigida ", window, cx);
                assert_eq!(composer.message_field().read(cx).value().as_ref(), "Ação 😀 corrigida!");
                assert_eq!(composer.message_field(), &composer.input);
            })).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }

    #[test]
    fn dictation_revises_only_the_unconfirmed_words() {
        let mut preview = DictationPreview::default();
        preview.replace_pending("Faz", false);
        preview.replace_pending("Faça a revisão", false);
        assert_eq!(preview.text, "Faça a revisão");
        preview.replace_pending("Faça a revisão.", true);
        preview.replace_pending("Depois teste", false);
        preview.replace_pending("Depois teste a ligação", false);
        assert_eq!(preview.text, "Faça a revisão. Depois teste a ligação");
        preview.replace_pending("Depois teste a ligação.", true);
        assert_eq!(preview.text, "Faça a revisão. Depois teste a ligação.");
    }

    #[test]
    fn only_idle_and_recording_offer_microphone_actions() {
        assert_eq!(microphone_action(None, "pt"), ("Ditar (Ctrl+M)", true));
        assert_eq!(microphone_action(Some("recording"), "pt"), ("Finalizar gravação (Ctrl+M)", true));
        assert_eq!(microphone_action(Some("starting"), "pt"), ("Abrindo microfone…", false));
        assert_eq!(microphone_action(Some("transcribing"), "pt"), ("Transcrevendo…", false));
    }
}
