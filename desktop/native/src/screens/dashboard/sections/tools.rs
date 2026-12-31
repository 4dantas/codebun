use crate::screens::dashboard::IconFigure;
use crate::screens::dashboard::sections::rows::LabelStyle;
use super::super::*;
use super::super::model::ToolRow;

impl DashboardPainter<'_> {
    pub(in crate::screens::dashboard) fn tools_section(&self, data: &Dashboard) -> Div {
        let (theme, locale, tools) = (self.theme, self.locale, &data.tools);
        let failed_label = self.translate("Falhas", "Failed");
        let mut body = div().flex().flex_col().gap(px(12.)).child(
            div()
                .grid()
                .grid_cols(3)
                .gap(px(12.))
                .child(self.stat_card(StatCard::new(
                    "Wrench",
                    theme.muted,
                    self.translate("Execuções", "Executions"),
                    format_integer(tools.total as f64, locale),
                )))
                .child(self.stat_card(
                    StatCard::new("CircleAlert", theme.error, failed_label, format_integer(tools.failed as f64, locale))
                        .detail((tools.total > 0).then(|| {
                            format!("{} {}", format_percent(tools.failure_rate * 100.), self.translate("das execuções", "of executions"))
                        }))
                        .value_tone((tools.failed > 0).then_some(theme.error)),
                ))
                .child(self.stat_card(
                    StatCard::new("History", theme.accent, self.translate("Retenção", "Retention"), format!("{} d", tools.retention_days))
                        .hint(self.translate("Dias de histórico de ferramentas guardados", "Days of tool history kept")),
                )),
        );
        if tools.rows.is_empty() {
            body = body.child(self.note(self.translate("Nenhuma ferramenta neste período", "No tools in this period")));
        } else {
            let rows = tools.rows.iter().map(|tool| self.tool_row(tool));
            body = body.child(div().flex().flex_col().gap(px(8.)).children(rows));
        }
        let heading = SectionHeading {
            title: self.translate("Ferramentas", "Tools"),
            description: self.translate(
                "Ferramentas que os agentes chamaram e quantas chamadas falharam.",
                "Tools the agents called and how many calls failed.",
            ),
        };
        self.section(heading, tools.approximate, body)
    }

    fn tool_row(&self, row: &ToolRow) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let kind = self.tool_kind_label(&row.kind);
        let failed = (row.failed > 0).then(|| {
            let count = format_integer(row.failed as f64, locale);
            let id = format!("tool-{}-failed", row.kind);
            self.icon_figure(IconFigure {
                id,
                name: "CircleAlert",
                label: self.translate("Falhas", "Failed"),
                value: count,
                color: theme.error,
            })
            .text_color(theme.error)
        });
        let figures = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .whitespace_nowrap()
            .child(format_integer(row.count as f64, locale))
            .children(failed)
            .child(format_percent(row.share * 100.));
        let width = row.ratio.max(0.01);
        let failed_width = if row.failed > 0 { width * row.failed_ratio } else { 0. };
        self.breakdown_row(
            self.row_label(None, kind.to_owned(), LabelStyle { chip: None, approximate: row.approximate, mono: false }),
            figures,
            self.segmented_bar(6., [(width - failed_width, theme.info), (failed_width, theme.error)]),
        )
    }

    fn tool_kind_label(&self, kind: &str) -> &'static str {
        match kind {
            "run" => "Terminal",
            "read" => self.translate("Leitura", "Read"),
            "edit" => self.translate("Edição", "Edit"),
            "write" => self.translate("Escrita", "Write"),
            "search" => self.translate("Busca", "Search"),
            "list" => self.translate("Listagem", "List"),
            "web" => "Web",
            "delegate" => self.translate("Delegação", "Delegate"),
            _ => self.translate("Outros", "Other"),
        }
    }
}
