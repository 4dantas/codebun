use super::*;

impl CallPanel {
    pub(super) fn speaker(&self, is_attendant: bool, locale: &str, theme: &Theme) -> Div {
        let engine = field(&self.call["agent"], "engine");
        let (mark, name) = if is_attendant {
            (crate::design::art::engine_mark(engine, theme.icon.xs.into(), theme), theme.agents.label(engine))
        } else {
            (
                kit::icon("Mic", theme.icon.xs, theme.accent).into_any_element(),
                SharedString::new_static(pick(locale, "Você", "You")),
            )
        };
        div()
            .flex()
            .min_w_0()
            .items_center()
            .gap(px(6.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .font_weight(FontWeight::SEMIBOLD)
            .child(mark)
            .child(div().min_w_0().truncate().child(name))
    }

    pub(super) fn status_chip(&self, locale: &str, theme: &Theme) -> Div {
        let state = field(&self.call, "state");
        let muted = self.call["muted"] == true && state == "listening";
        let (title, _) = phase(state, muted, locale);
        let tint = if muted { theme.warning } else { theme.accent };
        div()
            .relative()
            .overflow_hidden()
            .flex_shrink_0()
            .flex()
            .items_center()
            .h(theme.control.xs)
            .px(px(8.))
            .rounded(theme.radius_pill)
            .bg(tint.opacity(0.14))
            .text_color(tint)
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .when(is_waiting(state), |chip| chip.child(shimmer(tint)))
            .child(div().relative().child(title))
    }

    pub(super) fn header(&self, is_attendant: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let answered = self.call["answeredAt"].as_i64();
        let timer = answered.map(|at| clock(((chrono::Utc::now().timestamp_millis() - at).max(0) / 1000) as u64));
        let status = div()
            .flex()
            .flex_wrap()
            .min_w_0()
            .items_center()
            .gap(px(6.))
            .child(self.speaker(is_attendant, locale, theme))
            .when_some(timer, |status, timer| {
                status.child(
                    div()
                        .whitespace_nowrap()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_xs.size)
                        .line_height(theme.text_xs.line)
                        .text_color(theme.subtle)
                        .child(timer),
                )
            })
            .child(self.status_chip(locale, theme));
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .gap(px(4.))
            .pl(px(16.))
            .pr(px(8.))
            .py(px(6.))
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .justify_between()
                    .items_center()
                    .gap(px(6.))
                    .child(status)
                    .child(self.actions(locale, theme, cx)),
            )
            .children(self.task_link(theme, cx))
    }

    pub(super) fn task_link(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let task = self.call["task"]["name"].as_str()?.to_owned();
        let task_id = field(&self.call["task"], "id").to_owned();
        Some(
            div()
                .id("call-task")
                .min_w_0()
                .truncate()
                .cursor_pointer()
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .text_color(theme.muted)
                .hover(|style| style.text_color(theme.fg))
                .tooltip(crate::design::key_badge::plain_tooltip(task.clone()))
                .child(task)
                .on_click(cx.listener(move |this, _, _, cx| crate::shell::open_agent(&this.model, Some(task_id.clone()), cx))),
        )
    }

    pub(super) fn actions(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let state = field(&self.call, "state");
        let muted = self.call["muted"] == true;
        let can_interrupt = can_interrupt(state);
        let round = |button: Stateful<Div>| button.size(theme.control.sm).rounded(theme.radius_pill).bg(theme.raised);
        let mute_label =
            if muted { pick(locale, "Abrir o microfone", "Unmute") } else { pick(locale, "Fechar o microfone", "Mute") };
        let mute = round(kit::icon_button("call-mute", if muted { "MicOff" } else { "Mic" }, mute_label, theme))
            .when(muted, |button| button.bg(theme.warning.opacity(0.18)))
            .when(state != "connecting", |button| {
                button.on_click(cx.listener(move |this, _, window, cx| {
                    super::super::run(&this.model, "callMute", json!({ "muted": !muted }), WindowScope { window, cx })
                }))
            });
        let interrupt = round(kit::icon_button("call-interrupt", "Square", pick(locale, "Interromper", "Interrupt"), theme))
            .when(!can_interrupt, |button| button.opacity(0.5).cursor_default())
            .when(can_interrupt, |button| {
                button.on_click(cx.listener(|this, _, window, cx| super::super::run(&this.model, "callInterrupt", Value::Null, WindowScope { window, cx })))
            })
            .a11y_disabled(!can_interrupt);
        let settings =
            round(kit::icon_button("call-settings", "Settings", pick(locale, "Voz e ligações", "Voice and calls"), theme))
                .on_click(cx.listener(|this, _, _, cx| {
                    this.model.update(cx, |model, cx| {
                        model.set_ui(cx, |ui| ui.settings_section = Some("voice".into()));
                        model.navigate("settings", cx);
                    })
                }));
        let (glyph, transcript_label) = if self.transcript {
            ("ChevronUp", pick(locale, "Ocultar transcrição", "Hide transcript"))
        } else {
            ("ChevronDown", pick(locale, "Mostrar transcrição", "Show transcript"))
        };
        let transcript = kit::icon_button("call-transcript", glyph, transcript_label, theme)
            .size(theme.control.sm)
            .rounded(theme.radius_pill)
            .on_click(cx.listener(|this, _, _, cx| {
                this.transcript = !this.transcript;
                cx.notify();
            }));
        div()
            .flex()
            .flex_wrap()
            .flex_shrink_0()
            .max_w_full()
            .justify_end()
            .items_center()
            .gap(px(6.))
            .child(mute)
            .child(interrupt)
            .child(settings)
            .child(transcript)
            .child(end_button(locale, theme).on_click(
                cx.listener(|this, _, window, cx| super::super::run(&this.model, "callEnd", Value::Null, WindowScope { window, cx })),
            ))
    }
}
