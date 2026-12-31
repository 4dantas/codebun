use super::*;

impl BarsView {
    pub(super) fn goal_header(&self, open: bool, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let goal = &self.cards.goal;
        let active = goal["status"] == "active";
        let mut title =
            row().gap(px(8.)).px(px(8.)).min_h(theme.control.md).child(kit::icon("Target", theme.icon.sm, theme.accent)).child(
                div()
                    .id("goal-objective")
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .tooltip(tooltip(goal["evidence"].as_str().unwrap_or(text_of(&goal["objective"])).to_owned()))
                    .child(text_of(&goal["objective"]).to_owned()),
            );
        if !active {
            let status = match text_of(&goal["status"]) {
                "blocked" => Some(("goal.blocked", theme.error)),
                "paused" => Some(("goal.paused", theme.warning)),
                "complete" => Some(("goal.complete", theme.success)),
                _ => None,
            };
            if let Some((key, color)) = status {
                title = title.child(div().text_color(color).child(self.label(key)));
            }
        }
        if let Some(limits) = budget_label(goal) {
            title = title.child(div().id("goal-limits").flex().tooltip(tooltip(limits)).child(kit::icon(
                "Gauge",
                theme.icon.sm,
                theme.muted,
            )));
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
                .on_click(cx.listener(|this, _, _, cx| {
                    this.goal_panel.toggle_steps(&this.cards.goal);
                    cx.notify();
                })),
            );
        }
        self.goal_actions(title, cx)
    }

    pub(super) fn goal_progress(&self, mut title: Div, theme: &Theme) -> Div {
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
                    .rounded(theme.radius_pill)
                    .overflow_hidden()
                    .bg(theme.raised)
                    .child(div().h_full().w(relative(done as f32 / steps.len() as f32)).bg(bar_color)),
            );
            let count_hint =
                self.label("goal.stepsCount").replace("{done}", &done.to_string()).replace("{total}", &steps.len().to_string());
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
}
