use super::super::*;
use super::super::model::Rtk;

impl DashboardPainter<'_> {
    pub(in crate::screens::dashboard) fn rtk_section(&self, dashboard: &Dashboard, is_available: bool) -> Div {
        let rtk = &dashboard.rtk;
        let title = SectionHeading {
            title: self.translate("Economia com RTK", "RTK savings"),
            description: self.translate(
                "Tokens que o RTK deixou de enviar ao modelo ao compactar a saída dos comandos.",
                "Tokens RTK kept away from the model by compacting command output.",
            ),
        };
        if !is_available && !rtk.has_data {
            let body = div().child(self.note(self.translate("RTK não instalado", "RTK not installed")));
            return self.section(title, rtk.approximate, body);
        }
        let stats = self.rtk_stats(rtk);
        let chart = self.rtk_chart(rtk);
        let note = self.rtk_scope_note(rtk);
        let body = div()
            .flex()
            .flex_col()
            .gap(px(12.))
            .child(stats)
            .child(chart)
            .child(note);
        self.section(title, rtk.approximate, body)
    }

    fn rtk_stats(&self, rtk: &Rtk) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let (saved, reduction) = self.rtk_stat_labels(rtk);
        div()
            .grid()
            .grid_cols(4)
            .gap(px(10.))
            .child(self.stat_card(
                StatCard::new("Zap", theme.success, self.translate("Tokens economizados", "Tokens saved"), compact_through_trillions(rtk.saved, locale))
                    .hint(saved),
            ))
            .child(self.stat_card(
                StatCard::new("Percent", theme.info, self.translate("Redução média", "Average reduction"), format_percent(rtk.percent))
                    .hint(reduction),
            ))
            .child(self.stat_card(
                StatCard::new(
                    "SquareTerminal",
                    theme.warning,
                    self.translate("Comandos", "Commands"),
                    if rtk.commands > 0. { format_integer(rtk.commands, locale) } else { "—".into() },
                )
                .hint(self.translate("Comandos compactados", "Compacted commands")),
            ))
            .child(self.stat_card(StatCard::new(
                "ChevronsDownUp",
                theme.accent,
                self.translate("Bruto → compacto", "Raw → compact"),
                if rtk.input > 0. {
                    format!("{} → {}", compact_through_trillions(rtk.input, locale), compact_through_trillions(rtk.output, locale))
                } else {
                    "—".into()
                },
            )))
    }

    fn rtk_stat_labels(&self, rtk: &Rtk) -> (String, String) {
        let locale = self.locale;
        let describe_total = |label: &str, value: Option<f64>| {
            value.filter(|total| *total > 0.).map(|total| format!(" · {label}: {}", compact_through_trillions(total, locale))).unwrap_or_default()
        };
        let saved = format!(
            "{}{}",
            self.translate("Tokens economizados", "Tokens saved"),
            describe_total(self.translate("acumulado global", "global total"), rtk.global_total)
        );
        let filtered = rtk
            .filtered_percent
            .map(|filtered| {
                let template = self.translate("{percent} nos comandos filtrados", "{percent} on filtered commands");
                format!(" · {}", template.replace("{percent}", &format_percent(filtered)))
            })
            .unwrap_or_default();
        let reduction = format!(
            "{}{filtered}{}",
            self.translate("Redução média", "Average reduction"),
            describe_total(self.translate("acumulado no projeto", "project total"), rtk.project_total)
        );
        (saved, reduction)
    }

    fn rtk_chart(&self, rtk: &Rtk) -> AnyElement {
        let (theme, locale) = (self.theme, self.locale);
        const RTK_CHART_HEIGHT: f32 = 96.;
        if rtk.daily.iter().any(|day| day.saved > 0.) {
            let days = rtk
                .daily
                .iter()
                .map(|day| {
                    let title = format!("{}: {} ({})", day.day, format_integer(day.saved, locale), format_percent(day.percent));
                    let stack = if day.saved > 0. {
                        vec![((day.ratio as f32 * 88.).round().max(3.), theme.teal)]
                    } else {
                        Vec::new()
                    };
                    (title, stack)
                })
                .collect();
            div()
                .flex()
                .flex_col()
                .items_center()
                .gap(px(4.))
                .child(self.day_column_chart("rtk-day", RTK_CHART_HEIGHT, days, None))
                .child(self.day_axis(RTK_CHART_HEIGHT, rtk.daily.iter().map(|day| day.day.as_str())))
                .into_any_element()
        } else if rtk.saved > 0. {
            let share = (rtk.percent.clamp(0., 100.) / 100.).max(6. / 640.);
            div()
                .h(px(12.))
                .w_full()
                .rounded(px(3.))
                .overflow_hidden()
                .bg(theme.raised)
                .child(div().h_full().w(relative(share as f32)).bg(theme.teal))
                .into_any_element()
        } else {
            self.note(self.translate("Nenhum comando compactado neste período", "No compacted commands in this period"))
                .into_any_element()
        }
    }

    fn rtk_scope_note(&self, rtk: &Rtk) -> Div {
        let theme = self.theme;
        let scope_note = self.translate(
            "Economia medida pelo RTK; não soma ao consumo do CodeBun.",
            "Savings measured by RTK; not added to CodeBun usage.",
        );
        let (note_icon, note_ink, note) = if rtk.global_fallback {
            let missing = self.translate(
                "Histórico global; dados diários deste projeto indisponíveis.",
                "Global history; daily data for this project unavailable.",
            );
            ("TriangleAlert", theme.warning, format!("{missing} {scope_note}"))
        } else {
            ("Info", theme.subtle, scope_note.to_owned())
        };
        div().flex().justify_end().child(div().id("rtk-note").tooltip(tooltip(note)).child(icon(note_icon, theme.icon.sm, note_ink)))
    }
}
