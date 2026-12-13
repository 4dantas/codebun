use gpui_kit::*;
use crate::design::kit;
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;
use serde_json::Value;
use serde_json::json;
use super::widgets::row;
use super::widgets::footer;
use super::widgets::card;
use super::widgets::chevron;
use super::widgets::button_icon;
use super::items_of;
use super::text_of;
use super::BarsView;
use gpui_kit::prelude::FluentBuilder as _;

impl BarsView {
    pub(super) fn goal(&self, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let goal = &self.cards.goal;
        let complete = goal["status"] == "complete";
        let open = !self.folded.contains("goal");
        let mut card_view = card(&theme).child(self.goal_header(open, cx));
        for step in items_of(&goal["steps"]).iter().filter(|_| open) {
            card_view = self.goal_step(card_view, step, cx);
        }
        if complete || goal["status"] == "blocked" {
            card_view = card_view.child(
                footer()
                    .px(px(8.))
                    .pb(px(8.))
                    .child(div().flex_1().min_w_0().truncate().child(text_of(&goal["evidence"]).to_owned()))
                    .child(
                        self.command_button("goal.toAuto", "goalAction", json!({"action":"remove"}), false, cx)
                            .icon(button_icon("Undo2", &theme)),
                    )
                    .child(
                        self.command_button("goal.new", "goalAction", json!({"action":"new"}), true, cx)
                            .icon(button_icon("Plus", &theme)),
                    ),
            );
        }
        card_view
    }

    fn goal_header(&self, open: bool, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let goal = &self.cards.goal;
        let active = goal["status"] == "active";
        let mut title = row()
            .gap(px(8.))
            .px(px(8.))
            .min_h(theme.control.md)
            .child(kit::icon("Target", theme.icon.sm, theme.accent))
            .child(
                div()
                    .id("goal-objective")
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .tooltip(tooltip(goal["evidence"].as_str().unwrap_or(text_of(&goal["objective"])).to_owned()))
                    .child(text_of(&goal["objective"]).to_owned()),
            );
        if !active {
            let (key, color) = match text_of(&goal["status"]) {
                "blocked" => ("goal.blocked", theme.error),
                "paused" => ("goal.paused", theme.warning),
                _ => ("goal.complete", theme.success),
            };
            title = title.child(div().text_color(color).child(self.label(key)));
        }
        title = self.goal_progress(title, &theme);
        if !items_of(&goal["steps"]).is_empty() {
            title = title.child(
                kit::icon_button(
                    "goal-fold",
                    if open { "ChevronUp" } else { "ChevronDown" },
                    self.label(if open { "goal.collapse" } else { "goal.expand" }),
                    &theme,
                )
                    .on_click(cx.listener(|this, _, _, cx| this.toggle("goal", cx))),
            );
        }
        self.goal_actions(title, cx)
    }

    fn goal_progress(&self, mut title: Div, theme: &Theme) -> Div {
        let goal = &self.cards.goal;
        let steps = items_of(&goal["steps"]);
        let done = steps.iter().filter(|step| step["status"] == "done").count();
        let (count, count_hint) = if steps.is_empty() {
            let turns = goal["turns"].as_u64().unwrap_or(0);
            let count_hint =
                self.label(if turns == 1 { "goal.turn" } else { "goal.turns" }).replace("{count}", &turns.to_string());
            title = title.child(kit::icon("RefreshCw", theme.icon.xs, theme.subtle));
            (turns.to_string(), count_hint)
        } else {
            let bar_color = if goal["status"] == "complete" { theme.success } else { theme.accent };
            title = title.child(
                div()
                    .w(px(64.))
                    .h(px(6.))
                    .rounded_full()
                    .overflow_hidden()
                    .bg(theme.raised)
                    .child(div().h_full().w(relative(done as f32 / steps.len() as f32)).bg(bar_color)),
            );
            let count_hint = self
                .label("goal.stepsCount")
                .replace("{done}", &done.to_string())
                .replace("{total}", &steps.len().to_string());
            (format!("{done}/{}", steps.len()), count_hint)
        };
        title.child(
            div()
                .id("goal-count")
                .font_family(theme.mono.clone())
                .text_color(theme.subtle)
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .tooltip(tooltip(count_hint))
                .child(count),
        )
    }

    fn goal_actions(&self, mut title: Div, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let active = self.cards.goal["status"] == "active";
        let complete = self.cards.goal["status"] == "complete";
        for (action, key, mark) in [
            (
                if active { "pause" } else { "resume" },
                if active { "goal.pause" } else { "goal.resume" },
                if active { "Pause" } else { "Play" },
            ),
            ("remove", "goal.remove", "Trash2"),
        ] {
            if complete && action == "resume" {
                continue;
            }
            title = title.child(
                kit::icon_button(action, mark, self.label(key), theme)
                    .on_click(
                        cx.listener(move |this, _, window, cx| this.run_command("goalAction", json!({"action":action}), window, cx)),
                    ),
            );
        }
        title
    }

    fn goal_step(&self, card_view: Div, step: &Value, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx);
        let (mark, color) = match text_of(&step["status"]) {
            "done" => ("CheckCircle2", theme.success),
            "in_progress" => ("CircleDashed", theme.accent),
            "blocked" => ("TriangleAlert", theme.error),
            _ => ("Circle", theme.subtle),
        };
        let note = text_of(&step["note"]);
        let key = format!("step-{}", text_of(&step["id"]));
        let expanded = (step["status"] == "in_progress") ^ self.folded.contains(&key);
        let subtle = theme.subtle;
        let card_view = card_view.child(
            row()
                .id(SharedString::from(key.clone()))
                .min_h(theme.control.xs)
                .px(px(8.))
                .gap(px(8.))
                .child(kit::icon(mark, theme.icon.sm, color))
                .child(
                    div()
                        .truncate()
                        .when(step["status"] == "done", |title| title.text_color(subtle))
                        .child(text_of(&step["title"]).to_owned()),
                )
                .when(!note.is_empty(), |line| {
                    line.child(chevron(expanded, theme)).on_click(cx.listener(move |this, _, _, cx| this.toggle(&key, cx)))
                }),
        );
        if expanded && !note.is_empty() {
            return card_view.child(div().px(theme.icon.sm + px(16.)).text_color(subtle).child(note.to_owned()));
        }
        card_view
    }
}
