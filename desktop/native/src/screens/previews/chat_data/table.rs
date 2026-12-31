use crate::design::kit::SegmentOptions;
use crate::screens::previews::chat_data::chart::ChartColumn;
use std::cmp::Ordering;
use std::rc::Rc;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::table::{Column, ColumnSort, DataTable, TableDelegate, TableState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::{i18n::pick, key_badge::tooltip, kit, theme::Theme};

use super::chart::Bars;

const WIDTH_SAMPLE_ROWS: usize = 200;
const ESTIMATED_CHARACTER_WIDTH: f32 = 7.;
const COLUMN_PADDING: f32 = 44.;
const MIN_COLUMN_WIDTH: f32 = 100.;
const MAX_COLUMN_WIDTH: f32 = 360.;
const MAX_SAMPLED_CHARACTERS: usize = 46;
const COLUMN_MENU_HEIGHT: Pixels = px(232.);

struct Cell {
    text: SharedString,
    lowercase: String,
    number: Option<f64>,
}

fn parse_number(text: &str, locale: &str) -> Option<f64> {
    let text = text.trim();
    let (group, decimal) = crate::design::format::separators(locale);
    let integer = text.split_once(decimal).map_or(text, |(integer, _)| integer);
    let mut groups = integer.trim_start_matches(['-', '+']).split(group);
    let first = groups.next()?;
    let has_valid_leading_group = integer.contains(group)
        && (1..=3).contains(&first.len())
        && first != "0"
        && first.bytes().all(|digit| digit.is_ascii_digit());
    let grouped =
        has_valid_leading_group && groups.all(|part| part.len() == 3 && part.bytes().all(|digit| digit.is_ascii_digit()));
    let normalized = if grouped { format!("{}{}", integer.replace(group, ""), &text[integer.len()..]) } else { text.to_owned() };
    if !grouped && text.contains(group) && text.contains(decimal) {
        return None;
    }
    normalized.replace(decimal, ".").parse::<f64>().ok().filter(|number| number.is_finite())
}

impl Cell {
    fn from_text(text: String, locale: &str) -> Self {
        let number = parse_number(&text, locale);
        Self {
            lowercase: text.to_lowercase(),
            text: text.into(),
            number,
        }
    }
}

struct ChatColumn {
    title: SharedString,
    width: Pixels,
    is_numeric: bool,
}

#[derive(Default)]
struct ColumnProfile {
    has_number: bool,
    has_text: bool,
}

pub(super) struct TableRows {
    locale: String,
    columns: Vec<ChatColumn>,
    rows: Vec<Vec<Cell>>,
    query: String,
    ordered: Vec<usize>,
    visible: Vec<usize>,
    sort: Option<(usize, ColumnSort)>,
}

impl TableRows {
    pub(super) fn from_rows(mut rows: Vec<Vec<String>>, locale: &str) -> Self {
        let records = if rows.is_empty() {
            Vec::new()
        } else {
            rows.split_off(1)
        };
        let mut headers = rows.pop().unwrap_or_default();
        let column_count = records
            .iter()
            .map(Vec::len)
            .max()
            .unwrap_or(0)
            .max(headers.len());
        headers.resize(column_count, String::new());
        let rows: Vec<Vec<_>> = records
            .into_iter()
            .map(|row| row.into_iter().map(|text| Cell::from_text(text, locale)).collect())
            .collect();
        let profiles = profile_columns(&rows, column_count);
        let columns = headers
            .into_iter()
            .zip(profiles)
            .enumerate()
            .map(|(column, (header, profile))| {
                prepare_column(ColumnSummary { column, header, profile }, &rows, locale)
            })
            .collect();
        let ordered: Vec<_> = (0..rows.len()).collect();
        Self {
            locale: locale.to_owned(),
            columns,
            rows,
            query: String::new(),
            visible: ordered.clone(),
            ordered,
            sort: None,
        }
    }

    fn filter_rows(&mut self) {
        self.visible.clear();
        self.visible
            .extend(self.ordered.iter().copied().filter(|&row| {
                self.query.is_empty()
                    || self.rows[row]
                        .iter()
                        .any(|cell| cell.lowercase.contains(&self.query))
            }));
    }

    fn cycle_sort(&mut self, column: usize) {
        let direction = match self.sort.filter(|(sorted, _)| *sorted == column) {
            Some((_, ColumnSort::Ascending)) => ColumnSort::Descending,
            Some((_, ColumnSort::Descending)) => ColumnSort::Default,
            _ => ColumnSort::Ascending,
        };
        self.sort = (direction != ColumnSort::Default).then_some((column, direction));
        self.ordered.clear();
        self.ordered.extend(0..self.rows.len());
        if self.sort.is_some() {
            let is_numeric = self.columns[column].is_numeric;
            let rows = &self.rows;
            self.ordered.sort_by(|&left, &right| {
                compare_cells(
                    rows[left].get(column),
                    rows[right].get(column),
                    is_numeric,
                    direction,
                )
            });
        }
        self.filter_rows();
    }

    fn sort_label(&self, column: usize) -> String {
        let locale = &self.locale;
        let title = &self.columns[column].title;
        let action = match self.sort.filter(|(sorted, _)| *sorted == column) {
            Some((_, ColumnSort::Ascending)) => pick(
                locale,
                "Ordem crescente. Ordenar em ordem decrescente",
                "Ascending. Sort descending",
            ),
            Some((_, ColumnSort::Descending)) => pick(
                locale,
                "Ordem decrescente. Restaurar a ordem original",
                "Descending. Restore original order",
            ),
            _ => pick(locale, "Ordenar em ordem crescente", "Sort ascending"),
        };
        format!("{title} · {action}")
    }

    pub(super) fn chart_numbers(&self, column: usize) -> impl Iterator<Item = (usize, f64)> + '_ {
        self.visible
            .iter()
            .filter_map(move |&row| Some((row, self.rows[row].get(column)?.number?)))
    }

    pub(super) fn chart_value(&self, row: usize, column: usize) -> SharedString {
        self.rows[row][column].text.clone()
    }

    pub(super) fn chart_label(&self, row: usize, column: usize) -> SharedString {
        let label_column = usize::from(column == 0);
        self.rows[row]
            .get(label_column)
            .filter(|cell| !cell.text.trim().is_empty())
            .map_or_else(
                || format!("{} {}", pick(&self.locale, "Linha", "Row"), row + 1).into(),
                |cell| cell.text.clone(),
            )
    }
}

