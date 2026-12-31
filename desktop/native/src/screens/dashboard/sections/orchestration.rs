use crate::screens::dashboard::IconFigure;
use crate::screens::dashboard::sections::rows::LabelStyle;
use super::super::*;
use super::super::model::{EngineOutcomes, Orchestration, Outcomes};

impl DashboardPainter<'_> {
    pub(in crate::screens::dashboard) fn orchestration_section(&self, dashboard: &Dashboard, snapshot: &DashboardData) -> Div {
        let (theme, orchestration) = (self.theme, &dashboard.orchestration);
        let stats = self.delegation_stats(orchestration);
        let mut body = div().flex().flex_col().gap(px(12.)).child(stats);
        if orchestration.by_engine.is_empty() {
            body = body
                .child(self.note(self.translate("Nenhuma tarefa delegada neste período", "No delegated tasks in this period")));
        } else {
            let rows = orchestration.by_engine.iter().map(|engine_row| self.delegation_engine_row(engine_row));
            body = body.child(div().flex().flex_col().gap(px(12.)).children(rows));
        }
        let extra = self.session_metrics(snapshot);
        if !extra.is_empty() {
            body = body.child(
                div()
                    .text_step(theme.text_xs)
                    .pt(px(12.))
                    .border_t_1()
                    .border_color(theme.line_subtle)
                    .flex()
                    .flex_wrap()
                    .gap_x(px(20.))
                    .gap_y(px(4.))
                    .children(extra),
            );
        }
        let heading = SectionHeading {
            title: self.translate("Subagentes", "Subagents"),
            description: self.translate(
                "Tarefas delegadas a outros agentes, por agente, e como cada uma terminou.",
                "Tasks delegated to other agents, by agent, and how each one ended.",
            ),
        };
        self.section(heading, orchestration.approximate, body)
    }

    fn delegation_stats(&self, orchestration: &Orchestration) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let delegates = &orchestration.delegates;
        let native = &orchestration.native;
        div()
            .grid()
            .grid_cols(5)
            .gap(px(12.))
            .child(self.stat_card(StatCard::new(
                "Network",
                theme.accent,
                self.translate("Delegadas", "Delegated"),
                format_integer(delegates.total as f64, locale),
            )
            .hint(self.translate("Tarefas delegadas", "Delegated tasks"))))
            .child(self.stat_card(StatCard::new(
                "CheckCircle2",
                theme.success,
                self.translate("Concluídas", "Completed"),
                if delegates.total > 0 { format_percent(orchestration.completion_rate * 100.) } else { "—".into() },
            )
            .hint(self.translate("Taxa de conclusão", "Completion rate"))))
            .child(self.stat_card(
                StatCard::new("Clock", theme.muted, self.translate("Duração", "Duration"), format_rounded_duration(delegates.average_ms()))
                    .hint(self.translate("Duração média", "Average duration"))
                    .detail(Some(self.translate("em média", "on average").to_owned())),
            ))
            .child(self.stat_card(StatCard::new(
                "Pencil",
                theme.muted,
                self.translate("Com edição", "With edits"),
                format_integer(delegates.editing as f64, locale),
            )))
            .child(self.stat_card(
                StatCard::new("Bot", theme.accent, self.translate("Nativos", "Native"), format_integer(native.total as f64, locale))
                    .hint(self.translate("Subagentes nativos (duração média)", "Native subagents (average duration)"))
                    .detail((native.timed_count > 0).then(|| {
                        format!("{} {}", format_rounded_duration(native.average_ms()), self.translate("em média", "on average"))
                    })),
            ))
    }

    fn delegation_engine_row(&self, row: &EngineOutcomes) -> Div {
        let theme = self.theme;
        let outcomes = &row.outcomes;
        let figures = self.delegation_outcome_figures(&row.engine, outcomes);
        let width = row.ratio.max(0.03);
        let share = |count: u64| width * count as f64 / (outcomes.total.max(1)) as f64;
        self.breakdown_row(
            self.row_label(
                Some(&row.engine),
                theme.agents.name(&row.engine).to_owned(),
                LabelStyle { chip: None, approximate: outcomes.approximate, mono: false },
            )
            .font_weight(FontWeight::MEDIUM),
            figures,
            self.segmented_bar(
                8.,
                [
                    (share(outcomes.completed), theme.success),
                    (share(outcomes.active), theme.info),
                    (share(outcomes.cancelled), theme.warning),
                    (share(outcomes.failed), theme.error),
                ],
            ),
        )
    }

    fn delegation_outcome_figures(&self, engine: &str, outcomes: &Outcomes) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let figure = |key: &str, name, label: &str, value: String, color| {
            self.icon_figure(IconFigure { id: format!("{}-{key}", engine), name, label, value, color })
        };
        let total = format_integer(outcomes.total as f64, locale);
        let done = self.translate("Concluídas", "Done");
        let mut figures = div()
            .flex()
            .items_center()
            .gap(px(12.))
            .child(figure("total", "Network", self.translate("Total", "Total"), total, theme.subtle))
            .child(figure("done", "CheckCircle2", done, outcomes.completed.to_string(), theme.success));
        for (count, key, name, label, color) in [
            (outcomes.failed, "failed", "CircleAlert", self.translate("Falharam", "Failed"), theme.error),
            (outcomes.cancelled, "cancelled", "CircleStop", self.translate("Canceladas", "Cancelled"), theme.warning),
            (outcomes.active, "active", "CircleDashed", self.translate("Ativas", "Active"), theme.info),
        ] {
            if count > 0 {
                figures = figures.child(figure(key, name, label, count.to_string(), color));
            }
        }
        if outcomes.timed_count > 0 {
            let label = self.translate("Duração média", "Average duration");
            figures = figures.child(figure("time", "Clock", label, format_rounded_duration(outcomes.average_ms()), theme.subtle));
        }
        figures
    }

    fn session_metrics(&self, snapshot: &DashboardData) -> Vec<Stateful<Div>> {
        let theme = self.theme;
        let metrics = &snapshot.metrics;
        let mut figures: Vec<Stateful<Div>> = Vec::new();
        let mut add_figure = |key: &str, name, label: &str, value: String, color| {
            figures
                .push(self.icon_figure(IconFigure { id: format!("extra-{key}"), name, label, value, color }).text_color(color));
        };
        if metrics.permissions.asked > 0 {
            let label = self.translate("Permissões aceitas/pedidas", "Permissions allowed/asked");
            let accepted = self.translate("permissões aceitas", "permissions allowed");
            let value = format!("{}/{} {accepted}", metrics.permissions.allowed, metrics.permissions.asked);
            add_figure("permissions", "ShieldCheck", label, value, theme.muted);
        }
        if metrics.calls.started > 0 {
            let calls = self.translate("ligações", "calls");
            let value = format!("{} {calls} · {}", metrics.calls.started, format_rounded_duration(metrics.calls.duration_ms));
            add_figure("calls", "Phone", self.translate("Ligações", "Calls"), value, theme.muted);
        }
        if metrics.dictations.count > 0 {
            let value = format!("{} {}", metrics.dictations.count, self.translate("ditados", "dictations"));
            add_figure("dictations", "Mic", self.translate("Ditados", "Dictations"), value, theme.muted);
        }
        if metrics.errors > 0 {
            let label = self.translate("Erros de sessão", "Session errors");
            let value = format!("{} {}", metrics.errors, self.translate("erros de sessão", "session errors"));
            add_figure("errors", "TriangleAlert", label, value, theme.error);
        }
        figures
    }
}
