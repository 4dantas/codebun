mod model;
mod sections;
pub(crate) mod ui;

use crate::design::art::EmptyState;
use crate::design::kit::SegmentOptions;
use crate::shell::SessionObserver;
use std::sync::Arc;

use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::skeleton::Skeleton;
use gpui_kit::component::Sizable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Map, Value, json};

use self::model::{Dashboard, DashboardData, compact_through_trillions, format_rounded_duration, format_integer, format_percent, format_short_day, usd_with_adaptive_precision};
use self::ui::{SectionHeading, TextStepStyle as _, panel};
use crate::design::art::{self, Art};
use crate::design::art::engine_mark;
use crate::design::kit::{self, icon};
use crate::design::i18n::pick;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::host::model::Model;
use crate::screens::settings::ui::badge;
use crate::design::key_badge::tooltip;
use crate::shell::scope_choices::current_project_name;
use crate::shell::watch;
use crate::host::store::Store;
use crate::design::theme::Theme;

pub fn view(model: Entity<Model>, _window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| DashboardView::new(model, cx)).into()
}

#[derive(Clone, PartialEq)]
struct ViewInputs {
    ui_locale: &'static str,
    is_visible: bool,
    root_id: Value,
    conversation_id: Value,
    rtk_available: bool,
}

fn view_inputs(store: &Store) -> ViewInputs {
    let read_snapshot_value = |pointer| store.snapshot.pointer(pointer).cloned().unwrap_or_default();
    ViewInputs {
        ui_locale: store.locale(),
        is_visible: store.ui.view == "dashboard",
        root_id: read_snapshot_value("/conversation/workspace/activeRootId"),
        conversation_id: read_snapshot_value("/conversation/id"),
        rtk_available: read_snapshot_value("/rtk/available") != Value::Bool(false),
    }
}

const PERIODS: [(u32, &str); 3] = [(7, "7 d"), (30, "30 d"), (90, "90 d")];
const SCOPES: [&str; 2] = ["project", "all"];

struct DashboardView {
    model: Entity<Model>,
    inputs: ViewInputs,
    loaded_for: Option<(Value, Value)>,
    days: u32,
    scope: String,
    metrics: Option<Arc<(DashboardData, Dashboard)>>,
    is_loading: bool,
    error: String,
    load_task: Option<Task<()>>,
    _changes: [Subscription; 2],
}

impl DashboardView {
    fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let changes =
            watch(&model, cx, SessionObserver { sessions: false, read: view_inputs, state: |view: &mut Self| &mut view.inputs });
        let inputs = view_inputs(&model.read(cx).store);
        let follow = cx.observe_self(|view: &mut Self, cx| view.load_if_newly_shown(cx));
        let mut view = Self {
            model,
            inputs,
            loaded_for: None,
            days: 30,
            scope: "project".into(),
            metrics: None,
            is_loading: false,
            error: String::new(),
            load_task: None,
            _changes: [changes, follow],
        };
        view.load_if_newly_shown(cx);
        view
    }

    fn load_if_newly_shown(&mut self, cx: &mut Context<Self>) {
        if !self.inputs.is_visible {
            self.loaded_for = None;
            return;
        }
        let workspace_identity = (self.inputs.root_id.clone(), self.inputs.conversation_id.clone());
        if self.loaded_for.as_ref() == Some(&workspace_identity) {
            return;
        }
        self.loaded_for = Some(workspace_identity);
        let let_host_apply_saved_period_and_scope = Map::new;
        let query = match self.metrics {
            Some(_) => self.metrics_query(),
            None => let_host_apply_saved_period_and_scope(),
        };
        self.load_metrics(query, cx);
    }

    fn metrics_query(&self) -> Map<String, Value> {
        Map::from_iter([("days".to_owned(), json!(self.days)), ("scope".to_owned(), json!(self.scope))])
    }

    fn load_metrics(&mut self, query: Map<String, Value>, cx: &mut Context<Self>) {
        self.is_loading = true;
        self.error.clear();
        let input = json!({ "id": "dashboard", "name": "load", "input": query });
        let pending_response = self.model.read(cx).call("plugin", input, cx);
        self.load_task = Some(cx.spawn(async move |weak_view, cx| {
            let response = pending_response.await.and_then(|snapshot| {
                serde_json::from_value::<DashboardData>(snapshot).map_err(|error| error.to_string())
            });
            let _ = weak_view.update(cx, |view, cx| {
                view.is_loading = false;
                match response {
                    Ok(snapshot) => {
                        view.days = snapshot.days;
                        view.scope = snapshot.scope.clone();
                        let dashboard = model::build_dashboard(&snapshot, view.model.read(cx).store.agents.dashboard_ids());
                        view.metrics = Some(Arc::new((snapshot, dashboard)));
                    }
                    Err(error) => view.error = error,
                }
                cx.notify();
            });
        }));
        cx.notify();
    }
}