fn profile_columns(rows: &[Vec<Cell>], column_count: usize) -> Vec<ColumnProfile> {
    let mut profiles: Vec<_> = (0..column_count)
        .map(|_| ColumnProfile::default())
        .collect();
    for row in rows {
        for (cell, profile) in row.iter().zip(&mut profiles) {
            profile.has_number |= cell.number.is_some();
            profile.has_text |= cell.number.is_none() && !cell.text.trim().is_empty();
        }
    }
    profiles
}

struct ColumnSummary {
    column: usize,
    header: String,
    profile: ColumnProfile,
}

fn prepare_column(ColumnSummary { column, header, profile }: ColumnSummary, rows: &[Vec<Cell>], locale: &str) -> ChatColumn {
    let title: SharedString = if header.trim().is_empty() {
        format!("{} {}", pick(locale, "Coluna", "Column"), column + 1).into()
    } else {
        header.into()
    };
    let longest = rows
        .iter()
        .take(WIDTH_SAMPLE_ROWS)
        .filter_map(|row| row.get(column))
        .map(|cell| cell.text.as_ref())
        .chain([title.as_ref()])
        .map(|text| text.chars().take(MAX_SAMPLED_CHARACTERS).count())
        .max()
        .unwrap_or(0);
    let width = px(
        (longest as f32 * ESTIMATED_CHARACTER_WIDTH + COLUMN_PADDING)
            .clamp(MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH),
    );
    ChatColumn {
        title,
        width,
        is_numeric: profile.has_number && !profile.has_text,
    }
}

