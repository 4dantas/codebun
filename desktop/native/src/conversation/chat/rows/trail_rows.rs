use super::*;

impl BlockView {
    pub(super) fn trail(
        &mut self,
        rows: &[Arc<Message>],
        props: &BlockProps,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let head = trail_speaker(rows, props, theme);
        let items = self.items.clone();
        if !items.is_empty() && items.iter().all(|item| item.kind == ItemKind::Reasoning) {
            return div().children(head).child(self.reasoning(&items, props, theme, cx)).into_any_element();
        }

        let is_open =
            self.open.unwrap_or_else(|| self.is_search_match || blocks::trail_open(&items, super::super::prefs::reasoning(cx)));
        let pinned: Vec<_> = items.iter().filter(|item| is_pinned(item)).cloned().collect();
        let summary = if props.writing && !is_open {
            Some(render_live_trail_summary(&items, props.locale, theme))
        } else if pinned.len() < items.len() || is_open {
            Some(render_finished_trail_summary(&items, props.locale, theme))
        } else {
            None
        };
        let has_summary = summary.is_some();
        let mut trail = div()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .children(summary.map(|summary| self.render_trail_toggle(summary, is_open, theme, cx)));
        if !has_summary || is_open {
            trail = trail.child(self.steps(StepGroup { items: &items, has_top_border: has_summary }, props, theme, cx));
        } else if !pinned.is_empty() && (!props.writing || pinned.iter().any(|item| item.state == ToolState::Failed)) {
            trail = trail.child(self.steps(StepGroup { items: &pinned, has_top_border: true }, props, theme, cx));
        } else if self.open.is_none() {
            let live: Vec<_> = pinned.into_iter().filter(has_live_output).collect();
            if !live.is_empty() {
                trail = trail.child(self.steps(StepGroup { items: &live, has_top_border: true }, props, theme, cx));
            }
        }
        div().children(head).child(trail).into_any_element()
    }

    pub(super) fn retry_group(&self, notices: &[Arc<Message>], theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let latest = notices.last().unwrap();
        let props = &self.props;
        let is_open = self.open.unwrap_or(self.is_search_match);
        let summary = blocks::retry_summary(latest, props.writing, props.locale);
        let toggle = kit::focusable_choice(div().id("retries"), summary.clone(), is_open, theme)
            .flex()
            .items_center()
            .gap(px(6.))
            .h(theme.control.xs)
            .text_size(theme.text_sm.size)
            .text_color(theme.subtle)
            .cursor_pointer()
            .hover(|style| style.text_color(theme.fg))
            .child(kit::icon("RefreshCw", theme.icon.xs, theme.subtle))
            .child(div().min_w_0().truncate().child(summary))
            .child(chevron(is_open, theme))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open = Some(!is_open);
                this.changed(cx);
            }));
        div()
            .child(toggle)
            .when(is_open, |group| group.children(notices.iter().map(|row| log_row(row, props, theme))))
            .into_any_element()
    }

    pub(super) fn render_trail_toggle(
        &self,
        summary: Div,
        is_open: bool,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let label = pick(self.props.locale, "Detalhes da atividade", "Activity details");
        kit::focusable_choice(div().id("summary"), label, is_open, theme)
            .h(theme.control.sm)
            .w_full()
            .px(px(8.))
            .rounded(theme.radius)
            .flex()
            .items_center()
            .gap(px(6.))
            .text_color(theme.muted)
            .cursor_pointer()
            .hover(|style| style.text_color(theme.fg))
            .child(summary)
            .child(chevron(is_open, theme))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open = Some(!is_open);
                this.changed(cx);
            }))
    }

    pub(super) fn steps(
        &self,
        StepGroup { items, has_top_border }: StepGroup<'_>,
        props: &BlockProps,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let count = items.len();
        div().px(px(8.)).py(px(2.)).when(has_top_border, |this| this.border_t_1().border_color(theme.line_subtle)).children(
            items.iter().enumerate().map(|(index, item)| {
                div()
                    .relative()
                    .when(index + 1 < count, |this| {
                        this.child(
                            div()
                                .absolute()
                                .left(theme.icon.sm / 2. - px(0.5))
                                .top(theme.control.xs - px(5.))
                                .bottom(px(-5.))
                                .w(px(1.))
                                .bg(theme.line),
                        )
                    })
                    .child(self.step(item, props, theme, cx))
            }),
        )
    }

    pub(super) fn delegate(&self, row: &Message, cx: &App) -> Option<String> {
        let sender = port::sender_field(row, "id")?;
        self.model.read(cx).store.snapshot["tasks"].as_array()?.iter().any(|task| task["id"] == sender).then(|| sender.to_owned())
    }
}
