use crate::design::WindowScope;
use crate::screens::orchestrator::parts::{DisclosureLabel, TintedIcon};
use super::*;

impl TaskDetail {
    pub(super) fn header(&mut self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let task = self.task.clone();
        let actions = if self.target.is_native() {
            parts::badge(pick(locale, "nativo", "native"), model::Tone::Neutral, theme)
        } else {
            self.header_actions(&task, locale, theme, cx)
        };
        let top = row()
            .gap(px(4.))
            .child(
                kit::icon_button("task-back", "ArrowLeft", pick(locale, "Voltar", "Back"), theme)
                    .on_click(cx.listener(|this, _, _, cx| this.close(cx))),
            )
            .child(task_identity(&task, self.avatar, locale, theme))
            .child(actions);
        let prompt = self.prompt_box(&task, theme, cx);
        col()
            .flex_shrink_0()
            .gap(px(8.))
            .p(px(12.))
            .child(top)
            .when(!self.target.is_native(), |header| header.child(self.execution_label(locale, theme)))
            .child(prompt)
            .children(task.error.clone().map(|error| tinted_note(error, theme.error, theme)))
    }

    fn header_actions(&mut self, task: &Task, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let mut actions = row().gap(px(2.)).flex_shrink_0().child(self.details_popover(locale, theme, cx));
        if task.state == "unknown" && task.recovery_id.is_some() {
            let (model, id) = (self.model.clone(), task.id.clone());
            actions = actions.child(
                kit::icon_button("recover", "RefreshCw", pick(locale, "Recuperar resultado", "Recover result"), theme).on_click(
                    move |_, window, cx| parts::fire(&model, "taskRecover", json!({"id":id}), WindowScope { window, cx }),
                ),
            );
        }
        if model::is_active(task) {
            let (model, id) = (self.model.clone(), task.id.clone());
            actions = actions.child(
                parts::tinted_icon_button(
                    TintedIcon {
                        id: "task-stop",
                        glyph: "CircleStop",
                        label: pick(locale, "Interromper", "Stop"),
                        color: theme.error,
                    },
                    theme,
                )
                .on_click(move |_, window, cx| parts::fire(&model, "taskStop", json!({ "id": id }), WindowScope { window, cx })),
            );
        }
        let (host, prompt) = (self.model.clone(), review_prompt(&task.id, locale));
        actions = actions.child(
            kit::icon_button(
                "task-review",
                "ScanSearch",
                pick(locale, "Pedir revisão ao principal", "Ask the principal to review"),
                theme,
            )
            .on_click(move |_, window, cx| {
                parts::fire(&host, "submit", json!({ "text": prompt }), WindowScope { window, cx });
                host.update(cx, |model, cx| model.navigate("agent", cx));
            }),
        );
        actions
    }