fn compare_cells(
    left: Option<&Cell>,
    right: Option<&Cell>,
    is_numeric: bool,
    direction: ColumnSort,
) -> Ordering {
    let left = left.filter(|cell| !cell.text.trim().is_empty());
    let right = right.filter(|cell| !cell.text.trim().is_empty());
    match (left, right) {
        (Some(left), Some(right)) => {
            let order = if is_numeric {
                left.number
                    .partial_cmp(&right.number)
                    .unwrap_or(Ordering::Equal)
            } else {
                left.lowercase.cmp(&right.lowercase)
            };
            if direction == ColumnSort::Descending {
                order.reverse()
            } else {
                order
            }
        }
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

impl TableDelegate for TableRows {
    fn columns_count(&self, _: &App) -> usize {
        self.columns.len()
    }

    fn rows_count(&self, _: &App) -> usize {
        self.visible.len()
    }

    fn column(&self, column: usize, _: &App) -> Column {
        let descriptor = &self.columns[column];
        Column::new(format!("chat-column-{column}"), descriptor.title.clone())
            .width(descriptor.width)
            .movable(false)
    }

    fn render_th(
        &mut self,
        column: usize,
        _: &mut Window,
        cx: &mut Context<TableState<Self>>,
    ) -> impl IntoElement {
        let theme = Theme::global(cx);
        let sort = self.sort.filter(|(sorted, _)| *sorted == column);
        let glyph = match sort {
            Some((_, ColumnSort::Ascending)) => "ArrowUp",
            Some((_, ColumnSort::Descending)) => "ArrowDown",
            _ => "ChevronsUpDown",
        };
        let label = self.sort_label(column);
        kit::focusable_choice(
            div().id(("chat-column-sort", column)),
            label.clone(),
            sort.is_some(),
            theme,
        )
        .w_full()
        .min_w_0()
        .flex()
        .items_center()
        .justify_between()
        .gap_1()
        .rounded(theme.radius_sm)
        .cursor_pointer()
        .tooltip(tooltip(label))
        .hover(|style| style.bg(theme.hover))
        .child(div().truncate().child(self.columns[column].title.clone()))
        .child(kit::icon(
            glyph,
            theme.icon.sm,
            if sort.is_some() {
                theme.fg
            } else {
                theme.muted
            },
        ))
        .on_click(cx.listener(move |table, _, _, cx| {
            cx.stop_propagation();
            table.clear_selection(cx);
            table.delegate_mut().cycle_sort(column);
            table.scroll_to_row(0, cx);
        }))
    }

    fn render_td(
        &mut self,
        row: usize,
        column: usize,
        _: &mut Window,
        cx: &mut Context<TableState<Self>>,
    ) -> impl IntoElement {
        let cell = self.cell_label(row, column, cx).unwrap_or_default();
        div()
            .id(("chat-cell", column))
            .truncate()
            .when(!cell.is_empty(), |element| {
                element.tooltip(tooltip(cell.clone()))
            })
            .child(cell)
    }

    fn cell_label(&self, row: usize, column: usize, _: &App) -> Option<SharedString> {
        self.rows[*self.visible.get(row)?]
            .get(column)
            .map(|cell| cell.text.clone())
    }

    fn render_empty(
        &mut self,
        _: &mut Window,
        cx: &mut Context<TableState<Self>>,
    ) -> impl IntoElement {
        let label = if self.rows.is_empty() {
            pick(&self.locale, "Nenhuma linha de dados", "No data rows")
        } else {
            pick(&self.locale, "Nenhuma linha encontrada", "No matching rows")
        };
        super::super::notice(label, Theme::global(cx))
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Table,
    Chart,
}

pub(super) struct TableView {
    locale: String,
    table: Entity<TableState<TableRows>>,
    filter: Entity<InputState>,
    chart_columns: Rc<[(usize, SharedString)]>,
    chart_column: Option<usize>,
    bars: Rc<Bars>,
    chart_scroll: UniformListScrollHandle,
    mode: Mode,
    _filter_subscription: Subscription,
}

impl TableView {
    pub(super) fn new(
        rows: Vec<Vec<String>>,
        locale: &str,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Self {
        let delegate = TableRows::from_rows(rows, locale);
        let chart_columns: Rc<[_]> = delegate
            .columns
            .iter()
            .enumerate()
            .filter(|(_, column)| column.is_numeric)
            .map(|(index, column)| (index, column.title.clone()))
            .collect();
        let chart_column = chart_columns.first().map(|(column, _)| *column);
        let table = cx.new(|cx| TableState::new(delegate, window, cx).col_movable(false));
        let prompt = pick(locale, "Filtrar linhas", "Filter rows");
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder(prompt));
        let subscription = cx.subscribe(&filter, |view, filter, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                view.apply_filter(&filter.read(cx).value(), cx);
            }
        });
        Self {
            locale: locale.to_owned(),
            table,
            filter,
            chart_columns,
            chart_column,
            bars: Rc::new(Bars::default()),
            chart_scroll: UniformListScrollHandle::new(),
            mode: Mode::Table,
            _filter_subscription: subscription,
        }
    }

    fn apply_filter(&mut self, query: &str, cx: &mut Context<Self>) {
        let query = super::normalize_query(query);
        self.table.update(cx, |table, cx| {
            let rows = table.delegate_mut();
            rows.query = query;
            rows.filter_rows();
            table.clear_selection(cx);
            table.scroll_to_row(0, cx);
        });
        if self.mode == Mode::Chart {
            self.refresh_chart(cx);
        }
        cx.notify();
    }

    fn refresh_chart(&mut self, cx: &App) {
        if let Some(column) = self.chart_column {
            self.bars = Rc::new(Bars::from_rows(self.table.read(cx).delegate(), column));
            self.chart_scroll.scroll_to_item(0, ScrollStrategy::Top);
        }
    }

    fn render_mode_switch(&self, theme: &Theme, cx: &Context<Self>) -> Div {
        let view = cx.entity().downgrade();
        let options = [
            (Mode::Table, pick(&self.locale, "Tabela", "Table")),
            (Mode::Chart, pick(&self.locale, "Gráfico", "Chart")),
        ];
        kit::segmented(
            SegmentOptions { id: "chat-data-mode", options: &options, selected: Some(self.mode) },
            theme,
            move |mode, _, cx| {
                let _ = view.update(cx, |view, cx| {
                    if view.mode != mode {
                        view.mode = mode;
                        if mode == Mode::Chart {
                            view.refresh_chart(cx);
                        }
                        cx.notify();
                    }
                });
            },
        )
    }

    fn render_chart_picker(&self, theme: &Theme, cx: &Context<Self>) -> impl IntoElement + use<> {
        let options = self.chart_columns.clone();
        let selected = self.chart_column;
        let view = cx.entity().downgrade();
        let title = pick(&self.locale, "Coluna do gráfico", "Chart column");
        let label = options
            .iter()
            .find(|(column, _)| Some(*column) == selected)
            .map(|(_, label)| label.clone())
            .unwrap_or_default();
        let accessibility_label = format!("{title} · {label}");
        div()
            .flex()
            .flex_col()
            .gap_1()
            .child(div().text_color(theme.muted).child(title))
            .child(
                kit::small_button("chat-chart-column", label)
                    .accessibility_label(accessibility_label)
                    .w_full()
                    .dropdown_caret(true)
                    .dropdown_menu(move |menu, _, _| {
                        options.iter().fold(
                            menu.scrollable(true).max_h(COLUMN_MENU_HEIGHT),
                            |menu, (column, label)| {
                                let (view, column) = (view.clone(), *column);
                                menu.item(
                                    PopupMenuItem::new(label.clone())
                                        .checked(Some(column) == selected)
                                        .on_click(move |_, _, cx| {
                                            let _ = view.update(cx, |view, cx| {
                                                view.chart_column = Some(column);
                                                view.refresh_chart(cx);
                                                cx.notify();
                                            });
                                        }),
                                )
                            },
                        )
                    }),
            )
    }

    fn render_chart(&self, theme: &Theme) -> impl IntoElement + use<> {
        let empty = pick(&self.locale, "Nenhum valor numérico nas linhas filtradas", "No numeric values in the filtered rows");
        let content = self.chart_column.filter(|_| !self.bars.is_empty()).map(|column| {
            super::chart::render_bars(
                self.bars.clone(),
                ChartColumn { column, table: self.table.clone(), scroll: &self.chart_scroll },
                theme,
            )
        });
        div()
            .flex_1()
            .min_h_0()
            .relative()
            .when_some(content, |panel, chart| panel.child(chart))
            .when(self.bars.is_empty(), |panel| {
                panel.child(super::super::notice(empty, theme))
            })
    }
}

impl Render for TableView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let prompt = pick(&self.locale, "Filtrar linhas", "Filter rows");
        let caption = pick(&self.locale, "Tabela de dados", "Data table");
        if self.table.read(cx).delegate().columns.is_empty() {
            return super::preview_surface(theme).child(super::super::notice(
                pick(&self.locale, "Nenhuma coluna", "No columns"),
                theme,
            ));
        }
        super::preview_surface(theme)
            .child(
                super::super::bar(theme)
                    .flex_col()
                    .items_start()
                    .child(
                        kit::search_input(&self.filter, theme)
                            .aria_label(prompt)
                            .w_full(),
                    )
                    .when(!self.chart_columns.is_empty(), |bar| {
                        bar.child(self.render_mode_switch(theme, cx))
                    })
                    .when(self.mode == Mode::Chart, |bar| {
                        bar.child(div().w_full().child(self.render_chart_picker(theme, cx)))
                    }),
            )
            .when(self.mode == Mode::Table, |view| {
                view.child(
                    div().flex_1().min_h_0().min_w_0().child(
                        DataTable::new(&self.table)
                            .accessibility_label(caption)
                            .stripe(true)
                            .bordered(false),
                    ),
                )
            })
            .when(self.mode == Mode::Chart, |view| {
                view.child(self.render_chart(theme))
            })
    }
}