fn engine_color(engine: &str, theme: &Theme) -> Hsla {
    theme.engine(engine).unwrap_or(theme.muted)
}

const STAT_TINT_OPACITY: f32 = 0.14;
const STAT_BACKGROUND_OPACITY: f32 = 0.5;

struct StatCard {
    glyph: &'static str,
    tint: Hsla,
    caption: SharedString,
    value: SharedString,
    hint: Option<String>,
    detail: Option<String>,
    value_tone: Option<Hsla>,
}

impl StatCard {
    fn new(glyph: &'static str, tint: Hsla, caption: impl Into<SharedString>, value: impl Into<SharedString>) -> Self {
        Self { glyph, tint, caption: caption.into(), value: value.into(), hint: None, detail: None, value_tone: None }
    }

    fn hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    fn detail(mut self, detail: Option<String>) -> Self {
        self.detail = detail;
        self
    }

    fn value_tone(mut self, tone: Option<Hsla>) -> Self {
        self.value_tone = tone;
        self
    }
}

struct DashboardPainter<'a> {
    theme: &'a Theme,
    locale: &'static str,
}

pub(crate) struct IconFigure<'a> {
    pub(crate) id: String,
    pub(crate) name: &'static str,
    pub(crate) label: &'a str,
    pub(crate) value: String,
    pub(crate) color: Hsla,
}

impl DashboardPainter<'_> {
    fn translate(&self, portuguese: &'static str, english: &'static str) -> &'static str {
        pick(self.locale, portuguese, english)
    }

    fn mono_xs(&self) -> Div {
        div().font_family(self.theme.mono.clone()).text_step(self.theme.text_xs).text_color(self.theme.subtle)
    }

    fn note(&self, text: &'static str) -> Div {
        div().text_step(self.theme.text_sm).text_color(self.theme.subtle).child(text)
    }

    fn section(&self, heading: SectionHeading, approximate: bool, body: Div) -> Div {
        let actions = approximate.then(|| {
            let hint = self.translate(
                "Aproximado: inclui estimativas e registros antigos.",
                "Approximate: includes estimates and older records.",
            );
            div().id("approximate").tooltip(tooltip(hint)).child(badge("~", self.theme.muted, self.theme)).into_any_element()
        });
        panel(Some(heading), actions, body, self.theme)
    }

    fn stat_card(&self, card: StatCard) -> Stateful<Div> {
        let theme = self.theme;
        let caption_id = card.caption.clone();
        let hint = card.hint.unwrap_or_else(|| card.caption.to_string());
        let caption_row = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(div().flex_1().min_w_0().truncate().text_step(theme.text_sm).text_color(theme.muted).child(card.caption))
            .child(
                div()
                    .size(theme.control.sm)
                    .flex_shrink_0()
                    .flex()
                    .items_center()
                    .justify_center()
                    .rounded(theme.radius)
                    .bg(card.tint.opacity(STAT_TINT_OPACITY))
                    .child(icon(card.glyph, theme.icon.sm, card.tint)),
            );
        div()
            .id(SharedString::from(format!("stat-{}-{}", card.glyph, caption_id)))
            .tooltip(tooltip(hint))
            .min_w_0()
            .p(px(12.))
            .flex()
            .flex_col()
            .gap(px(4.))
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.raised.opacity(STAT_BACKGROUND_OPACITY))
            .child(caption_row)
            .child(
                div()
                    .min_w_0()
                    .font_family(theme.mono.clone())
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_step(theme.text_xl)
                    .text_color(card.value_tone.unwrap_or(theme.fg))
                    .child(card.value),
            )
            .children(card.detail.map(|detail| div().truncate().text_step(theme.text_xs).text_color(theme.subtle).child(detail)))
    }

    fn icon_figure(&self, IconFigure { id, name, label, value, color }: IconFigure<'_>) -> Stateful<Div> {
        div()
            .id(SharedString::from(id))
            .tooltip(tooltip(label.to_owned()))
            .flex()
            .items_center()
            .gap(px(4.))
            .whitespace_nowrap()
            .font_family(self.theme.mono.clone())
            .child(icon(name, self.theme.icon.xs, color))
            .child(value)
    }
}

fn loading_placeholders(theme: &Theme) -> Div {
    div().flex().flex_col().gap(px(16.)).children((0..5).map(|_| {
        let block = |height: f32| Skeleton::new().h(px(height)).w_full();
        let body = div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(Skeleton::new().h(px(16.)).w(px(176.)))
            .child(div().grid().grid_cols(4).gap(px(12.)).children((0..4).map(|_| block(56.))))
            .child(block(112.));
        panel(None, None, body, theme)
    }))
}

