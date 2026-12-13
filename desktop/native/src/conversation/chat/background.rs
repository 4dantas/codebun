use gpui_kit::*;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::host::delegation::{NativeAgent, Task as DelegateTask, is_active, read_snapshot_list};
use crate::design::theme::Theme;

const ACTIVITY_BADGE_TINT: f32 = 0.14;
const MAX_LISTED_TITLES: usize = 2;
const ACTION_TINT: f32 = 0.12;
const ACTION_HOVER_TINT: f32 = 0.2;
const ROW_GROUP: &str = "background-work";

pub struct BackgroundWork {
    model: Entity<Model>,
    titles: Vec<String>,
    _theme: Subscription,
    _changes: Subscription,
}

pub(crate) fn working_titles(snapshot: &serde_json::Value) -> Vec<String> {
    let tasks: Vec<DelegateTask> = read_snapshot_list(snapshot, "/tasks");
    let natives: Vec<NativeAgent> = read_snapshot_list(snapshot, "/nativeAgents");
    let task_titles = tasks
        .iter()
        .filter(|task| is_active(task))
        .map(|task| task.name.clone().unwrap_or_else(|| task.prompt.trim().lines().next().unwrap_or_default().to_owned()));
    let native_titles = natives.iter().filter(|agent| agent.state == "running").map(|agent| agent.title.clone());
    task_titles.chain(native_titles).collect()
}

impl BackgroundWork {
    pub fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let _theme = cx.observe_global::<Theme>(|_, cx| cx.notify());
        let titles = working_titles(&model.read(cx).store.snapshot);
        let _changes = cx.subscribe(&model, |this, model, event: &ModelEvent, cx| {
            if let ModelEvent::Changed(changed) = event
                && changed.snapshot
            {
                this.titles = working_titles(&model.read(cx).store.snapshot);
                cx.notify();
            }
        });
        Self { model, titles, _theme, _changes }
    }

    fn heading(&self, locale: &str) -> String {
        match (self.titles.len(), locale) {
            (1, "pt") => "1 agente trabalhando".to_owned(),
            (1, "es") => "1 agente trabajando".to_owned(),
            (1, "fr") => "1 agent actif".to_owned(),
            (count, "pt") => format!("{count} agentes trabalhando"),
            (count, "es") => format!("{count} agentes trabajando"),
            (count, "fr") => format!("{count} agents actifs"),
            (1, _) => "1 agent working".to_owned(),
            (count, _) => format!("{count} agents working"),
        }
    }

    fn listed_titles(&self) -> String {
        let shown: Vec<&str> = self.titles.iter().take(MAX_LISTED_TITLES).map(String::as_str).filter(|title| !title.is_empty()).collect();
        let hidden = self.titles.len().saturating_sub(MAX_LISTED_TITLES);
        let mut listed = shown.join(" · ");
        if hidden > 0 {
            listed += &format!(" · +{hidden}");
        }
        listed
    }
}

fn open_orchestrator(model: &Entity<Model>, cx: &mut App) {
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            ui.inspector = true;
            ui.view = "agent".into();
        })
    });
}

fn agent_badge(theme: &Theme) -> Div {
    div()
        .size(theme.control.xs)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .rounded(theme.radius_md)
        .bg(theme.info.opacity(ACTIVITY_BADGE_TINT))
        .child(kit::icon("Bot", theme.icon.md, theme.info))
}

fn orchestrator_action(label: &'static str, theme: &Theme) -> Div {
    let hover_tint = theme.accent.opacity(ACTION_HOVER_TINT);
    let minimum_action_width = theme.icon.sm + px(20.);
    div()
        .min_w(minimum_action_width)
        .flex()
        .items_center()
        .gap(px(4.))
        .h(theme.control.xs)
        .pl(px(10.))
        .pr(px(6.))
        .rounded(theme.radius_md)
        .bg(theme.accent.opacity(ACTION_TINT))
        .text_color(theme.accent)
        .font_weight(FontWeight::MEDIUM)
        .group_hover(ROW_GROUP, move |style| style.bg(hover_tint))
        .child(div().min_w_0().truncate().child(label))
        .child(kit::icon("ChevronRight", theme.icon.sm, theme.accent))
}

impl Render for BackgroundWork {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.titles.is_empty() {
            return div();
        }
        let theme = Theme::global(cx);
        let locale = self.model.read(cx).store.locale();
        let model = self.model.clone();
        let action = pick(locale, "Ver no Orquestrador", "Show in Orchestrator");
        let heading = self.heading(locale);
        let titles = self.listed_titles();
        div().w_full().px(px(24.)).pb(px(6.)).child(
            div()
                .id("background-work")
                .group(ROW_GROUP)
                .w_full()
                .flex()
                .items_center()
                .gap(px(8.))
                .h(theme.control.lg)
                .px(px(6.))
                .rounded(theme.radius_xl)
                .border_1()
                .border_color(theme.line)
                .bg(theme.surface)
                .text_size(theme.text_sm.size)
                .role(Role::Button)
                .aria_label(format!("{heading} {titles}. {action}"))
                .tab_index(0)
                .cursor_pointer()
                .focus_visible(|style| style.border_color(theme.accent))
                .hover(|style| style.bg(theme.hover).border_color(theme.line_strong))
                .active(|style| style.bg(theme.active))
                .child(agent_badge(theme))
                .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).text_color(theme.fg).child(heading))
                .child(div().flex_1().min_w_0().truncate().text_color(theme.muted).child(titles))
                .child(orchestrator_action(action, theme))
                .on_click(move |_, _, cx| open_orchestrator(&model, cx)),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::working_titles;
    use serde_json::json;

    #[test]
    fn counts_running_native_agents_and_active_delegates_only() {
        let snapshot = json!({
            "tasks": [
                {"id": "a", "state": "running", "prompt": "Remover venda\nresto"},
                {"id": "b", "state": "completed", "prompt": "feito"},
                {"id": "c", "state": "queued", "prompt": "na fila"}
            ],
            "nativeAgents": [
                {"id": "n1", "actorId": "main", "engine": "claude", "title": "QA telas", "state": "running", "startedAt": 0, "updatedAt": 0},
                {"id": "n2", "actorId": "main", "engine": "claude", "title": "Antigo", "state": "completed", "startedAt": 0, "updatedAt": 0}
            ]
        });
        assert_eq!(working_titles(&snapshot), ["Remover venda", "QA telas"]);
    }
}
