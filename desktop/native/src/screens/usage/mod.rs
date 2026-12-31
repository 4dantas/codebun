pub mod format;

mod reports;

use crate::design::{ViewStyle, WindowScope};
use crate::design::art::EmptyState;
use crate::screens::extensions::ui::IconButtonLabel;
use crate::screens::usage::reports::EngineEntry;
use std::collections::HashMap;
use std::time::{Duration, Instant};

use gpui_kit::*;
use serde_json::{Value, json};

use self::format::{UsageRow, sum_usage};
use crate::design::format::{number, usd};
use super::settings::ui;
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

fn mark(id: impl Into<ElementId>, hint: impl Into<SharedString>, child: impl IntoElement) -> Stateful<Div> {
    div().id(id.into()).flex_shrink_0().tooltip(crate::design::key_badge::tooltip(hint.into())).child(child)
}

struct SessionUsageRow {
    id: String,
    detail: String,
    engine: Option<String>,
    label: String,
    is_delegated_task: bool,
    usage: Value,
}

fn rows(snapshot: &Value, locale: &str) -> Vec<SessionUsageRow> {
    let usage = &snapshot["usage"];
    let principal = &snapshot["principal"];
    let principal_id = principal["id"].as_str().unwrap_or_default();
    let text = |value: &Value, key: &str| value[key].as_str().map(str::to_owned);
    let tasks: Vec<&Value> = snapshot["tasks"].as_array().into_iter().flatten().collect();
    let row_for_actor = |id: String, engine: Option<String>, label: String, is_delegated_task: bool| {
        usage.get(&id).map(|usage_entry| SessionUsageRow {
            engine: engine.or_else(|| text(usage_entry, "engine")),
            usage: usage_entry.clone(),
            detail: String::new(),
            id,
            label,
            is_delegated_task,
        })
    };
    let describe_agent = |name: String, agent: &Value| {
        std::iter::once(name).chain(["model", "effort"].iter().filter_map(|key| text(agent, key))).filter(|text| !text.is_empty()).collect::<Vec<_>>().join(" · ")
    };
    let mut session_rows = Vec::new();
    session_rows.extend(row_for_actor(principal_id.to_owned(), text(principal, "engine"), describe_agent("Principal".to_owned(), principal), false));
    for id in usage.as_object().into_iter().flat_map(|map| map.keys()) {
        if id != principal_id && !tasks.iter().any(|task| task["id"].as_str() == Some(id)) {
            session_rows.extend(row_for_actor(id.clone(), None, pick(locale, "Principal anterior", "Previous principal").to_owned(), false));
        }
    }
    for task in tasks {
        let id = text(task, "id").unwrap_or_default();
        let label = describe_agent(text(task, "name").unwrap_or_else(|| id.clone()), task);
        let detail = text(task, "prompt").and_then(|prompt| prompt.lines().next().map(str::to_owned));
        session_rows.extend(row_for_actor(id, text(task, "engine"), label, true).map(|row| SessionUsageRow { detail: detail.unwrap_or_default(), ..row }));
    }
    session_rows
}

fn should_request_connected_engines(has_requested_this_visit: &mut bool, has_connected_engine: bool) -> bool {
    has_connected_engine && !std::mem::replace(has_requested_this_visit, has_connected_engine || *has_requested_this_visit)
}

const RESET_LABEL_UPDATE_INTERVAL: Duration = Duration::from_secs(60);
const MIN_AUTO_REFRESH_INTERVAL: Duration = Duration::from_secs(60);

pub struct UsageView {
    model: Entity<Model>,
    reports_by_engine: HashMap<String, Value>,
    last_refresh_time: Option<Instant>,
    has_requested_this_visit: bool,
    reset_clock_task: Option<Task<()>>,
    _changes: Subscription,
}

const USAGE_COLUMN_SHARES: [f32; 3] = [0.19, 0.19, 0.26];

