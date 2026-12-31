use super::*;

impl BlockView {
    pub(super) fn step(&self, item: &TrailItem, props: &BlockProps, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let state = item.state;
        let duration = match &item.step {
            Some(step) => super::super::reply::measured_duration(step, state, props.locale),
            None => (state != ToolState::Running && item.seconds > 0).then(|| port::duration(item.seconds)),
        };
        let id = item.row.id;
        let (line, body, toggles) = match (&item.kind, &item.step) {
            (ItemKind::SubagentMessage, _) => {
                let line = self.render_subagent_step(&item.row, duration, ViewStyle { locale: props.locale, theme }, cx);
                let can_expand = item.step.is_none() && !item.row.text.trim().is_empty();
                (line, None, can_expand)
            }
            (ItemKind::Reasoning, _) | (_, None) => self.render_thought_step(item, duration, props.locale, theme),
            (ItemKind::Tool(_), Some(step)) => self.render_tool_step(item, step, duration, ViewStyle { locale: props.locale, theme }),
        };
        let mark = self.render_step_status(state, theme);
        let mark = crate::conversation::motion::reveal(div().child(mark), SharedString::from(format!("step-{id}-{state:?}")), cx);
        let open_now = body.is_some();
        let line = if toggles {
            let label = pick(props.locale, "Mostrar ou ocultar detalhes", "Show or hide details");
            kit::focusable_choice(line, label, open_now, theme).cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                this.steps_open.insert(id, !open_now);
                this.changed(cx);
            }))
        } else {
            line
        };
        div()
            .flex()
            .gap(px(6.))
            .child(div().w(theme.icon.sm).h(theme.control.xs).flex_shrink_0().flex().items_center().justify_center().child(mark))
            .child(div().flex_1().min_w_0().child(line).children(body))
    }

    pub(super) fn render_step_status(&self, state: ToolState, theme: &Theme) -> AnyElement {
        match state {
            ToolState::Running => spinner(self.spinner_step, theme.icon.xs, theme.accent).into_any_element(),
            ToolState::Done => kit::icon("Check", theme.icon.xs, theme.success).into_any_element(),
            ToolState::Failed => kit::icon("X", theme.icon.xs, theme.error).into_any_element(),
            ToolState::Cancelled => kit::icon("Minus", theme.icon.xs, theme.subtle).into_any_element(),
            ToolState::Stale => kit::icon("Dot", theme.icon.xs, theme.subtle).into_any_element(),
        }
    }

    pub(super) fn render_subagent_step(
        &self,
        row: &Message,
        duration: Option<String>,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &App,
    ) -> Stateful<Div> {
        let id = row.id;
        let name = port::sender_field(row, "name").or_else(|| port::sender_field(row, "id")).unwrap_or_default().to_owned();
        let preview = row.text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default().to_owned();
        step_line(id, theme)
            .child(avatar(&name, theme.icon.sm.into(), theme))
            .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).text_color(theme.fg).child(name))
            .when_some(port::sender_field(row, "model").map(str::to_owned), |this, model| {
                this.child(render_step_metadata(model, theme))
            })
            .when(!preview.is_empty(), |this| {
                this.child(div().flex_1().min_w_0().truncate().text_color(theme.muted).child(format!("· {preview}")))
            })
            .when_some(duration, |this, duration| this.child(render_step_metadata(duration, theme)))
            .when_some(self.delegate(row, cx), |this, task| {
                let model = self.model.clone();
                this.child(
                    kit::icon_button(
                        ("open-agent", id as u64),
                        "Network",
                        pick(locale, "Abrir o agente", "Open the agent"),
                        theme,
                    )
                    .on_click(move |_, _, cx| crate::shell::open_agent(&model, Some(task.clone()), cx)),
                )
            })
    }

    pub(super) fn render_thought_step(
        &self,
        item: &TrailItem,
        duration: Option<String>,
        locale: &str,
        theme: &Theme,
    ) -> (Stateful<Div>, Option<AnyElement>, bool) {
        let id = item.row.id;
        let state = item.state;
        let text = item.row.text.trim().to_owned();
        let running = state == ToolState::Running;
        let open = !text.is_empty() && self.steps_open.get(&id).copied().unwrap_or(false);
        let line = step_line(id, theme)
            .text_color(theme.muted)
            .child(if running {
                spinner(self.spinner_step, theme.icon.xs, theme.reasoning)
            } else {
                kit::icon("Brain", theme.icon.sm, theme.reasoning)
            })
            .child(div().font_weight(FontWeight::MEDIUM).truncate().child(if running {
                pick(locale, "Pensando…", "Thinking…")
            } else {
                pick(locale, "Pensou", "Thought")
            }))
            .when_some(duration, |this, duration| this.child(render_step_metadata(duration, theme)))
            .when(!text.is_empty(), |this| this.child(chevron(open, theme)));
        let can_expand = !text.is_empty();
        let body = open.then(|| reasoning_text(text, true, theme).into_any_element());
        (line, body, can_expand)
    }

    pub(super) fn render_tool_step(
        &self,
        item: &TrailItem,
        step: &blocks::ToolStep,
        duration: Option<String>,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
    ) -> (Stateful<Div>, Option<AnyElement>, bool) {
        let id = item.row.id;
        let state = item.state;
        let failed = state == ToolState::Failed;
        let detail = step.detail.clone().filter(|detail| !detail.is_empty());
        let open = detail.is_some() && self.steps_open.get(&id).copied().unwrap_or(failed || state == ToolState::Running);
        let line = step_line(id, theme)
            .w_full()
            .font_family(theme.mono.clone())
            .child(kit::icon(step_icon(step), theme.icon.sm, theme.subtle))
            .child(render_tool_step_label(step, state, locale, theme))
            .children(super::super::reply::tool_action(&self.model, &item.row, step, ViewStyle { locale, theme }))
            .when_some(duration, |this, duration| this.child(render_step_metadata(duration, theme)))
            .when(detail.is_some(), |this| this.child(chevron(open, theme)));
        let can_expand = detail.is_some();
        let output = detail.filter(|_| open).map(|detail| {
            div()
                .id(("output", id as u64))
                .mt(px(2.))
                .mb(px(4.))
                .ml(px(20.))
                .max_h(MAX_TOOL_OUTPUT_HEIGHT)
                .overflow_y_scroll()
                .rounded(theme.radius_md)
                .bg(theme.raised)
                .px(px(8.))
                .py(px(4.))
                .font_family(theme.mono.clone())
                .text_color(if failed { theme.error } else { theme.muted })
                .child(detail)
                .into_any_element()
        });
        (line, output, can_expand)
    }

    pub(super) fn reasoning(&self, items: &[TrailItem], props: &BlockProps, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let writing = props.writing;
        let seconds: u64 = items.iter().map(|item| item.seconds).sum();
        let text = items.iter().map(|item| item.row.text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n");
        let has_reasoning = !text.is_empty();
        let open = has_reasoning && self.open.unwrap_or_else(|| super::super::prefs::reasoning(cx));
        div()
            .child(
                div()
                    .id("reasoning")
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(8.))
                    .h(theme.control.xs)
                    .rounded(theme.radius_md)
                    .text_color(theme.muted)
                    .when(has_reasoning, |this| {
                        this.cursor_pointer().hover(|style| style.bg(theme.hover).text_color(theme.fg)).on_click(cx.listener(
                            move |this, _, _, cx| {
                                this.open = Some(!open);
                                this.changed(cx);
                            },
                        ))
                    })
                    .child(if writing {
                        spinner(self.spinner_step, theme.icon.xs, theme.reasoning)
                    } else {
                        kit::icon("Brain", theme.icon.sm, theme.reasoning)
                    })
                    .child(div().font_weight(FontWeight::MEDIUM).child(if writing {
                        pick(props.locale, "Pensando…", "Thinking…")
                    } else {
                        pick(props.locale, "Pensou", "Thought")
                    }))
                    .when(!writing && seconds > 0, |this| {
                        this.child(
                            div()
                                .font_family(theme.mono.clone())
                                .text_size(theme.text_xs.size)
                                .text_color(theme.subtle)
                                .child(port::duration(seconds)),
                        )
                    })
                    .when(has_reasoning, |this| this.child(chevron(open, theme))),
            )
            .when(open, |this| this.child(reasoning_text(text, false, theme)))
    }
}

