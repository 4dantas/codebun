use crate::design::WindowScope;
use crate::design::kit::SegmentOptions;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::table::{Column, DataTable, TableDelegate, TableState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::Status;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::design::theme::Theme;

const COLUMN_WIDTH_SAMPLE_ROWS: usize = 200;
const ESTIMATED_CHARACTER_WIDTH: f32 = 7.;
const COLUMN_PADDING: f32 = 24.;
const MIN_COLUMN_WIDTH: f32 = 80.;
const MAX_COLUMN_WIDTH: f32 = 420.;
const MAX_BYTES: u64 = 20 * 1024 * 1024;

pub struct Sheet {
    pub name: String,
    pub header: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

pub fn read_delimited(path: &std::path::Path, separator: u8) -> Result<Vec<Sheet>, String> {
    let text = std::fs::read_to_string(path).map_err(|error| error.to_string())?;
    let (header, rows) = parse(&text, separator)?;
    Ok(vec![Sheet { name: String::new(), header, rows }])
}

pub fn parse(text: &str, separator: u8) -> Result<(Vec<String>, Vec<Vec<String>>), String> {
    let mut reader = csv::ReaderBuilder::new().delimiter(separator).has_headers(false).flexible(true).from_reader(text.as_bytes());
    let mut records = reader.records().map(|record| record.map(|fields| fields.iter().map(str::to_owned).collect::<Vec<_>>()));
    let header = records.next().transpose().map_err(|error| error.to_string())?.unwrap_or_default();
    let rows = records.collect::<Result<Vec<_>, _>>().map_err(|error| error.to_string())?;
    Ok((header, rows))
}

pub fn matching(rows: &[Vec<String>], query: &str) -> Vec<usize> {
    let normalized_query = query.trim().to_lowercase();
    (0..rows.len()).filter(|&row_index| normalized_query.is_empty() || rows[row_index].iter().any(|cell| cell.to_lowercase().contains(&normalized_query))).collect()
}

fn prepare_table_rows(mut header: Vec<String>, rows: Vec<Vec<String>>) -> (PreviewRows, Vec<Vec<String>>) {
    let columns = rows.iter().map(Vec::len).chain([header.len()]).max().unwrap_or(0);
    header.resize(columns, String::new());
    let column_widths = (0..columns)
        .map(|column| {
            let longest_cell_chars = rows.iter().take(COLUMN_WIDTH_SAMPLE_ROWS).chain([&header]).filter_map(|row| row.get(column)).map(|cell| cell.chars().count()).max().unwrap_or(0);
            (longest_cell_chars as f32 * ESTIMATED_CHARACTER_WIDTH + COLUMN_PADDING).clamp(MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH)
        })
        .collect();
    let delegate = PreviewRows {
        header: header.into_iter().map(SharedString::from).collect(),
        rows: rows.iter().map(|row| row.iter().map(|cell| SharedString::from(cell.clone())).collect()).collect(),
        visible_row_indices: (0..rows.len()).collect(),
        column_widths,
    };
    (delegate, rows)
}

struct PreviewRows {
    header: Vec<SharedString>,
    rows: Vec<Vec<SharedString>>,
    visible_row_indices: Vec<usize>,
    column_widths: Vec<f32>,
}

impl TableDelegate for PreviewRows {
    fn columns_count(&self, _: &App) -> usize {
        self.header.len()
    }

    fn rows_count(&self, _: &App) -> usize {
        self.visible_row_indices.len()
    }

    fn column(&self, index: usize, _: &App) -> Column {
        Column::new(format!("c{index}"), self.header[index].clone()).width(px(self.column_widths[index]))
    }

    fn render_td(&mut self, row: usize, column: usize, _: &mut Window, _: &mut Context<TableState<Self>>) -> impl IntoElement {
        let cell = self.visible_row_indices.get(row).and_then(|&row| self.rows[row].get(column)).cloned().unwrap_or_default();
        div().truncate().child(cell)
    }
}

struct SheetTable {
    name: SharedString,
    table: Entity<TableState<PreviewRows>>,
    original_rows: Vec<Vec<String>>,
    columns: usize,
}

type PreparedSheet = (SharedString, (PreviewRows, Vec<Vec<String>>));

pub struct TablePreview {
    locale: String,
    sheets: Vec<SheetTable>,
    active_sheet: usize,
    filter: Entity<InputState>,
    has_no_matches: bool,
    error: Option<String>,
    _filter_subscription: Subscription,
    _load_task: Option<Task<()>>,
}

impl TablePreview {
    pub fn new(
        path: std::path::PathBuf,
        read_sheets: impl FnOnce(&std::path::Path) -> Result<Vec<Sheet>, String> + Send + 'static,
        model: Entity<Model>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder(pick(&locale, "Filtrar linhas", "Filter rows")));
        let filter_subscription = cx.subscribe(&filter, |this, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.apply_filter(cx);
            }
        });
        let read = cx.background_spawn(async move {
            if std::fs::metadata(&path).map_err(|error| error.to_string())?.len() > MAX_BYTES {
                return Err("> 20 MB".to_owned());
            }
            let sheets = read_sheets(&path)?;
            Ok(sheets.into_iter().map(|sheet| (SharedString::from(sheet.name), prepare_table_rows(sheet.header, sheet.rows))).collect::<Vec<PreparedSheet>>())
        });
        let load_task = cx.spawn_in(window, async move |this, cx| {
            let result = read.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result {
                    Ok(prepared) => this.install_sheets(prepared, window, cx),
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            });
        });
        Self { locale, sheets: Vec::new(), active_sheet: 0, filter, has_no_matches: false, error: None, _filter_subscription: filter_subscription, _load_task: Some(load_task) }
    }

    fn install_sheets(&mut self, prepared: Vec<PreparedSheet>, window: &mut Window, cx: &mut Context<Self>) {
        self.sheets = prepared
            .into_iter()
            .map(|(name, (delegate, original_rows))| SheetTable { name, columns: delegate.header.len(), original_rows, table: cx.new(|cx| TableState::new(delegate, window, cx)) })
            .collect();
        self.apply_filter(cx);
    }

    fn apply_filter(&mut self, cx: &mut Context<Self>) {
        let Some(sheet) = self.sheets.get(self.active_sheet) else { return };
        let visible_row_indices = matching(&sheet.original_rows, &self.filter.read(cx).value());
        self.has_no_matches = visible_row_indices.is_empty() && !sheet.original_rows.is_empty();
        sheet.table.update(cx, |table, cx| {
            table.delegate_mut().visible_row_indices = visible_row_indices;
            table.refresh(cx);
        });
        cx.notify();
    }

    fn select_sheet(&mut self, index: usize, cx: &mut Context<Self>) {
        self.active_sheet = index;
        self.apply_filter(cx);
    }

    fn render_sheet_tabs(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let options: Vec<_> = self.sheets.iter().enumerate().map(|(index, sheet)| (index, sheet.name.clone())).collect();
        let view = cx.entity().downgrade();
        let tabs = kit::segmented(
            SegmentOptions { id: "sheet-tab", options: &options, selected: Some(self.active_sheet) },
            theme,
            move |index, _, cx| {
                let _ = view.update(cx, |this, cx| this.select_sheet(index, cx));
            },
        );
        div()
            .id("sheet-tabs")
            .flex_shrink_0()
            .flex()
            .px(px(12.))
            .py(px(6.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .overflow_x_scroll()
            .child(tabs)
    }
}

struct CountLabel<'a> {
    id: &'static str,
    icon_name: &'a str,
    count: usize,
    label: &'static str,
}

