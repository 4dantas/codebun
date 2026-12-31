use crate::design::WindowScope;
use crate::design::art::EmptyState;
use crate::screens::extensions::ui::IconButtonLabel;
use crate::screens::settings::ui::SettingsRequest;
use crate::design::glyph::Glyph;
use gpui_kit::component::button::Button;
use gpui_kit::component::{Disableable as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::settings::ui;
use crate::design::format::{compact, format_duration, usd};
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::conversation::session_analysis::ShowAnalysisMessage;
use crate::design::theme::Theme;
use crate::screens::orchestrator::model::state_style;

const PHASES: [(&str, &str, &str); 5] = [
    ("planning", "Planejando", "Planning"),
    ("editing", "Editando", "Editing"),
    ("running", "Rodando comandos", "Running commands"),
    ("waiting", "Aguardando você", "Waiting for you"),
    ("delegating", "Delegando", "Delegating"),
];

fn phase_color(phase: &str, theme: &Theme) -> Hsla {
    match phase {
        "planning" => theme.info,
        "editing" => theme.success,
        "running" => theme.warning,
        "delegating" => theme.accent,
        _ => theme.line_strong,
    }
}

fn figure(id: impl Into<ElementId>, label: &str, value: String, icon: Glyph) -> Stateful<Div> {
    div()
        .id(id.into())
        .flex()
        .items_center()
        .gap(px(4.))
        .whitespace_nowrap()
        .tooltip(crate::design::key_badge::tooltip(label.to_owned()))
        .child(icon)
        .child(value)
}

fn duration(value: &Value) -> String {
    format_duration(value.as_f64().unwrap_or(0.) as i64, false)
}

fn phase_totals(timeline: &[Value]) -> Vec<(usize, f64)> {
    PHASES
        .iter()
        .enumerate()
        .map(|(index, (phase, ..))| {
            let ms = timeline.iter().filter(|segment| segment["phase"] == *phase).filter_map(|segment| segment["durationMs"].as_f64()).sum();
            (index, ms)
        })
        .filter(|(_, ms)| *ms > 0.)
        .collect()
}

fn problem_text(problem: &Value, locale: &str) -> String {
    let template = match problem["kind"].as_str().unwrap_or_default() {
        "repeated-error" => pick(locale, "{subject} falhou {count} vezes", "{subject} failed {count} times"),
        "test-recovered" => pick(locale, "Teste falhou {count} vezes e voltou a passar: {subject}", "Test failed {count} times and passed again: {subject}"),
        "test-failing" => pick(locale, "Teste ainda falhando ({count}): {subject}", "Test still failing ({count}): {subject}"),
        "long-wait" => pick(locale, "Espera de {time} por uma resposta sua", "{time} waiting for your answer"),
        "task-cancelled" => pick(locale, "Tarefa cancelada: {subject}", "Task cancelled: {subject}"),
        "task-failed" => pick(locale, "Tarefa com falha: {subject}", "Task failed: {subject}"),
        _ => "{subject}",
    };
    template
        .replace("{count}", &problem["count"].as_u64().unwrap_or(0).to_string())
        .replace("{time}", &duration(&problem["durationMs"]))
        .replace("{subject}", problem["subject"].as_str().unwrap_or_default())
}

struct Insights {
    model: Entity<Model>,
    id: String,
    saved: Option<Value>,
    error: Option<String>,
    busy: Option<&'static str>,
    on_show: Option<ShowAnalysisMessage>,
}

impl Insights {
    fn work(&mut self, kind: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        self.busy = Some(kind);
        let command = if kind == "read" { "insightsRead" } else { "insightsAnalyze" };
        ui::request(SettingsRequest { model: &self.model, command, input: json!({"id": self.id}) }, window, cx, move |this, answer, window, cx| {
            this.busy = None;
            match answer {
                Ok(saved) if saved.is_object() => {
                    this.saved = Some(saved);
                    this.error = None;
                }
                Ok(_) => {}
                Err(error) if kind == "read" => ui::toast_error(error, window, cx),
                Err(error) => this.error = Some(error),
            }
        });
        cx.notify();
    }

    fn load(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        ui::request(
            SettingsRequest { model: &self.model, command: "insightsLoad", input: json!({"id": self.id}) },
            window,
            cx,
            |this, answer, window, cx| match answer {
                Ok(saved) if saved.is_object() => this.saved = Some(saved),
                _ => this.work("analyze", window, cx),
            },
        );
    }

    fn timeline(report: &Value, locale: &str, theme: &Theme) -> Div {
        let segments = report["timeline"].as_array().cloned().unwrap_or_default();
        let totals = phase_totals(&segments);
        let total: f64 = totals.iter().map(|(_, ms)| ms).sum();
        if total <= 0. {
            return art::empty_state(
                EmptyState {
                    art: Art::Sessions,
                    title: pick(locale, "Sem atividade para analisar.", "No activity to analyze."),
                    text: None,
                    is_compact: false,
                },
                theme,
            )
            .h_auto();
        }
        let bar = div().flex().w_full().h(px(12.)).overflow_hidden().rounded(theme.radius_pill).bg(theme.raised).children(segments.iter().enumerate().map(|(index, segment)| {
            let share = (segment["durationMs"].as_f64().unwrap_or(0.) / total) as f32;
            let phase = segment["phase"].as_str().unwrap_or_default();
            let name = PHASES.iter().find(|(key, ..)| *key == phase).map_or(phase, |(_, pt, en)| pick(locale, pt, en));
            div()
                .id(("phase", index))
                .h_full()
                .w(relative(share))
                .min_w(px(2.))
                .bg(phase_color(phase, theme))
                .tooltip(crate::design::key_badge::tooltip(format!("{name} · {}", duration(&segment["durationMs"]))))
        }));
        let legend = div().flex().flex_wrap().gap_x(px(16.)).gap_y(px(4.)).children(totals.into_iter().map(|(index, ms)| {
            let (phase, pt, en) = PHASES[index];
            div().flex().items_center().gap(px(6.))
                .child(div().size(px(8.)).rounded_full().bg(phase_color(phase, theme)))
                .child(pick(locale, pt, en))
                .child(ui::mono(format!("{} · {:.0}%", format_duration(ms as i64, false), ms / total * 100.), theme))
        }));
        div().flex().flex_col().gap(px(8.)).child(bar).child(legend)
    }

    fn totals_row(numbers: &Value, locale: &str, theme: &Theme) -> Div {
        let stat = |name: &'static str, label: &str, value: String| {
            figure(name, label, value, kit::icon(name, theme.icon.sm, theme.subtle)).font_family(theme.mono.clone())
        };
        div().flex().flex_wrap().gap_x(px(24.)).gap_y(px(8.))
                .child(stat("Clock", pick(locale, "Duração", "Duration"), duration(&numbers["durationMs"])))
                .child(stat("Zap", pick(locale, "Sem esperas", "Without waits"), duration(&numbers["activeMs"])))
                .child(stat("MessagesSquare", pick(locale, "Turnos", "Turns"), numbers["turns"].as_u64().unwrap_or(0).to_string()))
                .children((numbers["approximate"] == true).then(|| {
                    let hint = pick(locale,
                        "Valores aproximados: parte do histórico não tem todos os dados.",
                        "Approximate values: part of the history lacks some data.");
                    div().id("approximate").tooltip(crate::design::key_badge::tooltip(hint)).child(ui::badge("~", theme.muted, theme))
                }))
    }

    fn engine_line(row: &Value, locale: &str, theme: &Theme) -> Div {
        let id = engine_of(row);
        let name = row["model"].as_str().map_or_else(|| theme.agents.name(&id).to_owned(), str::to_owned);
        div().flex().flex_wrap().items_center().gap(px(12.))
            .child(ui::engine(&id, theme.icon.sm.into(), theme))
            .child(div().font_family(theme.mono.clone()).child(name))
            .child(ui::mono(format!(
                "↑{} ↓{} · {}",
                compact(number_of(row, "inputTokens"), locale),
                compact(number_of(row, "outputTokens"), locale),
                reported_cost(row, locale)
            ), theme))
    }

    fn delegate_line(index: usize, task: &Value, locale: &str, theme: &Theme) -> Div {
        let state = task["state"].as_str().unwrap_or_default().to_owned();
        let other_label = open_state_label(&state, locale);
        let (mark, label, tone) = match state.as_str() {
            "completed" => ("CheckCircle2", pick(locale, "Concluída", "Completed"), theme.success),
            "failed" => ("CircleAlert", pick(locale, "Falhou", "Failed"), theme.error),
            "cancelled" => ("CircleStop", pick(locale, "Cancelada", "Cancelled"), theme.warning),
            _ => ("CircleDashed", other_label.as_str(), theme.muted),
        };
        let state_mark = figure(("delegate-state", index), label, String::new(), kit::icon(mark, theme.icon.sm, tone));
        let name = task["name"].as_str().or(task["id"].as_str()).unwrap_or_default().to_owned();
        let time = task["durationMs"].as_f64().map(|ms| format!("{} · ", format_duration(ms as i64, false))).unwrap_or_default();
        div().flex().flex_wrap().items_center().gap_x(px(12.)).gap_y(px(2.))
            .child(ui::engine(&engine_of(task), theme.icon.sm.into(), theme))
            .child(div().font_weight(FontWeight::MEDIUM).child(name))
            .child(state_mark)
            .child(ui::mono(format!("{time}{} · {}", compact(number_of(task, "tokens"), locale), reported_cost(task, locale)), theme))
            .children(task["outcome"].as_str().map(|outcome| div().w_full().truncate().child(ui::note(outcome.to_owned(), theme))))
    }

    fn comparison_card(index: usize, row: &Value, locale: &str, theme: &Theme) -> Div {
        let id = engine_of(row);
        let count = |key: &str| number_of(row, key).to_string();
        let tasks = div()
            .flex()
            .gap(px(8.))
            .text_color(theme.muted)
            .child(figure(("tasks", index), pick(locale, "Tarefas", "Tasks"), count("tasks"), kit::icon("Network", theme.icon.sm, theme.subtle)))
            .child(figure(("done", index), pick(locale, "Concluídas", "Done"), count("completed"), kit::icon("CheckCircle2", theme.icon.sm, theme.success)))
            .child(figure(("failed", index), pick(locale, "Com falha", "Failed"), count("failed"), kit::icon("CircleAlert", theme.icon.sm, theme.error)));
        div().flex_1().min_w_0().p(px(8.)).flex().flex_col().gap(px(4.)).rounded(theme.radius).border_1().border_color(theme.line).bg(theme.raised)
            .child(div().flex().items_center().gap(px(8.)).child(ui::engine(&id, theme.icon.sm.into(), theme)).child(theme.agents.name(&id).to_owned()))
            .child(tasks)
            .child(ui::mono(format!(
                "{} · {} · {}",
                duration(&row["durationMs"]),
                compact(number_of(row, "tokens"), locale),
                reported_cost(row, locale)
            ), theme))
    }

    fn numbers(report: &Value, locale: &str, theme: &Theme) -> Div {
        let numbers = &report["numbers"];
        let list = |key: &str| numbers[key].as_array().cloned().unwrap_or_default();
        let muted = |text: &'static str| div().text_color(theme.muted).child(text);
        let mut column = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(Self::totals_row(numbers, locale, theme))
            .children(list("engines").iter().map(|row| Self::engine_line(row, locale, theme)))
            .child(muted(pick(locale, "Tarefas delegadas", "Delegated tasks")));
        let delegates = list("delegates");
        if delegates.is_empty() {
            column = column.child(muted(pick(locale, "Nenhuma tarefa delegada.", "No delegated tasks.")));
        }
        column = column.children(delegates.iter().enumerate().map(|(index, task)| Self::delegate_line(index, task, locale, theme)));
        let comparison = list("comparison");
        if !comparison.is_empty() {
            column = column.child(muted(pick(locale, "Comparação por agente", "Comparison by agent"))).child(
                div().flex().gap(px(8.)).children(
                    comparison.iter().enumerate().map(|(index, row)| Self::comparison_card(index, row, locale, theme)),
                ),
            );
        }
        column
    }
}

