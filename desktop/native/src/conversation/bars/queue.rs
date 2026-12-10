use gpui_kit::*;
use crate::shell::ghost_button;
use crate::design::kit;
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;
use serde_json::Value;
use serde_json::json;
use super::widgets::status_mark;
use super::widgets::row;
use super::widgets::card;
use super::widgets::chevron;
use super::items_of;
use super::text_of;
use super::BarsView;
use gpui_kit::prelude::FluentBuilder as _;

impl BarsView {
    fn queue_toggle(&self, count: usize, open: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let queued = format!("{count} {}", self.label("queue.messages"));
        let mut title = row()
            .id("queue-toggle")
            .min_h(theme.control.sm)
            .px(px(6.))
            .gap(px(8.))
            .text_color(theme.muted)
            .child(kit::icon("ListEnd", theme.icon.sm, theme.subtle))
            .child(count.to_string())
            .aria_label(queued.clone())
            .tooltip(tooltip(queued));
        if self.cards.paused {
            title = title.child(status_mark("queue-paused", kit::icon("Pause", theme.icon.sm, theme.warning), self.label("queue.paused")));
        }
        title
            .child(div().flex_1())
            .child(chevron(open, theme))
            .on_click(cx.listener(|this, _, _, cx| this.toggle("queue", cx)))
    }

    fn queued_line(&self, position: usize, queued: &Value, cx: &mut Context<Self>) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let mut line = row()
            .id(SharedString::from(text_of(&queued["id"]).to_owned()))
            .px(px(6.))
            .py(px(2.))
            .gap(px(8.))
            .child(div().w(px(16.)).text_center().font_family(theme.mono.clone()).text_color(theme.subtle).child(position.to_string()))
            .child(div().flex_1().min_w_0().truncate().child(queued_draft(queued).to_owned()));
        let attachments = items_of(&queued["attachments"]).len();
        if attachments > 0 {
            line = line.child(row().child(kit::icon("Paperclip", theme.icon.xs, theme.muted)).child(attachments.to_string()));
        }
        let mut actions = row().gap(px(2.));
        for (id, key, mark) in [("edit", "queue.edit", "Pencil"), ("send", "queue.sendNow", "Send"), ("remove", "queue.remove", "Trash2")] {
            let queued = queued.clone();
            actions = actions.child(
                kit::icon_button(id, mark, self.label(key), theme)
                    .on_click(cx.listener(move |this, _, window, cx| match id {
                        "edit" => this.edit_queued(&queued, window, cx),
                        _ => this.run_command(
                            if id == "send" { "queueSendNow" } else { "queueRemove" },
                            json!({"id":queued["id"]}),
                            window,
                            cx,
                        ),
                    })),
            );
        }
        line.child(actions)
    }

    fn queued_list(&self, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut rows = div()
            .id("queued-items")
            .max_h(px(112.))
            .overflow_y_scroll()
            .mt(px(2.))
            .ml(px(10.))
            .border_l_1()
            .border_color(Theme::global(cx).line_subtle)
            .pl(px(10.))
            .py(px(2.));
        for (index, queued) in items_of(&self.cards.queue).iter().enumerate() {
            rows = rows.child(self.queued_line(index + 1, queued, cx));
        }
        rows
    }

    pub(super) fn queue(&self, cx: &mut Context<Self>) -> Div {
        let count = items_of(&self.cards.queue).len();
        let open = !self.folded.contains("queue");
        let mut group = div().min_w_0().flex_1().child(self.queue_toggle(count, open, cx));
        if open {
            group = group.child(self.queued_list(cx));
        }
        let theme = Theme::global(cx);
        card(theme).px(px(6.)).py(px(4.)).text_size(theme.text_xs.size).child(
            row().child(group).when(self.cards.paused, |el| {
                let label = self.label("queue.resume");
                el.child(
                    ghost_button("queue-resume", theme.control.xs, false, label, theme)
                        .aria_label(label)
                        .child(kit::icon("Play", theme.icon.sm, theme.accent))
                        .on_click(cx.listener(|this, _, window, cx| this.run_command("queueResume", Value::Null, window, cx))),
                )
            }),
        )
    }
}

pub(super) fn queued_draft(queued: &Value) -> &str {
    queued["draft"].as_str().unwrap_or(text_of(&queued["text"]))
}
