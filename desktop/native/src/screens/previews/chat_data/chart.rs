use std::rc::Rc;

use gpui_kit::component::scroll::Scrollbar;
use gpui_kit::component::table::TableState;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::{key_badge::tooltip, theme::Theme};

use super::table::TableRows;

const ROW_GUTTER: Pixels = px(12.);
const ROW_PADDING: Pixels = px(6.);
const BAR_HEIGHT: Pixels = px(8.);
const AXIS_WIDTH: Pixels = px(1.);
const LABEL_GAP: Pixels = px(8.);

struct Bar {
    row: usize,
    start: f32,
    width: f32,
}

#[derive(Default)]
pub(super) struct Bars {
    zero: f32,
    points: Vec<Bar>,
}

impl Bars {
    pub(super) fn from_rows(rows: &TableRows, column: usize) -> Self {
        let (minimum, maximum) = rows
            .chart_numbers(column)
            .fold((0_f64, 0_f64), |(minimum, maximum), (_, number)| {
                (minimum.min(number), maximum.max(number))
            });
        let scale = minimum.abs().max(maximum);
        if scale == 0. {
            return Self {
                zero: 0.,
                points: rows
                    .chart_numbers(column)
                    .map(|(row, _)| Bar {
                        row,
                        start: 0.,
                        width: 0.,
                    })
                    .collect(),
            };
        }
        let span = maximum / scale - minimum / scale;
        let zero = (-minimum / scale / span) as f32;
        let points = rows
            .chart_numbers(column)
            .map(|(row, number)| {
                let end = ((number / scale - minimum / scale) / span) as f32;
                Bar {
                    row,
                    start: zero.min(end),
                    width: (end - zero).abs(),
                }
            })
            .collect();
        Self { zero, points }
    }

    pub(super) fn is_empty(&self) -> bool {
        self.points.is_empty()
    }
}

pub(crate) struct ChartColumn<'a> {
    pub(crate) column: usize,
    pub(crate) table: Entity<TableState<TableRows>>,
    pub(crate) scroll: &'a UniformListScrollHandle,
}

pub(super) fn render_bars(
    bars: Rc<Bars>,
    ChartColumn { column, table, scroll }: ChartColumn<'_>,
    theme: &Theme,
) -> Stateful<Div> {
    let points = uniform_list("chat-chart-bars", bars.points.len(), move |range, _, cx| {
        let theme = Theme::global(cx);
        let table = table.read(cx).delegate();
        range
            .map(|index| {
                let bar = &bars.points[index];
                render_bar(
                    bar,
                    BarLabel {
                        zero: bars.zero,
                        name: table.chart_label(bar.row, column),
                        number: table.chart_value(bar.row, column),
                    },
                    theme,
                )
            })
            .collect()
    })
    .track_scroll(scroll)
    .size_full();
    super::with_keyboard_scroll(
        div()
            .id("chat-chart")
            .role(Role::List)
            .relative()
            .size_full()
            .child(points)
            .child(Scrollbar::vertical(scroll)),
        scroll,
        theme,
    )
}

struct BarLabel {
    zero: f32,
    name: SharedString,
    number: SharedString,
}

fn render_bar(bar: &Bar, BarLabel { zero, name, number }: BarLabel, theme: &Theme) -> Stateful<Div> {
    let label = format!("{name} · {number}");
    div()
        .id(("chat-chart-bar", bar.row))
        .role(Role::ListItem)
        .aria_label(label.clone())
        .tooltip(tooltip(label))
        .h(theme.control.lg + theme.text_sm.line)
        .w_full()
        .flex()
        .flex_col()
        .justify_center()
        .gap_1()
        .px(ROW_GUTTER)
        .py(ROW_PADDING)
        .border_b_1()
        .border_color(theme.line_subtle)
        .child(
            div()
                .flex()
                .items_center()
                .justify_between()
                .gap(LABEL_GAP)
                .child(div().min_w_0().truncate().child(name))
                .child(
                    div()
                        .max_w(relative(0.5))
                        .truncate()
                        .font_family(theme.mono.clone())
                        .child(number),
                ),
        )
        .child(
            div()
                .h(BAR_HEIGHT)
                .relative()
                .w_full()
                .rounded(theme.radius_pill)
                .bg(theme.hover)
                .when(bar.width > 0., |track| {
                    track.child(
                        div()
                            .absolute()
                            .left(relative(bar.start))
                            .h_full()
                            .w(relative(bar.width))
                            .rounded(theme.radius_pill)
                            .bg(theme.accent),
                    )
                })
                .child(
                    div()
                        .absolute()
                        .left(relative(zero))
                        .when(zero == 1., |axis| axis.ml(-AXIS_WIDTH))
                        .h_full()
                        .w(AXIS_WIDTH)
                        .bg(theme.muted),
                ),
        )
}

#[cfg(test)]
mod tests {
    use super::{Bars, TableRows};

    #[test]
    fn aligns_signed_bars_on_one_axis_and_ignores_missing_values() {
        let rows = TableRows::from_rows(
            ["amount", "-1e308", "1e308", "", "0"]
                .into_iter()
                .map(|cell| vec![cell.to_owned()])
                .collect(),
            "en",
        );
        let bars = Bars::from_rows(&rows, 0);
        assert_eq!(bars.zero, 0.5);
        assert_eq!(
            bars.points
                .iter()
                .map(|bar| (bar.row, bar.start, bar.width))
                .collect::<Vec<_>>(),
            [(0, 0., 0.5), (1, 0.5, 0.5), (3, 0.5, 0.)]
        );
    }

    #[test]
    fn keeps_zero_values_visible_without_dividing_by_zero() {
        let rows = TableRows::from_rows(vec![vec!["count".into()], vec!["0".into()]], "en");
        let bars = Bars::from_rows(&rows, 0);
        assert_eq!((bars.zero, bars.points[0].width), (0., 0.));
    }
}
