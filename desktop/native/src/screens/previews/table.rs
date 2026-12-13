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

pub struct TablePreview {
    locale: String,
    table: Option<Entity<TableState<PreviewRows>>>,
    filter: Entity<InputState>,
    size: (usize, usize),
    original_rows: Vec<Vec<String>>,
    has_no_matches: bool,
    error: Option<String>,
    _filter_subscription: Subscription,
    _load_task: Option<Task<()>>,
}

impl TablePreview {
    pub fn new(path: std::path::PathBuf, separator: u8, model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let filter = cx.new(|cx| InputState::new(window, cx).placeholder(pick(&locale, "Filtrar linhas", "Filter rows")));
        let filter_subscription = cx.subscribe(&filter, |this, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                let visible_row_indices = matching(&this.original_rows, &input.read(cx).value());
                this.has_no_matches = visible_row_indices.is_empty() && !this.original_rows.is_empty();
                if let Some(table) = &this.table {
                    table.update(cx, |table, cx| {
                        table.delegate_mut().visible_row_indices = visible_row_indices;
                        table.refresh(cx);
                    });
                }
                cx.notify();
            }
        });
        let read = cx.background_spawn(async move {
            if std::fs::metadata(&path).map_err(|error| error.to_string())?.len() > MAX_BYTES {
                return Err("> 20 MB".to_owned());
            }
            let text = std::fs::read_to_string(&path).map_err(|error| error.to_string())?;
            parse(&text, separator).map(|(header, rows)| prepare_table_rows(header, rows))
        });
        let load_task = cx.spawn_in(window, async move |this, cx| {
            let result = read.await;
            let _ = this.update_in(cx, |this, window, cx| {
                match result {
                    Ok(ready) => this.install_table(ready, window, cx),
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            });
        });
        Self { locale, table: None, filter, size: (0, 0), original_rows: Vec::new(), has_no_matches: false, error: None, _filter_subscription: filter_subscription, _load_task: Some(load_task) }
    }

    fn install_table(&mut self, (delegate, original_rows): (PreviewRows, Vec<Vec<String>>), window: &mut Window, cx: &mut Context<Self>) {
        self.size = (original_rows.len(), delegate.header.len());
        self.original_rows = original_rows;
        self.table = Some(cx.new(|cx| TableState::new(delegate, window, cx)));
    }
}

fn render_count(id: &'static str, icon_name: &str, count: usize, label: &'static str, theme: &Theme) -> impl IntoElement {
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
        let (rows, columns) = self.size;
        let header = super::bar(&theme)
            .child(kit::icon("Table", theme.icon.sm, theme.muted))
            .child(render_count("table-rows", "Rows3", rows, pick(locale, "Linhas", "Rows"), &theme))
            .child(render_count("table-columns", "Columns3", columns, pick(locale, "Colunas", "Columns"), &theme))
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
            .child(div().flex_1().min_h_0().when_some(self.table.as_ref(), |this, table| this.child(DataTable::new(table).stripe(true).bordered(false))))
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
