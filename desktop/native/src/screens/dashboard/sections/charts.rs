use super::super::*;

const CHART_CONTENT_MAX_WIDTH: f32 = 640.;
const CHART_BOTTOM_BORDER_WIDTH: f32 = 1.;
const CHART_COLUMN_TOP_GAP: f32 = 4.;
const CHART_COLUMN_MAX_WIDTH: Pixels = px(18.);
const COST_POINT_SIZE: f32 = 3.;

fn chart_max_width(height: f32) -> Pixels {
    px(CHART_CONTENT_MAX_WIDTH * height / (height - CHART_BOTTOM_BORDER_WIDTH))
}

fn slot_center(index: usize, count: usize) -> f32 {
    (index as f32 + 0.5) / count as f32
}

#[derive(Debug, PartialEq)]
enum DayLabelAlignment {
    Left,
    Center,
    Right,
}

fn day_label_anchor(index: usize, count: usize) -> (f32, DayLabelAlignment) {
    match index {
        0 if count > 1 => (0., DayLabelAlignment::Left),
        last if last > 0 && last == count - 1 => (1., DayLabelAlignment::Right),
        _ => (slot_center(index, count), DayLabelAlignment::Center),
    }
}

fn trend_line(ratios: Vec<Option<f32>>, height: f32, day_count: usize, color: Hsla) -> impl IntoElement {
    canvas(
        |_, _, _| (),
        move |bounds, _, window, _| {
            let mut path = PathBuilder::stroke(px(1.5));
            let mut has_previous = false;
            for (index, ratio) in ratios.iter().enumerate() {
                let Some(ratio) = ratio else {
                    has_previous = false;
                    continue;
                };
                let at = point(
                    bounds.origin.x + bounds.size.width * slot_center(index, day_count),
                    bounds.origin.y + px(height - 4. - (ratio * (height - 14.)).round()),
                );
                if has_previous { path.line_to(at) } else { path.move_to(at) }
                has_previous = true;
                let radius = px(COST_POINT_SIZE / 2.);
                let dot = Bounds::new(at - point(radius, radius), size(px(COST_POINT_SIZE), px(COST_POINT_SIZE)));
                window.paint_quad(fill(dot, color).corner_radii(radius));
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
            .rounded(self.theme.radius_pill)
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
        line: Option<Vec<Option<f32>>>,
    ) -> Div {
        let theme = self.theme;
        let (rule, accent, back) = (theme.line_subtle, theme.accent, theme.raised);
        let count = days.len().max(1);
        div()
            .relative()
            .w_full()
            .max_w(chart_max_width(height))
            .h(px(height))
            .flex()
            .border_b_1()
            .border_color(rule)
            .children(days.into_iter().enumerate().map(|(index, (title, stack))| {
                div().id((id, index)).flex_1().min_w_0().h_full().flex().justify_center().tooltip(tooltip(title)).child(
                    div()
                        .mt(px(CHART_COLUMN_TOP_GAP))
                        .w(relative(0.68))
                        .min_w(px(2.))
                        .max_w(CHART_COLUMN_MAX_WIDTH)
                        .h(px(height - CHART_COLUMN_TOP_GAP - CHART_BOTTOM_BORDER_WIDTH))
                        .flex()
                        .flex_col_reverse()
                        .overflow_hidden()
                        .rounded(theme.radius_sm)
                        .bg(back)
                        .children(
                            stack.into_iter().map(|(segment_height, color)| {
                                div().w_full().flex_shrink_0().h(px(segment_height)).bg(color)
                            }),
                        ),
                )
            }))
            .children(line.map(|ratios| trend_line(ratios, height, count, accent)))
    }

    pub(super) fn day_axis<'a>(&self, height: f32, days: impl ExactSizeIterator<Item = &'a str> + Clone) -> Div {
        let count = days.len();
        let last = count.saturating_sub(1);
        self.mono_xs()
            .w_full()
            .max_w(chart_max_width(height))
            .relative()
            .h(self.theme.text_xs.line)
            .children(days.enumerate().filter(|(index, _)| *index == 0 || *index == count / 2 || *index == last).map(|(index, day)| {
                let (offset, alignment) = day_label_anchor(index, count);
                div().absolute().left(relative(offset)).w_0().flex()
                    .map(|label| match alignment {
                        DayLabelAlignment::Left => label.justify_start(),
                        DayLabelAlignment::Center => label.justify_center(),
                        DayLabelAlignment::Right => label.justify_end(),
                    })
                    .child(div().flex_shrink_0().whitespace_nowrap().child(format_short_day(day, self.locale)))
            }))
    }
}

#[cfg(test)]
mod tests {
    use super::{DayLabelAlignment, day_label_anchor, slot_center};

    #[test]
    fn dates_at_the_edges_extend_inward() {
        assert_eq!(day_label_anchor(0, 90), (0., DayLabelAlignment::Left));
        assert_eq!(day_label_anchor(45, 90), (slot_center(45, 90), DayLabelAlignment::Center));
        assert_eq!(day_label_anchor(89, 90), (1., DayLabelAlignment::Right));
        assert_eq!(day_label_anchor(0, 1), (0.5, DayLabelAlignment::Center));
    }

    #[test]
    fn date_labels_and_cost_points_share_the_centers_of_the_day_columns() {
        assert_eq!(slot_center(0, 1), 0.5);
        assert_eq!(slot_center(0, 90), 0.5 / 90.);
        assert_eq!(slot_center(45, 90), 45.5 / 90.);
        assert_eq!(slot_center(89, 90), 89.5 / 90.);
    }
}