fn number_of(row: &Value, key: &str) -> f64 {
    row[key].as_f64().unwrap_or(0.)
}

fn reported_cost(row: &Value, locale: &str) -> String {
    let Some(cost) = row["costUsd"].as_f64() else {
        return "—".into();
    };
    let prefix = if row["costPartial"] == true { "≥ " } else { "" };
    format!("{prefix}{}", usd(cost, locale, 4))
}

fn engine_of(row: &Value) -> String {
    row["engine"].as_str().unwrap_or_default().to_owned()
}

fn report_section(title: &'static str, theme: &Theme) -> Div {
    div().flex().flex_col().gap(px(8.)).child(
        div()
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line)
            .text_color(theme.fg)
            .font_weight(FontWeight::MEDIUM)
            .child(title),
    )
}

impl Insights {
    fn problems(&self, report: &Value, reading: Option<&Value>, locale: &str, theme: &Theme) -> Div {
        let problems = report["problems"].as_array().cloned().unwrap_or_default();
        let mut found = report_section(pick(locale, "Problemas", "Problems"), theme);
        if problems.is_empty() {
            found = found.child(div().text_color(theme.muted).child(pick(locale, "Nenhum problema encontrado.", "No problems found.")));
        }
        for (index, problem) in problems.iter().enumerate() {
            let impact = reading
                .and_then(|reading| reading["impacts"].as_array())
                .and_then(|list| list.iter().find(|impact| impact["problem"] == problem["id"]))
                .and_then(|impact| impact["impact"].as_str());
            let mut line = div().flex().items_center().gap(px(8.)).child(div().flex_1().min_w_0().child(problem_text(problem, locale)));
            if let (Some(message), Some(show)) = (problem["messageId"].as_i64(), self.on_show.clone()) {
                line = line.child(ui::icon_action(
                    ("insights-show", index),
                    IconButtonLabel {
                        name: "ArrowUpRight",
                        label: pick(locale, "Ver no chat", "Show in chat"),
                        is_disabled: false,
                        theme,
                    },
                    move |_, window, cx| {
                        window.close_dialog(cx);
                        show(message, window, cx);
                    },
                ));
            }
            found = found.child(
                div().p(px(8.)).flex().flex_col().gap(px(2.)).rounded(theme.radius).border_1().border_color(theme.line).bg(theme.raised)
                    .child(line)
                    .children(impact.map(|impact| ui::note(impact.to_owned(), theme))),
            );
        }
        found
    }