pub(super) fn trail_speaker(rows: &[Arc<Message>], props: &BlockProps, theme: &Theme) -> Option<AnyElement> {
    props.head.then(|| {
        let host = rows.iter().find(|row| !port::is_subagent_to_principal(row));
        match host {
            Some(host) => speaker(host, props, theme),
            None => {
                let mut first = (*rows[0]).clone();
                first.sender = None;
                first.engine = props.engine.clone().or(first.engine);
                speaker(&first, props, theme)
            }
        }
    })
}

pub(super) fn render_live_trail_summary(items: &[TrailItem], locale: &str, theme: &Theme) -> Div {
    let live = blocks::live_item(items);
    let (name, color, label) = match live {
        None => ("Wrench", theme.subtle, pick(locale, "Aguardando resposta…", "Waiting for reply…").to_owned()),
        Some(TrailItem { step: Some(step), .. }) => (
            step_icon(step),
            theme.subtle,
            port::step_label(step, ToolState::Running, locale),
        ),
        Some(_) => ("Brain", theme.reasoning, pick(locale, "Pensando…", "Thinking…").to_owned()),
    };
    div()
        .flex()
        .flex_1()
        .min_w_0()
        .items_center()
        .gap(px(6.))
        .child(kit::icon(name, theme.icon.xs, color))
        .child(div().flex_1().min_w_0().truncate().child(label))
}

