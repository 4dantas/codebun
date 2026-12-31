use super::super::*;

pub(crate) struct LabelStyle {
    pub(crate) chip: Option<String>,
    pub(crate) approximate: bool,
    pub(crate) mono: bool,
}

impl DashboardPainter<'_> {
    pub(super) fn row_label(
        &self,
        engine: Option<&str>,
        text: String,
        LabelStyle { chip, approximate, mono }: LabelStyle,
    ) -> Div {
        let theme = self.theme;
        div()
            .flex_1()
            .min_w_0()
            .flex()
            .items_center()
            .gap(px(8.))
            .children(engine.map(|engine| engine_mark(engine, f32::from(theme.icon.sm), theme)))
            .child(
                div()
                    .truncate()
                    .when(mono, |this| this.font_family(theme.mono.clone()))
                    .text_color(theme.fg)
                    .child(text),
            )
            .children(chip.map(|chip| badge(chip, theme.muted, theme)))
            .children(approximate.then(|| self.mono_xs().child("~")))
    }

    pub(super) fn breakdown_row(&self, name: Div, figures: impl IntoElement, bar: Div) -> Div {
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.))
                    .text_step(self.theme.text_sm)
                    .child(name)
                    .child(self.mono_xs().flex_shrink_0().text_color(self.theme.muted).child(figures)),
            )
            .child(bar)
    }
}