fn numeric_column(index: usize) -> Div {
    div().w(relative(USAGE_COLUMN_SHARES[index])).flex_shrink_0().px(px(12.)).flex().justify_end()
}

fn usage_line(row_index: usize, first: AnyElement, values: [String; 3], theme: &Theme) -> Div {
    div().h(theme.control.lg).flex().items_center().text_size(theme.text_sm.size).line_height(theme.text_sm.line)
        .child(div().flex_1().min_w_0().px(px(12.)).flex().items_center().gap(px(8.)).child(first))
        .children(values.into_iter().enumerate().map(|(column, text)| {
            numeric_column(column).child(div().id(("usage-cell", row_index * USAGE_COLUMN_SHARES.len() + column))
                .min_w_0().truncate().font_family(theme.mono.clone())
                .tooltip(crate::design::key_badge::tooltip(text.clone()))
                .child(text))
        }))
}

fn token_count(value: f64, locale: &str) -> String {
    number(value, locale, 0, 3)
}

fn usage_head(locale: &str, theme: &Theme) -> Div {
        let column = |index, id: &'static str, name: &str, hint: &str| {
            numeric_column(index).child(mark(id, hint.to_owned(), kit::icon(name, theme.icon.sm, theme.subtle)))
        };
        div()
            .h(theme.control.sm)
            .flex()
            .items_center()
            .child(div().flex_1().px(px(12.)).child(
                div().flex().child(mark("col-agent", pick(locale, "Agente", "Agent"), kit::icon("Bot", theme.icon.sm, theme.subtle))),
            ))
            .child(column(0, "col-in", "ArrowUp", pick(locale, "Tokens de entrada", "Input tokens")))
            .child(column(1, "col-out", "ArrowDown", pick(locale, "Tokens de saída", "Output tokens")))
            .child(column(2, "col-cost", "CircleDollarSign", pick(locale, "Custo", "Cost")))
}