fn render_count(CountLabel { id, icon_name, count, label }: CountLabel<'_>, theme: &Theme) -> impl IntoElement {
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(4.))
        .font_family(theme.mono.clone())
        .tooltip(crate::design::key_badge::tooltip(label))
        .child(kit::icon(icon_name, theme.icon.sm, theme.muted))
        .child(count.to_string())
}

impl Render for TablePreview {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.locale.as_str();
        let active_sheet = self.sheets.get(self.active_sheet);
        let (rows, columns) = active_sheet.map_or((0, 0), |sheet| (sheet.original_rows.len(), sheet.columns));
        let table = active_sheet.map(|sheet| sheet.table.clone());
        let sheet_tabs = (self.sheets.len() > 1).then(|| self.render_sheet_tabs(&theme, cx));
        let header = super::bar(&theme)
            .child(kit::icon("Table", theme.icon.sm, theme.muted))
            .child(render_count(
                CountLabel { id: "table-rows", icon_name: "Rows3", count: rows, label: pick(locale, "Linhas", "Rows") },
                &theme,
            ))
            .child(render_count(
                CountLabel {
                    id: "table-columns",
                    icon_name: "Columns3",
                    count: columns,
                    label: pick(locale, "Colunas", "Columns"),
                },
                &theme,
            ))
            .child(div().flex_1())
            .child(div().w(px(240.)).child(kit::search_input(&self.filter, &theme)));
        div()
            .size_full()
            .flex()
            .flex_col()
            .text_size(theme.text_sm.size)
            .child(header)
            .when_some(self.error.clone(), |this, error| {
                this.child(Status::alert(pick(locale, "Não foi possível ler a tabela.", "Could not read the table."), &theme).child(error))
            })
            .when(self.has_no_matches, |this| {
                this.child(div().px(px(12.)).py(px(8.)).text_color(theme.muted).child(pick(locale, "Nenhuma linha encontrada", "No matching rows")))
            })
            .child(div().flex_1().min_h_0().when_some(table, |this, table| this.child(DataTable::new(&table).stripe(true).bordered(false))))
            .children(sheet_tabs)
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn prepares_ragged_rows_off_the_view() {
        let (table, original_rows) = super::prepare_table_rows(vec!["a".into()], vec![vec!["1".into(), "x".repeat(100)]]);
        assert_eq!((table.header.len(), table.column_widths.clone(), table.visible_row_indices, original_rows.len()), (2, vec![80., 420.], vec![0], 1));
    }

    use super::{matching, parse};

    const SAMPLE: &str = include_str!("../../../tests/fixtures/sample.csv");

    #[test]
    fn reads_quotes_and_ragged_rows() {
        let (header, rows) = parse(SAMPLE, b',').unwrap();
        assert_eq!(header, ["name", "qty", "note, quoted"]);
        assert_eq!(rows[0], ["apple", "3", "red, sweet"]);
        assert_eq!(rows[1][2], "say \"hi\"");
        assert_eq!(rows[2], ["cherry", "7", ""]);
        let (_, tabs) = parse("a\tb\n1\t2\t3\n", b'\t').unwrap();
        assert_eq!(tabs[0].len(), 3);
    }

    #[test]
    fn filters_any_cell_ignoring_case() {
        let (_, rows) = parse(SAMPLE, b',').unwrap();
        assert_eq!(matching(&rows, ""), vec![0, 1, 2]);
        assert_eq!(matching(&rows, " RED "), vec![0]);
        assert_eq!(matching(&rows, "12"), vec![1]);
        assert!(matching(&rows, "kiwi").is_empty());
    }
}