impl DashboardView {
    fn header(&self, painter: &DashboardPainter, cx: &mut Context<Self>) -> Div {
        let theme = painter.theme;
        let period = self.period_picker(theme, cx);
        let scope = self.scope_picker(painter, cx);
        let refresh = self.refresh_button(painter, cx);
        let summary = painter.translate(
            "Consumo, economia e desempenho dos seus agentes",
            "Usage, savings and performance of your agents",
        );
        let date_range = self.metrics.as_deref().and_then(|(snapshot, _)| {
            let (first, last) = (snapshot.dates.first()?, snapshot.dates.last()?);
            Some(format!("{} – {}", format_short_day(first, painter.locale), format_short_day(last, painter.locale)))
        });
        let description = match date_range {
            Some(date_range) => format!("{summary} · {date_range}"),
            None => summary.to_owned(),
        };
        kit::described_page_header(painter.translate("Painel", "Dashboard"), description, theme)
            .flex_wrap()
            .child(div().flex().items_center().gap(px(8.)).child(scope).child(period).child(refresh))
    }

    fn refresh_button(&self, painter: &DashboardPainter, cx: &mut Context<Self>) -> AnyElement {
        let theme = painter.theme;
        if self.is_loading {
            return div()
                .size(theme.control.xs)
                .flex()
                .items_center()
                .justify_center()
                .child(Spinner::new().small().color(theme.muted))
                .into_any_element();
        }
        kit::icon_button("dashboard-refresh", "RefreshCw", painter.translate("Atualizar", "Refresh"), theme)
            .on_click(cx.listener(|view, _, _, cx| view.load_metrics(view.metrics_query(), cx)))
            .into_any_element()
    }

    fn period_picker(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let view = cx.entity();
        kit::segmented(
            SegmentOptions {
                id: "dashboard-days",
                options: &PERIODS,
                selected: Some(PERIODS.iter().find(|(days, _)| *days == self.days).unwrap_or(&PERIODS[1]).0),
            },
            theme,
            move |days, _, cx| {
                view.update(cx, |view, cx| {
                    let mut query = view.metrics_query();
                    query.insert("days".into(), json!(days));
                    view.load_metrics(query, cx);
                })
            },
        )
    }

    fn scope_picker(&self, painter: &DashboardPainter, cx: &mut Context<Self>) -> Div {
        let view = cx.weak_entity();
        let [project, all] = SCOPES;
        let project_name = self.metrics.as_deref()
            .map_or_else(|| current_project_name(&self.model.read(cx).store.snapshot).to_owned(), |(snapshot, _)| snapshot.project_name.clone());
        ScopeSelect::new("dashboard-scope", painter.translate("Métricas de", "Metrics for"), vec![ScopeChoice::global(all, painter.locale), ScopeChoice::project(project, project_name, painter.locale)], Some(if self.scope == all { all } else { project }))
            .render(painter.theme, move |scope, _, cx| {
                let _ = view.update(cx, |view, cx| {
                    let mut query = view.metrics_query();
                    query.insert("scope".into(), json!(scope));
                    view.load_metrics(query, cx);
                });
            })
    }

    fn metrics_body(&self, painter: &DashboardPainter) -> AnyElement {
        let theme = painter.theme;
        match self.metrics.as_deref() {
            None if !self.error.is_empty() => {
                let title = painter.translate("Não foi possível carregar as métricas", "Could not load the metrics");
                let failed = art::empty_state(
                    EmptyState { art: Art::Error, title, text: Some(self.error.clone().into()), is_compact: false },
                    theme,
                )
                .h_auto();
                panel(None, None, failed, theme).into_any_element()
            }
            None => loading_placeholders(theme).into_any_element(),
            Some((_, dashboard)) if dashboard.is_empty => {
                let title = painter.translate("Nenhuma métrica neste período", "No metrics in this period");
                let empty =
                    art::empty_state(EmptyState { art: Art::Usage, title, text: None, is_compact: false }, theme).h_auto();
                panel(None, None, empty, theme).into_any_element()
            }
            Some((snapshot, dashboard)) => div()
                .flex()
                .flex_col()
                .gap(px(16.))
                .when(self.is_loading, |sections| sections.opacity(0.6))
                .children(snapshot.metrics.performance.as_ref().map(|metrics| painter.performance_section(metrics, snapshot.metrics.previous_performance.as_ref())))
                .child(painter.rtk_section(dashboard, self.inputs.rtk_available))
                .child(painter.usage_section(dashboard))
                .child(painter.orchestration_section(dashboard, snapshot))
                .child(painter.models_section(dashboard))
                .child(painter.tools_section(dashboard))
                .into_any_element(),
        }
    }
}

impl Render for DashboardView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let view = DashboardPainter { theme: &theme, locale: self.inputs.ui_locale };
        let header = self.header(&view, cx);

        let sections = div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .children(
                (!self.error.is_empty() && self.metrics.is_some())
                    .then(|| div().text_step(theme.text_sm).text_color(theme.error).child(self.error.clone())),
            )
            .child(self.metrics_body(&view));
        kit::page("dashboard", kit::READABLE_PAGE_WIDTH, div().child(header).child(sections)).bg(theme.app)
    }
}
