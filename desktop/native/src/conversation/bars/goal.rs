mod progress;

use crate::conversation::bars::PromptCommand;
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

#[derive(Default)]
pub(super) struct GoalPanel {
    expanded_goal: Option<String>,
}

fn goal_key(goal: &Value) -> &str {
    goal["startedAt"].as_str().unwrap_or_else(|| text_of(&goal["objective"]))
}

impl GoalPanel {
    fn is_expanded(&self, goal: &Value) -> bool {
        self.expanded_goal.as_deref() == Some(goal_key(goal))
    }

    fn toggle_steps(&mut self, goal: &Value) {
        self.expanded_goal = (!self.is_expanded(goal)).then(|| goal_key(goal).to_owned());
    }
}

fn current_step(goal: &Value) -> Option<&Value> {
    let status = match text_of(&goal["status"]) {
        "active" => "in_progress",
        "blocked" => "blocked",
        _ => return None,
    };
    items_of(&goal["steps"]).iter().find(|step| step["status"] == status)
}

fn compact_step(step: &Value, theme: &Theme, cx: &App) -> AnyElement {
    let (icon, color) = if step["status"] == "blocked" {
        ("TriangleAlert", theme.error)
    } else {
        ("CircleDashed", theme.accent)
    };
    let title = text_of(&step["title"]);
    let line = row().gap(px(8.)).px(px(8.)).pb(px(6.)).text_color(theme.muted)
        .child(kit::icon(icon, theme.icon.sm, color))
        .child(div().min_w_0().truncate().child(title.to_owned()));
    let key = SharedString::from(format!("goal-current-{}", text_of(&step["id"])));
    crate::conversation::motion::reveal(line, key, cx)
}

fn budget_label(goal: &Value) -> Option<String> {
    let budget = goal["budget"].as_object()?;
    let fields = [
        ("maxTurns", "turns", "↻"), ("maxAttempts", "attempts", "✓"),
        ("maxTokens", "tokens", "tok"), ("maxCostUsd", "costUsd", "USD"),
    ];
    let mut lines: Vec<String> = fields.iter().filter_map(|(limit, used, label)| {
        let maximum = budget.get(*limit)?;
        let current = goal.get(*used).cloned().unwrap_or(json!(0));
        Some(format!("{current} / {maximum} {label}"))
    }).collect();
    if let Some(minutes) = budget.get("maxMinutes") { lines.push(format!("≤ {minutes} min")); }
    for check in items_of(&goal["checks"]) {
        let mark = if check["passed"] == true { "✓" } else { "×" };
        lines.push(format!("{mark} {}", text_of(&check["command"])));
    }
    (!lines.is_empty()).then(|| lines.join("\n"))
}

impl BarsView {
    pub(super) fn goal(&self, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let goal = &self.cards.goal;
        let complete = goal["status"] == "complete";
        let open = self.goal_panel.is_expanded(goal);
        let mut card_view = card(&theme).child(self.goal_header(open, cx));
        if !open && let Some(step) = current_step(goal) {
            card_view = card_view.child(compact_step(step, &theme, cx));
        }
        for step in items_of(&goal["steps"]).iter().filter(|_| open) {
            card_view = self.goal_step(card_view, step, cx);
        }
        if let Some(reason) = goal["pauseReason"].as_str().filter(|_| goal["status"] == "paused") {
            card_view = card_view.child(footer().px(px(8.)).pb(px(8.)).child(
                div().flex_1().min_w_0().text_color(theme.muted).child(reason.to_owned()),
            ));
        }
        if complete || goal["status"] == "blocked" {
            card_view = card_view.child(
                footer()
                    .px(px(8.))
                    .pb(px(8.))
                    .child(div().flex_1().min_w_0().truncate().child(text_of(&goal["evidence"]).to_owned()))
                    .child(
                        self.command_button(
                            PromptCommand {
                                key: "goal.toAuto",
                                name: "goalAction",
                                input: json!({"action":"remove"}),
                                primary: false,
                            },
                            cx,
                        )
                        .icon(button_icon("Undo2", &theme)),
                    )
                    .child(
                        self.command_button(
                            PromptCommand { key: "goal.new", name: "goalAction", input: json!({"action":"new"}), primary: true },
                            cx,
                        )
                        .icon(button_icon("Plus", &theme)),
                    ),
            );
        }
        card_view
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
                .child(crate::conversation::motion::reveal(
                    div().child(kit::icon(mark, theme.icon.sm, color)),
                    SharedString::from(format!("goal-mark-{mark}")), cx,
                ))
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

#[cfg(test)]
mod tests {
    use super::{GoalPanel, current_step, json};

    #[test]
    fn each_goal_starts_folded_and_keeps_manual_expansion_during_progress() {
        let mut panel = GoalPanel::default();
        let mut goal = json!({"objective":"Release","startedAt":"first"});
        assert!(!panel.is_expanded(&goal));
        goal["steps"] = json!([{"title":"Check","status":"in_progress"}]);
        assert!(!panel.is_expanded(&goal));
        panel.toggle_steps(&goal);
        goal["steps"][0]["status"] = json!("done");
        assert!(panel.is_expanded(&goal));
        goal["startedAt"] = json!("second");
        assert!(!panel.is_expanded(&goal));
        panel.toggle_steps(&goal);
        assert!(panel.is_expanded(&goal));
        panel.toggle_steps(&goal);
        assert!(!panel.is_expanded(&goal));
    }

    #[test]
    fn folded_goal_tracks_the_current_state_without_stale_work() {
        let mut goal = json!({"status":"active","steps":[
            {"title":"Read","status":"done"}, {"title":"Check","status":"in_progress"},
            {"title":"Release","status":"blocked"}
        ]});
        assert_eq!(current_step(&goal).unwrap()["title"], "Check");
        goal["status"] = json!("blocked");
        assert_eq!(current_step(&goal).unwrap()["title"], "Release");
        goal["status"] = json!("complete");
        assert_eq!(current_step(&goal), None);
    }
}