    fn agent_reading(&self, reading: Option<&Value>, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let busy = self.busy;
        let mut read = report_section(pick(locale, "Leitura do agente", "Agent reading"), theme);
        read = match reading {
            Some(reading) => {
                let text = |key: &str| reading[key].as_str().unwrap_or_default().to_owned();
                read.child(div().flex().flex_wrap().items_center().gap(px(8.))
                    .child(ui::mono(pick(locale, "Tipo", "Type"), theme))
                    .child(ui::badge(text("kind"), theme.accent, theme))
                    .child(ui::mono(pick(locale, "Tamanho", "Size"), theme))
                    .child(ui::badge(text("size"), theme.info, theme)))
                .child(div().text_color(theme.muted).child(pick(locale, "Pedido reescrito", "Rewritten request")))
                .child(div().p(px(8.)).rounded(theme.radius).border_1().border_color(theme.line).bg(theme.raised).child(text("rewrite")))
            }
            None => read,
        };
        let label = if busy == Some("read") {
            pick(locale, "Lendo…", "Reading…")
        } else if reading.is_some() {
            pick(locale, "Gerar de novo", "Generate again")
        } else {
            pick(locale, "Gerar leitura", "Generate reading")
        };
        let hint = pick(locale,
            "Um agente lê o relatório e comenta. Usa o modelo mais rápido do principal.",
            "An agent reads the report and comments. Uses the principal's fastest model.");
        let icon_color = if busy.is_some() { theme.disabled } else { theme.fg };
        let button = Button::new("insights-read")
            .small()
            .accessibility_label(label)
            .when(busy != Some("read"), |button| button.child(kit::icon("Sparkles", theme.icon.md, icon_color)))
            .child(label)
            .tooltip(hint);
        read = read.child(div().flex().child(button.loading(busy == Some("read")).disabled(busy.is_some())
            .on_click(cx.listener(|this, _, window, cx| this.work("read", window, cx)))));
        read
    }

