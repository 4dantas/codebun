use crate::screens::dashboard::sections::rows::LabelStyle;
use super::super::*;
use super::super::model::{Tokens, Usage};

const USAGE_CHART_HEIGHT: f32 = 112.;

fn display_cost(tokens: &Tokens, locale: &str) -> Option<String> {
    tokens.cost.map(|cost| {
        let prefix = if tokens.is_cost_partial { "≥ " } else { "" };
        format!("{prefix}{}", usd_with_adaptive_precision(cost, locale))
    })
}

impl DashboardPainter<'_> {
    pub(in crate::screens::dashboard) fn usage_section(&self, dashboard: &Dashboard) -> Div {
        let usage = &dashboard.usage;
        let totals = &usage.totals;
        let heading = || SectionHeading {
            title: self.translate("Tokens e custo", "Tokens and cost"),
            description: self.translate(
                "Tokens gastos por dia e custo estimado, separados por agente e modelo.",
                "Tokens spent per day and estimated cost, split by agent and model.",
            ),
        };
        let mut body = div().flex().flex_col().gap(px(12.)).child(self.usage_stats(usage));
        if !usage.has_data {
            body = body.child(self.note(self.translate("Nenhum consumo neste período", "No usage in this period")));
            return self.section(heading(), totals.approximate, body);
        }
        body = body.child(self.usage_chart(usage));
        if !usage.by_model.is_empty() {
            body = body.child(self.usage_by_model(usage));
        }
        self.section(heading(), totals.approximate, body)
    }

    fn usage_stats(&self, usage: &Usage) -> Div {
        let (theme, locale, totals) = (self.theme, self.locale, &usage.totals);
        let detail = |label: &str, tokens: f64| Some(format!("{label}: {}", compact_through_trillions(tokens, locale)));
        let exact = |label: &str, first: f64, second: f64| format!("{label}: {} · {}", format_integer(first, locale), format_integer(second, locale));
        div()
            .grid()
            .grid_cols(4)
            .gap(px(12.))
            .child(self.stat_card(
                StatCard::new("Hash", theme.accent, self.translate("Tokens totais", "Total tokens"), compact_through_trillions(totals.total, locale))
                    .hint(format!("{}: {}", self.translate("Tokens totais", "Total tokens"), format_integer(totals.total, locale))),
            ))
            .child(self.estimated_cost_stat(usage))
            .child(self.stat_card(
                StatCard::new("ArrowDownUp", theme.muted, self.translate("Tokens de entrada", "Input tokens"), compact_through_trillions(totals.input, locale))
                    .detail(detail(self.translate("Saída", "Output"), totals.output))
                    .hint(exact(self.translate("Entrada · saída", "Input · output"), totals.input, totals.output)),
            ))
            .child(self.stat_card(
                StatCard::new(
                    "Database",
                    theme.muted,
                    self.translate("Cache lido", "Cache read"),
                    compact_through_trillions(usage.cache_read, locale),
                )
                .detail(detail(self.translate("Cache criado", "Cache written"), usage.cache_creation))
                .hint(exact(self.translate("Cache lido · criado", "Cache read · write"), usage.cache_read, usage.cache_creation)),
            ))
    }

    fn estimated_cost_stat(&self, usage: &Usage) -> Stateful<Div> {
        let Some(cost) = display_cost(&usage.totals, self.locale) else {
            return self.stat_card(StatCard::new("CircleDollarSign", self.theme.muted,
                self.translate("Custo não informado", "Cost not reported"), "—"));
        };
        let label = self.translate("Custo estimado", "Estimated cost");
        let hint_label = if usage.totals.is_cost_partial {
            self.translate("Custo estimado parcial", "Partial estimated cost")
        } else {
            label
        };
        let hint = format!("{hint_label}: {cost}");
        self.stat_card(StatCard::new("CircleDollarSign", self.theme.muted, label, cost).hint(hint))
    }

    fn usage_chart(&self, usage: &Usage) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let days = usage
            .daily
            .iter()
            .map(|day| {
                let tokens = &day.tokens;
                let mut title = format!(
                    "{}: {} tokens{}",
                    format_short_day(&day.day, locale),
                    format_integer(tokens.total, locale),
                    if tokens.approximate { " (~)" } else { "" },
                );
                if let Some(cost) = display_cost(tokens, locale) {
                    title.push_str(&format!(" · {cost}"));
                }
                let total = if tokens.total > 0. { (day.token_ratio as f32 * 98.).round().max(3.) } else { 0. };
                let stack = usage.engines
                    .iter()
                    .zip(day.by_engine.iter().copied())
                    .filter(|(_, share)| *share > 0. && total > 0.)
                    .map(|(engine, share)| {
                        ((share / tokens.total * total as f64).round().max(1.) as f32, engine_color(engine, theme))
                    })
                    .collect();
                (title, stack)
            })
            .collect();
        let line = usage.has_cost.then(|| usage.daily.iter().map(|day| day.cost_ratio.map(|ratio| ratio as f32)).collect());
        div()
            .flex()
            .flex_col()
            .items_center()
            .gap(px(4.))
            .child(self.day_column_chart("usage-day", USAGE_CHART_HEIGHT, days, line))
            .child(self.day_axis(USAGE_CHART_HEIGHT, usage.daily.iter().map(|day| day.day.as_str())))
            .child(self.usage_chart_legend(usage))
    }

    fn usage_chart_legend(&self, usage: &Usage) -> Div {
        let theme = self.theme;
        let swatch = |color: Hsla, width: f32, height: f32| div().w(px(width)).h(px(height)).rounded(theme.radius_pill).bg(color);
        let entry = |mark: Div, label: SharedString| {
            div().flex().items_center().gap(px(6.)).child(mark).child(label)
        };
        let engines = usage.engines.iter().enumerate().filter(|(rank, _)| usage.daily.iter().any(|day| day.by_engine.get(*rank).is_some_and(|&tokens| tokens > 0.)));
        div()
            .w_full()
            .pt(px(4.))
            .flex()
            .flex_wrap()
            .justify_center()
            .gap_x(px(16.))
            .gap_y(px(4.))
            .text_step(theme.text_xs)
            .text_color(theme.muted)
            .children(engines.map(|(_, engine)| entry(swatch(engine_color(engine, theme), 8., 8.), theme.agents.label(engine))))
            .children(usage.has_cost.then(|| {
                entry(swatch(theme.accent, 14., 2.), self.translate("Custo estimado por dia", "Estimated cost per day").into())
            }))
    }

    fn usage_by_model(&self, usage: &Usage) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let rows = usage.by_model.iter().take(8).map(|row| {
            let name = if row.model == "default" {
                format!("{} ({})", theme.agents.name(&row.engine), self.translate("padrão", "default"))
            } else {
                row.model.clone()
            };
            let cost = display_cost(&row.tokens, locale).map(|cost| format!(" · {cost}")).unwrap_or_default();
            let figures = format!("{}{cost} · {}", compact_through_trillions(row.tokens.total, locale), format_percent(row.share * 100.));
            self.breakdown_row(
                self.row_label(
                    Some(&row.engine),
                    name,
                    LabelStyle { chip: None, approximate: row.tokens.approximate, mono: true },
                ),
                figures,
                self.segmented_bar(6., [(row.ratio, engine_color(&row.engine, theme))]),
            )
        });
        div().pt(px(12.)).border_t_1().border_color(theme.line_subtle).flex().flex_col().gap(px(8.)).children(rows)
    }
}
