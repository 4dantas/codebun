use super::super::*;

fn trend_line(ratios: Vec<f32>, height: f32, day_count: usize, color: Hsla) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let slot = bounds.size.width / day_count as f32;
            let mut path = PathBuilder::stroke(px(1.5));
            for (index, ratio) in ratios.iter().enumerate() {
                let at = point(
                    bounds.origin.x + slot * (index as f32 + 0.5),
                    bounds.origin.y + px(height - 4. - (ratio * (height - 14.)).round()),
                );
                if index == 0 { path.move_to(at) } else { path.line_to(at) }
            }
            if let Ok(path) = path.build() {
                window.paint_path(path, color);
            }
        },
    )
    .absolute()
    .top_0()
    .left_0()
    .size_full()
}

impl DashboardPainter<'_> {
    pub(super) fn segmented_bar(&self, height: f32, segments: impl IntoIterator<Item = (f64, Hsla)>) -> Div {
        div()
            .w_full()
            .h(px(height))
            .flex()
            .rounded_full()
            .overflow_hidden()
            .bg(self.theme.raised)
            .children(
                segments
                    .into_iter()
                    .filter(|(share, _)| *share > 0.)
                    .map(|(share, color)| div().h_full().w(relative(share.min(1.) as f32)).bg(color)),
            )
    }

    pub(super) fn day_column_chart(
        &self,
        id: &'static str,
        height: f32,
        days: Vec<(String, Vec<(f32, Hsla)>)>,
        line: Option<Vec<f32>>,
    ) -> Div {
        let theme = self.theme;
        let (rule, accent, back) = (theme.line_subtle, theme.accent, theme.raised.opacity(0.45));
        let count = days.len().max(1);
        div()
            .relative()
            .w_full()
            .max_w(px(640. * height / (height - 1.)))
            .h(px(height))
            .flex()
            .border_b_1()
            .border_color(rule)
            .children(days.into_iter().enumerate().map(|(index, (title, stack))| {
                div().id((id, index)).flex_1().min_w_0().h_full().flex().justify_center().tooltip(tooltip(title)).child(
                    div()
                        .mt(px(4.))
                        .w(relative(0.68))
                        .min_w(px(2.))
                        .max_w(px(18.))
                        .h(px(height - 5.))
                        .flex()
                        .flex_col_reverse()
                        .overflow_hidden()
                        .rounded(px(2.))
                        .bg(back)
                        .children(
                            stack.into_iter().map(|(segment_height, color)| {
                                div().w_full().flex_shrink_0().h(px(segment_height)).rounded(px(1.)).bg(color)
                            }),
                        ),
                )
            }))
            .children(line.map(|ratios| trend_line(ratios, height, count, accent)))
    }

    pub(super) fn day_axis<'a>(&self, days: impl ExactSizeIterator<Item = &'a str> + Clone) -> Div {
        let count = days.len();
        let label = |index: usize| format_short_day(days.clone().nth(index).unwrap_or_default(), self.locale);
        self.mono_xs()
            .w_full()
            .flex()
            .justify_between()
            .child(label(0))
            .child(label(count / 2))
            .child(label(count.saturating_sub(1)))
    }
}