    fn report(&self, saved: &Value, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let report = &saved["report"];
        let reading = saved.get("reading").filter(|reading| reading.is_object());
        div()
            .flex()
            .flex_col()
            .gap(px(20.))
            .child(report_section(pick(locale, "Linha do tempo", "Timeline"), theme).child(Self::timeline(report, locale, theme)))
            .child(report_section(pick(locale, "Números", "Numbers"), theme).child(Self::numbers(report, locale, theme)))
            .child(self.problems(report, reading, locale, theme))
            .child(self.agent_reading(reading, locale, theme, cx))
    }
}

impl Render for Insights {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale = locale.as_str();
        let busy = self.busy;
        let redo = ui::icon_action(
            "insights-redo",
            IconButtonLabel {
                name: "RefreshCw",
                label: pick(locale, "Refazer análise", "Analyze again"),
                is_disabled: busy.is_some(),
                theme: &theme,
            },
            cx.listener(|this, _, window, cx| this.work("analyze", window, cx)),
        );
        let mut column = div().flex().flex_col().gap(px(20.));
        if let Some(error) = &self.error {
            let text = format!("{} {error}", pick(locale, "Não foi possível analisar a sessão.", "Could not analyze the session."));
            column = column.child(
                div().flex().flex_col().items_center().gap(px(12.))
                    .child(art::spot(Art::Error, false, &theme))
                    .child(div().text_color(theme.error).child(text)),
            );
        } else if let Some(saved) = &self.saved {
            column = column.child(self.report(saved, locale, &theme, cx));
        } else {
            column = column.child(div().flex().flex_col().gap(px(12.)).children([0; 3].map(|_| ui::skeleton(16., &theme))));
        }
        div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(
                div().id("insights-scroll").max_h(window.viewport_size().height * 0.6).overflow_y_scroll().child(column),
            )
            .when(self.saved.is_some() || self.error.is_some(), |page| page.child(div().flex().justify_end().child(redo)))
    }
}

