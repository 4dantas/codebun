use super::*;

impl TaskDetail {
    pub(super) fn send_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let text = self.composer.read(cx).value().trim().to_owned();
        if text.is_empty() || self.is_sending || !self.can_message || !model::is_active(&self.task) {
            return;
        }
        self.is_sending = true;
        let (command, input) = self.target.message_request(&text);
        parts::run(HostRequest { model: &self.model, name: command, input }, window, cx, move |this, answer, window, cx| {
            this.is_sending = false;
            if answer.is_ok() {
                if this.composer.read(cx).value().trim() == text {
                    this.composer.update(cx, |composer, cx| composer.set_value("", window, cx));
                }
                if this.target.is_native() {
                    this.poll_task_details(cx);
                }
            }
            cx.notify();
        });
        cx.notify();
    }

    pub(in super::super) fn is_typing(&self, window: &Window, cx: &App) -> bool {
        self.composer.read(cx).focus_handle(cx).is_focused(window)
            || self.diff.as_ref().is_some_and(|(_, _, comments)| comments.read(cx).typing(window, cx))
    }

    pub(super) fn close(&self, cx: &mut App) {
        self.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.task_id = None));
    }

    pub(super) fn composer(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let active = model::is_active(&self.task);
        let name = model::agent_name(&self.task.id, self.task.name.as_deref());
        let boxed = col().rounded(theme.radius_xl).border_1().border_color(theme.line).bg(theme.surface);
        let body = if active && !self.can_message {
            let reason = if self.is_loaded {
                pick(locale, "Este subagente não está recebendo mensagens.", "This subagent is not accepting messages.")
            } else {
                "…"
            };
            boxed.p(px(12.)).text_color(theme.subtle).child(reason)
        } else if !active {
            let reason = match (self.task.state == "queued", locale) {
                (true, "es") => format!("{name} está en cola y recibirá mensajes cuando empiece"),
                (true, "fr") => format!("{name} est en attente et recevra les messages au démarrage"),
                (true, "de") => format!("{name} wartet noch und erhält Nachrichten nach dem Start"),
                (false, "es") => format!("La tarea de {name} terminó y ya no recibe mensajes"),
                (false, "fr") => format!("La tâche de {name} est terminée et ne reçoit plus de messages"),
                (false, "de") => format!("Die Aufgabe von {name} ist beendet. Nachrichten sind nicht mehr möglich."),
                (true, "pt") => format!("{name} ainda está na fila: recebe mensagens quando começar"),
                (true, _) => format!("{name} is still queued: it takes messages once it starts"),
                (false, "pt") => format!("A tarefa de {name} terminou: não recebe mais mensagens"),
                (false, _) => format!("{name}'s task ended: it takes no more messages"),
            };
            boxed.opacity(0.6).px(px(12.)).py(px(12.)).text_color(theme.subtle).child(reason)
        } else {
            let can = !self.composer.read(cx).value().trim().is_empty() && !self.is_sending;
            boxed.child(div().px(px(6.)).pt(px(4.)).child(Textarea::new(&self.composer).appearance(false))).child(
                row()
                    .justify_end()
                    .min_h(theme.control.lg)
                    .mx(px(8.))
                    .border_t_1()
                    .border_color(theme.line_subtle)
                    .when(self.is_sending && self.target.is_native(), |bar| {
                        bar.child(muted_text(pick(locale, "Enviando…", "Sending…"), theme))
                    })
                    .child(
                        parts::tinted_icon_button(
                            TintedIcon {
                                id: "task-send",
                                glyph: "ArrowUp",
                                label: pick(locale, "Enviar (Enter)", "Send (Enter)"),
                                color: if can { theme.accent } else { theme.disabled },
                            },
                            theme,
                        )
                        .on_click(cx.listener(|this, _, window, cx| this.send_message(window, cx))),
                    ),
            )
        };
        div().flex_shrink_0().px(px(12.)).pt(px(4.)).pb(px(12.)).child(body)
    }
}