#[cfg(test)]
mod tests {
    use super::TableRows;

    fn prepare_rows(rows: &[&[&str]]) -> TableRows {
        TableRows::from_rows(
            rows.iter()
                .map(|row| row.iter().map(|cell| (*cell).to_owned()).collect())
                .collect(),
            "pt",
        )
    }

    #[test]
    fn retains_ragged_rows_and_names_unnamed_columns() {
        let table = prepare_rows(&[&["Nome"], &["Árvore", "7", "extra"], &["peixe"]]);
        assert_eq!(table.rows.len(), 2);
        assert_eq!(table.columns[0].title.as_ref(), "Nome");
        assert_eq!(table.columns[2].title.as_ref(), "Coluna 3");
        assert!(table.columns[1].is_numeric);
        assert!(!table.columns[2].is_numeric);
        assert!(prepare_rows(&[]).columns.is_empty());
        assert!(prepare_rows(&[&["Cabeçalho"]]).visible.is_empty());
    }

    #[test]
    fn charts_and_sorts_portuguese_numbers_by_magnitude() {
        let mut table = TableRows::from_rows(["Valor", "12.500", "900", "1,5", "1.234,50", "0.125"]
            .into_iter().map(|cell| vec![cell.to_owned()]).collect(), "pt");
        table.cycle_sort(0);
        assert_eq!(table.visible, [4, 2, 1, 3, 0]);
        assert_eq!(table.chart_numbers(0).last(), Some((0, 12500.)));
    }