pub fn open(
    model: Entity<Model>,
    id: String,
    on_show: Option<ShowAnalysisMessage>,
    WindowScope { window, cx }: WindowScope<'_, App>,
) {
    let view = cx.new(|cx| {
        let mut view = Insights { model, id, saved: None, error: None, busy: None, on_show };
        view.load(window, cx);
        view
    });
    window.open_dialog(cx, move |dialog, _, cx| {
        let insights = view.read(cx);
        let title = insights
            .saved
            .as_ref()
            .and_then(|saved| saved["report"]["title"].as_str())
            .filter(|title| !title.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| pick(insights.model.read(cx).store.locale(), "Análise da sessão", "Session analysis").to_owned());
        dialog.w(px(720.)).title(title).child(view.clone())
    });
}

fn open_state_label(state: &str, locale: &str) -> String {
    let (_, portuguese, english) = state_style(state);
    let label = pick(locale, portuguese, english);
    let mut letters = label.chars();
    letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{open_state_label, phase_totals, problem_text};
    use serde_json::json;

    #[test]
    fn names_states_that_have_no_dedicated_mark() {
        assert_eq!(open_state_label("running", "pt"), "Trabalhando");
        assert_eq!(open_state_label("queued", "en"), "Queued");
    }

    #[test]
    fn translates_live_state_labels_to_spanish_and_french() {
        for (state, spanish, french) in [
            ("starting", "Iniciando", "Démarrage"),
            ("waiting", "Esperando", "En attente"),
            ("cancelling", "Deteniendo", "Arrêt en cours"),
        ] {
            assert_eq!(open_state_label(state, "es"), spanish);
            assert_eq!(open_state_label(state, "fr"), french);
        }
    }

    #[test]
    fn totals_phases_in_legend_order_and_fills_problem_texts() {
        let timeline = [
            json!({"phase": "running", "durationMs": 10}),
            json!({"phase": "planning", "durationMs": 5}),
            json!({"phase": "running", "durationMs": 10}),
        ];
        assert_eq!(phase_totals(&timeline), [(0, 5.), (2, 20.)]);
        let problem = json!({"kind": "repeated-error", "subject": "{count}", "count": 3});
        assert_eq!(problem_text(&problem, "en"), "{count} failed 3 times");
    }
}

#[cfg(test)]
mod cost_tests {
    use super::reported_cost;
    use serde_json::json;

    #[test]
    fn analysis_displays_missing_zero_and_partial_cost_from_saved_reports() {
        assert_eq!(reported_cost(&json!({}), "en"), "—");
        assert_eq!(reported_cost(&json!({"costUsd": 0}), "en"), "$0.00");
        assert_eq!(reported_cost(&json!({"costUsd": 2, "costPartial": true}), "en"), "≥ $2.00");
    }
}