    fn prompt_box(&self, task: &Task, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let open = self.is_prompt_open;
        col()
            .rounded(theme.radius_md)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.raised)
            .child(
                row()
                    .gap(px(6.))
                    .px(px(4.))
                    .min_w_0()
                    .child(parts::disclosure(
                        DisclosureLabel { id: "prompt", open, title: "Prompt" },
                        theme,
                        cx.listener(|this, _, _, cx| {
                            this.is_prompt_open = !this.is_prompt_open;
                            cx.notify();
                        }),
                    ))
                    .when(!open, |this| {
                        this.child(
                            text_sm(theme)
                                .flex_1()
                                .min_w_0()
                                .truncate()
                                .text_color(theme.muted)
                                .child(task.prompt.replace('\n', " ")),
                        )
                    }),
            )
            .when(open, |panel| panel.child(expanded_prompt(&task.prompt, theme)))
    }

    pub(super) fn details_popover(&self, locale: &str, theme: &Theme, cx: &App) -> Popover {
        let lines = self.detail_lines(locale, cx);
        let (subtle, id, copy) = (theme.subtle, self.task.id.clone(), pick(locale, "Copiar o id", "Copy the id"));
        Popover::new("task-details")
            .anchor(Anchor::TopRight)
            .trigger(Button::new("task-details-button").ghost().small().size(theme.control.xs).icon(size_glyph("Info", theme.icon.sm, theme.muted)).tooltip(pick(
                locale, "Detalhes", "Details",
            )))
            .content(move |_, _, cx| {
                let id = id.clone();
                col()
                    .gap(px(6.))
                    .max_w(px(320.))
                    .children(lines.iter().map(|(term, value)| {
                        row()
                            .items_start()
                            .gap(px(12.))
                            .child(div().w(px(80.)).flex_shrink_0().text_color(subtle).child(*term))
                            .child(div().min_w_0().child(value.clone()))
                    }))
                    .child(div().flex().child(kit::icon_button("copy-id", "Copy", copy, Theme::global(cx)).on_click(move |_, _, cx| {
                        cx.write_to_clipboard(ClipboardItem::new_string(id.clone()))
                    })))
            })
    }

    fn detail_lines(&self, locale: &str, cx: &App) -> Vec<(&'static str, String)> {
        let task = &self.task;
        let snapshot = &self.model.read(cx).store.snapshot;
        let folders = snapshot.pointer("/conversation/workspace/folders").and_then(Value::as_array);
        let folder = folders
            .filter(|folders| folders.len() > 1)
            .and_then(|folders| folders.iter().find(|folder| folder["id"] == task.root_id.as_str()))
            .and_then(|folder| folder["name"].as_str())
            .map(str::to_owned);
        let token_count = model::tokens(model::usage_of(snapshot, &task.id));
        let mut lines = vec![
            (pick(locale, "Agente", "Agent"), engine_summary(task, Theme::global(cx))),
            ("Id", task.id.clone()),
        ];
        lines.extend(folder.map(|folder| (pick(locale, "Pasta", "Folder"), folder)));
        lines.push((pick(locale, "Criada às", "Created at"), clock(&task.created_at, locale)));
        if task.state != "queued"
            && let Some(created) = model::millis(&task.created_at)
        {
            let end = match model::is_active(task) {
                true => chrono::Utc::now().timestamp_millis(),
                false => model::millis(&task.updated_at).unwrap_or(created),
            };
            lines.push((pick(locale, "Duração", "Duration"), model::duration(end - created)));
        }
        if token_count > 0 {
            lines.push(("Tokens", format!("{} tok", crate::design::format::compact_through_millions(token_count, locale))));
        }
        lines
    }
}

fn expanded_prompt(prompt: &str, theme: &Theme) -> Stateful<Div> {
    div()
        .id("prompt-text")
        .max_h(px(192.))
        .overflow_y_scroll()
        .border_t_1()
        .border_color(theme.line_subtle)
        .px(px(12.))
        .py(px(8.))
        .child(prompt.to_owned())
}

fn task_identity(task: &Task, avatar: Avatar, locale: &str, theme: &Theme) -> Div {
    let name = model::agent_name(&task.id, task.name.as_deref());
    let elapsed = model::millis(&task.created_at)
        .filter(|_| model::is_active(task) && task.state != "starting")
        .map(|created| model::duration(chrono::Utc::now().timestamp_millis() - created));
    row()
        .flex_1()
        .min_w_0()
        .gap(px(12.))
        .child(avatar_with_state_ring(task, avatar, theme))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .gap(px(2.))
                .child(
                    div()
                        .truncate()
                        .text_size(theme.text_md.size).line_height(theme.text_md.line)
                        .font_weight(FontWeight::MEDIUM)
                        .child(name),
                )
                .child(
                    row()
                        .gap(px(6.))
                        .min_w_0()
                        .text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                        .text_color(theme.muted)
                        .child(parts::state_icon("task-state", &task.state, locale, theme))
                        .children(elapsed.map(|time| mono_xs(theme).text_color(theme.subtle).child(time)))
                        .child(div().min_w_0().truncate().child(engine_summary(task, theme))),
                ),
        )
}

fn avatar_with_state_ring(task: &Task, avatar: Avatar, theme: &Theme) -> Div {
    let (color, pip) = match task.state.as_str() {
        "queued" | "waiting" => (theme.warning, None),
        "completed" => (theme.success, Some("Check")),
        "failed" | "unknown" => (theme.error, Some("X")),
        "cancelled" => (theme.line, None),
        _ => (theme.accent, None),
    };
    div()
        .relative()
        .flex_shrink_0()
        .rounded_full()
        .border_2()
        .border_color(color)
        .p(px(1.))
        .child(avatar.render(38., &task.engine, theme))
        .children(pip.map(|glyph| {
            div()
                .absolute()
                .top(px(-3.))
                .right(px(-3.))
                .size(theme.icon.sm)
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .border_1()
                .border_color(theme.line)
                .bg(theme.surface)
                .child(kit::icon(glyph, theme.icon.xs, color))
        }))
}

fn size_glyph(name: &str, size: Pixels, color: Hsla) -> Icon {
    Icon::default().path(kit::icon_path(name)).size(size).text_color(color)
}