    #[test]
    fn combines_case_insensitive_filtering_with_stable_numeric_sort_and_chart_order() {
        let mut table = prepare_rows(&[
            &["Name", "Quantity"],
            &["Árvore", "12"],
            &["ÁRVORE", "-1"],
            &["Peixe", "100"],
            &["Árvore"],
            &["Árvore", "-1"],
            &["Árvore", "0"],
        ]);
        table.query = super::super::normalize_query("  ÁRVORE ");
        table.filter_rows();
        assert_eq!(table.visible, [0, 1, 3, 4, 5]);
        table.cycle_sort(1);
        assert_eq!(table.visible, [1, 4, 5, 0, 3]);
        assert_eq!(
            table.chart_numbers(1).collect::<Vec<_>>(),
            [(1, -1.), (4, -1.), (5, 0.), (0, 12.)]
        );
        table.cycle_sort(1);
        assert_eq!(table.visible, [0, 5, 1, 4, 3]);
        table.cycle_sort(1);
        assert_eq!(table.visible, [0, 1, 3, 4, 5]);
    }

    #[test]
    fn sorts_mixed_columns_as_text_and_excludes_nonfinite_columns_from_charts() {
        let mut table = prepare_rows(&[
            &["Mixed", "Quantity"],
            &["Zulu", "NaN"],
            &["alpha", "2"],
            &["42", "inf"],
        ]);
        assert!(!table.columns[0].is_numeric);
        assert!(!table.columns[1].is_numeric);
        table.cycle_sort(0);
        assert_eq!(table.visible, [2, 1, 0]);
        table.query = "absent".into();
        table.filter_rows();
        assert!(table.visible.is_empty());
    }
}