impl UsageView {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = cx.subscribe_in(&model, window, |this, _, event: &ModelEvent, window, cx| {
            if let ModelEvent::Changed(changed) = event
                && (changed.snapshot || changed.ui)
            {
                this.sync_snapshot(window, cx);
                cx.notify();
            }
        });
        let mut this = Self { model, reports_by_engine: HashMap::new(), last_refresh_time: None, has_requested_this_visit: false, reset_clock_task: None, _changes };
        this.sync_snapshot(window, cx);
        this
    }

    fn sync_snapshot(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        for report in store.snapshot["usageReports"].as_array().into_iter().flatten() {
            if let Some(engine) = report["engine"].as_str() {
                self.reports_by_engine.insert(engine.to_owned(), report.clone());
            }
        }
        if store.ui.view != "usage" {
            self.reset_clock_task = None;
            self.has_requested_this_visit = false;
            return;
        }
        let has_connected_engine = store.snapshot["plugins"].as_array().into_iter().flatten().any(|plugin| plugin["connected"] == true);
        let is_refreshing = store.snapshot["usageLoading"] == true;
        if self.reset_clock_task.is_none() {
            self.reset_clock_task = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(RESET_LABEL_UPDATE_INTERVAL).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        return;
                    }
                }
            }));
        }
        if should_request_connected_engines(&mut self.has_requested_this_visit, has_connected_engine) && !is_refreshing && self.last_refresh_time.is_none_or(|at| at.elapsed() >= MIN_AUTO_REFRESH_INTERVAL) {
            self.refresh(window, cx);
        }
    }

    fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.last_refresh_time = Some(Instant::now());
        ui::run(&self.model, "usageRefresh", Value::Null, WindowScope { window, cx });
    }

    fn usage_row(
        &self,
        index: usize,
        row: &SessionUsageRow,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let tokens = |value: f64| token_count(value, locale);
        let cost = |value: f64| usd(value, locale, 4);
        let usage_metric = |key: &str| row.usage[key].as_f64();
        let mut name = div().flex().items_center().gap(px(8.)).min_w_0().children(row.engine.as_deref().map(|engine| {
            mark(("engine", index), theme.agents.label(engine), ui::engine(engine, theme.icon.sm.into(), theme))
        }));
        name = if row.is_delegated_task {
            let id = row.id.clone();
            let fg = theme.fg;
            let hint = if row.detail.is_empty() { row.label.clone() } else { row.detail.clone() };
            name.child(div().id(("task", index)).truncate().text_color(theme.muted).hover(move |style| style.text_color(fg)).child(row.label.clone())
                .cursor_pointer()
                .tooltip(crate::design::key_badge::tooltip(hint))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let id = id.clone();
                    this.model.update(cx, |model, cx| model.set_ui(cx, |ui| {
                        ui.view = "orchestrator".into();
                        ui.task_id = Some(id);
                    }));
                })))
        } else {
            name.child(div().truncate().child(row.label.clone()))
        };
        if row.usage["estimated"] == true {
            let badge = ui::badge("~", theme.muted, theme);
            name = name.child(mark(("estimated", index), pick(locale, "Estimado", "Estimated"), badge));
        }
        if row.usage["cumulative"] == true {
            let badge = ui::badge("Σ", theme.muted, theme);
            name = name.child(mark(("cumulative", index), pick(locale, "Acumulado", "Cumulative"), badge));
        }
        let dash = || "–".to_owned();
        usage_line(index, name.into_any_element(), [
            usage_metric("inputTokens").map(tokens).unwrap_or_else(dash),
            usage_metric("outputTokens").map(tokens).unwrap_or_else(dash),
            usage_metric("costUsd").map(cost).unwrap_or_else(dash),
        ], theme).border_t_1().border_color(theme.line_subtle)
    }

    fn session(&self, rows: &[SessionUsageRow], locale: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let panel = ui::panel(&theme);
        if rows.is_empty() {
            return panel.child(div().p(px(12.)).text_color(theme.subtle).child(pick(locale, "Consumo não informado.", "Usage not reported.")));
        }
        let tokens = |value: f64| token_count(value, locale);
        let cost = |value: f64| usd(value, locale, 4);
        let mut table = panel.child(usage_head(locale, &theme));
        for (index, row) in rows.iter().enumerate() {
            table = table.child(self.usage_row(index, row, ViewStyle { locale, theme: &theme }, cx));
        }
        if rows.len() > 1 {
            let usage_rows: Vec<UsageRow> = rows.iter().map(|row| UsageRow { id: &row.id, engine: row.engine.as_deref(), usage: &row.usage }).collect();
            let total = |key: &str, format: &dyn Fn(f64) -> String| match sum_usage(&usage_rows, key) {
                (None, _) => "–".to_owned(),
                (Some(value), is_partial) => format!("{}{}", if is_partial { "≥ " } else { "" }, format(value)),
            };
            table = table.child(usage_line(rows.len(), div().font_weight(FontWeight::MEDIUM).child(pick(locale, "Total", "Total")).into_any_element(), [
                total("inputTokens", &tokens),
                total("outputTokens", &tokens),
                total("costUsd", &cost),
            ], &theme).border_t_1().border_color(theme.line_subtle));
        }
        table
    }
}