pub(super) fn render_finished_trail_summary(items: &[TrailItem], locale: &str, theme: &Theme) -> Div {
    let parts = blocks::trail_summary(items, locale);
    let failure = parts.iter().find(|part| part.failed).cloned();
    let mut line = div().flex().flex_1().min_w_0().items_center().gap(px(6.)).overflow_hidden();
    for (index, part) in parts.iter().filter(|part| !part.failed).enumerate() {
        let (name, color) = match part.kind {
            Some(ItemKind::SubagentMessage) => ("Bot", theme.subtle),
            Some(ItemKind::Tool(kind)) => (kind_icon(kind), theme.subtle),
            Some(ItemKind::Reasoning) | None => ("Brain", theme.reasoning),
        };
        if index > 0 {
            line = line.child(div().flex_shrink_0().text_color(theme.subtle).child("·"));
        }
        line = line.child(
            div()
                .id(("trail-summary", index))
                .flex()
                .flex_shrink_0()
                .items_center()
                .gap(px(4.))
                .aria_label(part.text.clone())
                .tooltip(crate::design::key_badge::plain_tooltip(part.text.clone()))
                .child(kit::icon(name, theme.icon.xs, color))
                .child(if parts.len() <= 2 { part.text.clone() } else { part.compact.clone() }),
        );
    }
    div().flex().flex_1().min_w_0().items_center().gap(px(6.)).child(line).when_some(failure, |this, failure| {
        this.child(
            div()
                .flex()
                .flex_shrink_0()
                .items_center()
                .gap(px(6.))
                .whitespace_nowrap()
                .text_color(theme.error)
                .child(div().text_color(theme.subtle).child("·"))
                .child(failure.text),
        )
    })
}

pub(super) fn step_line(id: i64, theme: &Theme) -> Stateful<Div> {
    div().id(("step", id as u64)).h(theme.control.xs).flex().items_center().gap(px(6.)).min_w_0()
}

pub(super) fn render_step_metadata(text: String, theme: &Theme) -> Div {
    div().flex_shrink_0().font_family(theme.mono.clone()).text_size(theme.text_xs.size).text_color(theme.subtle).child(text)
}

pub(super) fn render_tool_step_label(step: &blocks::ToolStep, state: ToolState, locale: &str, theme: &Theme) -> Div {
    let failed = state == ToolState::Failed;
    let label = port::step_label(step, state, locale);
    let target = step.target.as_deref().filter(|target| !target.is_empty() && label.ends_with(*target));
    let prefix = &label[..label.len() - target.map_or(0, str::len)];
    div()
        .flex()
        .min_w_0()
        .text_color(if state == ToolState::Running || failed { theme.fg } else { theme.muted })
        .map(|this| match target {
            Some(target) => {
                let (start, end) = port::split_middle(target);
                this.child(div().flex_shrink_0().whitespace_nowrap().child(prefix.to_owned()))
                    .child(div().min_w_0().truncate().child(start.to_owned()))
                    .child(div().flex_shrink_0().whitespace_nowrap().child(end.to_owned()))
            }
            None => this.child(div().truncate().child(label.clone())),
        })
}

pub(super) fn reasoning_text(text: String, compact: bool, theme: &Theme) -> Div {
    div()
        .mt(px(4.))
        .ml(px(if compact { 8. } else { 10. }))
        .border_l_1()
        .border_color(theme.reasoning.opacity(0.35))
        .pl(px(if compact { 10. } else { 12. }))
        .pt(px(2.))
        .pb(px(4.))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.muted)
        .child(text)
}

pub(super) fn has_live_output(item: &TrailItem) -> bool {
    item.state == ToolState::Running
        && item.step.as_ref().and_then(|step| step.detail.as_deref()).is_some_and(|text| !text.is_empty())
}
