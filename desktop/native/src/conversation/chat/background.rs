use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::host::store::Store;
use crate::host::delegation::{NativeAgent, Task as DelegateTask, is_active, read_snapshot_list};
use crate::design::theme::Theme;

const ACTIVITY_BADGE_TINT: f32 = 0.14;
const MAX_LISTED_TITLES: usize = 2;
const ACTION_TINT: f32 = 0.12;
const ACTION_HOVER_TINT: f32 = 0.2;
const ROW_GROUP: &str = "background-work";

pub struct BackgroundWork {
    model: Entity<Model>,
    work: WorkSnapshot,
    expanded: bool,
    _theme: Subscription,
    _changes: Subscription,
}

#[derive(PartialEq)]
struct WorkSnapshot {
    conversation_id: Option<String>,
    rows: Vec<WorkRow>,
}

impl WorkSnapshot {
    fn from_store(store: &Store) -> Self {
        Self { conversation_id: store.conversation_id().map(str::to_owned), rows: work_rows(&store.snapshot, store.locale()) }
    }

    fn should_collapse(&self, previous: &Self) -> bool {
        self.rows.is_empty() || self.conversation_id != previous.conversation_id
    }
}

#[derive(PartialEq)]
struct WorkRow {
    task_id: Option<String>,
    name: String,
    activity: String,
}

fn task_name(task: &DelegateTask) -> String {
    task.name.clone().unwrap_or_else(|| task.prompt.trim().lines().next().unwrap_or_default().to_owned())
}

fn task_activity(task: &DelegateTask, activity: &serde_json::Value, locale: &str) -> String {
    match task.state.as_str() {
        "waiting" => pick(locale, "aguardando", "waiting"),
        "starting" => pick(locale, "iniciando", "starting"),
        "cancelling" => pick(locale, "interrompendo", "stopping"),
        _ => {
            if let Some(step) = super::blocks::read_step(activity) {
                return super::port::step_label(&step, super::blocks::step_status(&step.state), locale);
            }
            pick(locale, "em execução", "running")
        }
    }.to_owned()
}

fn work_rows(snapshot: &serde_json::Value, locale: &str) -> Vec<WorkRow> {
    let tasks: Vec<DelegateTask> = read_snapshot_list(snapshot, "/tasks");
    let natives: Vec<NativeAgent> = read_snapshot_list(snapshot, "/nativeAgents");
    let mut work = Vec::new();
    for task in tasks.iter().filter(|task| !task.discarded && is_active(task)) {
        work.push(WorkRow {
            task_id: Some(task.id.clone()),
            name: task_name(task),
            activity: task_activity(task, &snapshot["activity"][&task.id], locale),
        });
    }
    work.extend(natives.into_iter().filter(|agent| agent.state == "running").map(|agent| WorkRow {
        task_id: None,
        name: agent.name.unwrap_or(agent.title),
        activity: agent.detail.unwrap_or_default(),
    }));
    work
}

impl BackgroundWork {
    pub fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let _theme = cx.observe_global::<Theme>(|_, cx| cx.notify());
        let work = WorkSnapshot::from_store(&model.read(cx).store);
        let _changes = cx.subscribe(&model, |this, model, event: &ModelEvent, cx| {
            if let ModelEvent::Changed(changed) = event
                && changed.snapshot
            {
                let work = WorkSnapshot::from_store(&model.read(cx).store);
                if work == this.work {
                    return;
                }
                if work.should_collapse(&this.work) {
                    this.expanded = false;
                }
                this.work = work;
                cx.notify();
            }
        });
        Self { model, work, expanded: false, _theme, _changes }
    }
}

impl WorkSnapshot {
    fn heading(&self, locale: &str) -> String {
        match (self.rows.len(), locale) {
            (1, "pt") => "1 agente trabalhando".to_owned(),
            (1, "es") => "1 agente trabajando".to_owned(),
            (1, "fr") => "1 agent actif".to_owned(),
            (1, "de") => "1 Agent arbeitet".to_owned(),
            (count, "pt") => format!("{count} agentes trabalhando"),
            (count, "es") => format!("{count} agentes trabajando"),
            (count, "fr") => format!("{count} agents actifs"),
            (count, "de") => format!("{count} Agenten arbeiten"),
            (1, _) => "1 agent working".to_owned(),
            (count, _) => format!("{count} agents working"),
        }
    }

    fn listed_titles(&self) -> String {
        if let [entry] = self.rows.as_slice() && !entry.activity.is_empty() {
            return format!("{} · {}", entry.name, entry.activity);
        }
        let shown: Vec<&str> = self.rows.iter().take(MAX_LISTED_TITLES).map(|entry| entry.name.as_str()).filter(|title| !title.is_empty()).collect();
        let hidden = self.rows.len().saturating_sub(MAX_LISTED_TITLES);
        let mut listed = shown.join(" · ");
        if hidden > 0 {
            listed += &format!(" · +{hidden}");
        }
        listed
    }
}

