use crate::screens::dashboard::IconFigure;
use crate::screens::dashboard::sections::rows::LabelStyle;
use super::super::*;
use super::super::model::{ModelRow, Models};

impl DashboardPainter<'_> {
    pub(in crate::screens::dashboard) fn models_section(&self, dashboard: &Dashboard) -> Div {
        let models = &dashboard.models;
        let mut body = div().flex().flex_col().gap(px(12.)).child(self.model_stats(models));
        if models.rows.is_empty() {
            body = body.child(self.note(self.translate("Nenhuma sessão neste período", "No sessions in this period")));
        } else {
            let rows = models.rows.iter().take(10).enumerate().map(|(index, model_row)| self.model_row(index, model_row));
            body = body.child(div().flex().flex_col().gap(px(8.)).children(rows));
        }
        let heading = SectionHeading {
            title: self.translate("Modelos e esforços", "Models and efforts"),
            description: self.translate(
                "Quais combinações de modelo e esforço abriram mais sessões.",
                "Which model and effort pairs opened the most sessions.",
            ),
        };
        self.section(heading, models.approximate, body)
    }

    fn model_stats(&self, models: &Models) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let top = models
            .rows
            .first()
            .map_or_else(|| "—".to_owned(), |top| format!("{} · {}", self.model_option_label(top.model.as_deref()), self.model_option_label(top.effort.as_deref())));
        div()
            .grid()
            .grid_cols(3)
            .gap(px(12.))
            .child(self.stat_card(StatCard::new(
                "MessagesSquare",
                theme.accent,
                self.translate("Sessões", "Sessions"),
                format_integer(models.total_sessions as f64, locale),
            )))
            .child(self.stat_card(
                StatCard::new("Layers", theme.muted, self.translate("Combinações", "Pairs"), format_integer(models.rows.len() as f64, locale))
                    .hint(self.translate("Combinações de modelo e esforço", "Model and effort pairs")),
            ))
            .child(self.stat_card(
                StatCard::new("Star", theme.muted, self.translate("Mais usado", "Most used"), top.clone())
                    .hint(format!("{}: {top}", self.translate("Mais usado", "Most used"))),
            ))
    }

    fn model_option_label<'a>(&self, selected_option: Option<&'a str>) -> &'a str {
        selected_option.unwrap_or_else(|| self.translate("padrão", "default"))
    }

    fn model_row(&self, index: usize, row: &ModelRow) -> Div {
        let (theme, locale) = (self.theme, self.locale);
        let sessions = format!("{} · {}", format_integer(row.sessions as f64, locale), format_percent(row.share * 100.));
        let label = self.translate("Sessões", "Sessions");
        let id = format!("model-{index}-sessions");
        let mut figures = div().flex().items_center().gap(px(12.)).child(self.icon_figure(IconFigure {
            id,
            name: "MessagesSquare",
            label,
            value: sessions,
            color: theme.subtle,
        }));
        if row.total_tokens > 0. {
            let id = format!("model-{index}-tokens");
            let tokens = compact_through_trillions(row.total_tokens, locale);
            figures = figures.child(self.icon_figure(IconFigure {
                id,
                name: "Hash",
                label: "Tokens",
                value: tokens,
                color: theme.subtle,
            }));
        }
        self.breakdown_row(
            self.row_label(
                Some(&row.engine),
                self.model_option_label(row.model.as_deref()).to_owned(),
                LabelStyle {
                    chip: Some(self.model_option_label(row.effort.as_deref()).to_owned()),
                    approximate: row.approximate,
                    mono: true,
                },
            ),
            figures,
            self.segmented_bar(6., [(row.ratio.max(0.01), engine_color(&row.engine, theme))]),
        )
    }
}