impl Render for UsageView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let locale = locale.as_str();
        let mut snapshot = json!({});
        for key in ["plugins", "usageReports", "usageLoading", "usage", "principal", "tasks"] {
            snapshot[key] = store.snapshot[key].clone();
        }
        let plugins = snapshot["plugins"].as_array().cloned().unwrap_or_default();
        let is_refreshing = snapshot["usageLoading"] == true;
        let has_connected_engine = plugins.iter().any(|plugin| plugin["connected"] == true);
        let rows = rows(&snapshot, locale);
        let empty = |cx: &mut Context<Self>| {
            let open_plugins = ui::primary("open-plugins", pick(locale, "Conectar agentes", "Connect agents"))
                .on_click(cx.listener(|this, _, _, cx| this.model.update(cx, |model, cx| model.navigate("plugins", cx))));
            art::empty_state(
                EmptyState {
                    art: Art::Usage,
                    title: pick(locale, "Sem dados de uso", "No usage data"),
                    text: None,
                    is_compact: false,
                },
                &theme,
            )
            .h_auto()
            .flex_shrink_0()
            .child(open_plugins)
        };
        if !has_connected_engine && rows.is_empty() {
            let page = kit::page("usage", kit::READABLE_PAGE_WIDTH, empty(cx)).h_auto().max_h_full();
            return div().size_full().flex().items_center().child(page).into_any_element();
        }
        let section = |title: &'static str| {
            div()
                .min_h(theme.control.sm)
                .flex()
                .items_center()
                .text_size(theme.text_base.size)
                .line_height(theme.text_base.line)
                .text_color(theme.fg)
                .font_weight(FontWeight::MEDIUM)
                .child(title)
        };
        let refresh = ui::icon_action(
            "usage-refresh",
            IconButtonLabel {
                name: "RefreshCw",
                label: pick(locale, "Atualizar", "Refresh"),
                is_disabled: !has_connected_engine || is_refreshing,
                theme: &theme,
            },
            cx.listener(|this, _, window, cx| this.refresh(window, cx)),
        );
        let header = kit::page_header(pick(locale, "Uso", "Usage"), &theme).child(refresh);
        let mut column = div().flex().flex_col().gap(px(16.))
            .child(section(pick(locale, "Limites da conta", "Account limits")));
        if !has_connected_engine {
            column = column.child(ui::panel(&theme).child(empty(cx)));
        }
        for (index, plugin) in plugins.iter().enumerate() {
            if plugin["connected"] == true || has_connected_engine {
                column = column.child(self.engine_card(EngineEntry { index, plugin }, locale, &snapshot, cx));
            }
        }
        column = column
            .child(section(pick(locale, "Consumo da sessão", "Session usage")).mt(px(8.)))
            .child(self.session(&rows, locale, cx));
        kit::page("usage", kit::READABLE_PAGE_WIDTH, div().child(header).child(column)).into_any_element()
    }
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| UsageView::new(model, window, cx)).into()
}

#[cfg(test)]
mod tests {
    use super::{reports::reset_text, rows, should_request_connected_engines};
    use serde_json::json;

    #[test]
    fn principal_then_previous_then_delegates_with_usage() {
        let snapshot = json!({
            "principal": {"id": "p2", "engine": "claude", "model": "m", "effort": "high"},
            "usage": {"p2": {}, "p1": {"engine": "codex"}, "t1": {}},
            "tasks": [{"id": "t1", "name": "Bento", "engine": "codex"}, {"id": "t2", "engine": "codex"}],
        });
        let rows = rows(&snapshot, "en");
        assert_eq!(rows.iter().map(|row| row.label.as_str()).collect::<Vec<_>>(), ["Principal · m · high", "Previous principal", "Bento"]);
        assert_eq!(rows[1].engine.as_deref(), Some("codex"));
        assert!(rows[2].is_delegated_task);
    }

    #[test]
    fn a_visit_asks_once() {
        let mut has_requested_this_visit = false;
        assert!(!should_request_connected_engines(&mut has_requested_this_visit, false));
        assert!(should_request_connected_engines(&mut has_requested_this_visit, true));
        assert!(!should_request_connected_engines(&mut has_requested_this_visit, true));
        assert!(!should_request_connected_engines(&mut has_requested_this_visit, false));
        assert!(!should_request_connected_engines(&mut has_requested_this_visit, true));
    }

    #[test]
    fn an_unparsable_reset_is_shown_as_written() {
        assert_eq!(reset_text("friday", "en", 0), ("friday".to_owned(), String::new()));
        assert!(reset_text("1970-01-01T02:00:00Z", "en", 0).0.starts_with("Resets "));
    }
}