fn work_badge(theme: &Theme) -> Div {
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

impl WorkRow {
    fn render(&self, model: &Entity<Model>, locale: &str, theme: &Theme) -> Div {
        let label = pick(locale, "Atividade", "Activity");
        let task = self.task_id.clone();
        let model = model.clone();
        let activity = div().id("inspect").role(Role::Button).tab_index(0).cursor_pointer()
            .aria_label(format!("{label} · {}", self.name))
            .rounded(theme.radius_md).px(px(6.)).py(px(3.))
            .text_color(theme.accent)
            .hover(|style| style.bg(theme.hover)).focus_visible(|style| style.shadow(kit::focus_ring(theme)))
            .child(label).on_click(move |_, _, cx| crate::shell::open_agent(&model, task.clone(), cx));
        div().flex().items_center().gap(px(8.)).px(px(8.)).min_h(theme.control.md)
            .child(div().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(self.name.clone()))
            .child(div().min_w_0().flex_1().truncate().text_color(theme.muted).child(self.activity.clone()))
            .child(activity)
    }
}

impl BackgroundWork {
    fn summary(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let model = self.model.clone();
        let action = pick(locale, "Ver no Orquestrador", "Show in Orchestrator");
        let heading = self.work.heading(locale);
        let titles = self.work.listed_titles();
        let toggle = kit::focusable_choice(div().id("toggle-work"), format!("{heading} · {titles}"), self.expanded, theme)
            .flex().flex_1().min_w_0().items_center().gap(px(8.)).h_full().rounded(theme.radius_md)
            .cursor_pointer().hover(|style| style.bg(theme.hover))
            .child(work_badge(theme))
            .child(div().min_w_0().truncate().font_weight(FontWeight::SEMIBOLD).child(heading))
            .child(div().flex_1().min_w_0().truncate().text_color(theme.muted).child(titles))
            .child(kit::icon(if self.expanded { "ChevronUp" } else { "ChevronDown" }, theme.icon.xs, theme.muted))
            .on_click(cx.listener(|this, _, _, cx| {
                this.expanded = !this.expanded;
                cx.notify();
            }));
        div().flex().items_center().gap(px(8.)).h(theme.control.lg).px(px(6.))
            .child(toggle)
            .child(div().id("orchestrator").group(ROW_GROUP).role(Role::Button).aria_label(action)
                .tab_index(0).cursor_pointer().rounded(theme.radius_md)
                .focus_visible(|style| style.shadow(kit::focus_ring(theme)))
                .child(orchestrator_action(action, theme))
                .on_click(move |_, _, cx| crate::shell::open_agent(&model, None, cx)))
    }
}

impl Render for BackgroundWork {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if self.work.rows.is_empty() {
            return div();
        }
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale();
        let summary = self.summary(locale, &theme, cx);
        let panel = div().w_full().rounded(theme.radius_xl).border_1().border_color(theme.line)
            .bg(theme.surface).text_color(theme.fg).text_size(theme.text_sm.size)
            .child(summary)
            .when(self.expanded, |panel| {
                let rows = div().id("agent-list").max_h(theme.control.md * 4.).overflow_y_scroll()
                    .border_t_1().border_color(theme.line_subtle)
                    .children(self.work.rows.iter().enumerate().map(|(index, entry)| {
                        div().id(("work", index)).child(entry.render(&self.model, locale, &theme))
                    }));
                panel.child(crate::conversation::motion::reveal(div().child(rows), "work-expanded", cx))
            });
        div().w_full().px(px(24.)).pb(px(6.)).child(panel)
    }
}

#[cfg(test)]
mod tests {
    use super::{BackgroundWork, Model, ModelEvent, work_rows};
    use crate::host::bridge::Bridge;
    use gpui_kit::{App, AppContext as _, platform};
    use serde_json::json;

    #[test]
    fn panel_folds_once_every_agent_stops_and_lists_no_delivery() {
        platform::headless().run(|cx| {
            let (bridge, _) = Bridge::record_requests();
            let (_, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let panel = cx.new(|cx| BackgroundWork::new(model.clone(), cx));
            let update = move |cx: &mut App, state: &str| {
                model.update(cx, |model, cx| {
                    let changes = model.store.event("snapshot", json!({"version":"1","conversation":{"id":"session"},"tasks":[
                        {"id":"edit","state":"completed","changeSet":{"status":"pending","filesChanged":2}},
                        {"id":"review","state":state,"review":{"reviewTarget":"edit","findings":[{"state":"open"}]}}
                    ]})).unwrap();
                    cx.emit(ModelEvent::Changed(changes));
                });
            };
            cx.spawn(async move |cx| {
                cx.update(|cx| update(cx, "running"));
                cx.update(|cx| panel.update(cx, |panel, _| panel.expanded = true));
                cx.update(|cx| assert_eq!(panel.read(cx).work.heading("pt"), "1 agente trabalhando"));
                cx.update(|cx| update(cx, "completed"));
                cx.update(|cx| {
                    assert!(panel.read(cx).work.rows.is_empty());
                    assert!(!panel.read(cx).expanded);
                    cx.quit();
                });
            }).detach();
        });
    }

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
        assert_eq!(work_rows(&snapshot, "pt").into_iter().map(|entry| entry.name).collect::<Vec<_>>(), ["Remover venda", "QA telas"]);
    }

    #[test]
    fn shows_localized_activity_and_does_not_report_waiting_as_running() {
        let snapshot = json!({
            "tasks":[{"id":"a","state":"running"},{"id":"b","state":"waiting"}],
            "activity":{"a":{"title":"read","target":"cart.ts","kind":"read","state":"running"}}
        });
        let rows = work_rows(&snapshot, "pt");
        assert_eq!(rows[0].activity, "Lendo cart.ts");
        assert_eq!(rows[1].activity, "aguardando");
    }
}
