use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;

use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::{Cell, Flags};
use alacritty_terminal::term::color::Colors;
use alacritty_terminal::term::{Config, Term, TermMode};
use alacritty_terminal::vte::ansi::{Color, CursorShape, NamedColor, Processor, Rgb};
use gpui_kit::{Hsla, rgb};

use crate::design::theme::Theme;

const SCROLLBACK_LINES: usize = 5000;

#[derive(Clone, Default)]
pub struct Replies(Rc<RefCell<Vec<String>>>);

impl EventListener for Replies {
    fn send_event(&self, event: Event) {
        if let Event::PtyWrite(text) = event {
            self.0.borrow_mut().push(text);
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Size {
    pub cols: usize,
    pub rows: usize,
}

impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.rows
    }
    fn screen_lines(&self) -> usize {
        self.rows
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Palette {
    pub ansi: [Hsla; 16],
    pub fg: Hsla,
    pub bg: Hsla,
    pub cursor: Hsla,
    pub cursor_text: Hsla,
    pub selection: Hsla,
}

const ANSI_THEME_TOKENS: [&str; 16] = [
    "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    "brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue",
    "brightMagenta", "brightCyan", "brightWhite",
];

impl Palette {
    pub fn new(theme: &Theme) -> Self {
        let color = |token, fallback| theme.terminal_color(token).unwrap_or(fallback);
        let fallbacks = [
            theme.line, theme.error, theme.success, theme.warning, theme.info, theme.reasoning, theme.info, theme.muted,
            theme.subtle, theme.error, theme.success, theme.warning, theme.info, theme.reasoning, theme.info, theme.fg,
        ];
        let background = color("background", theme.surface);
        Self {
            ansi: std::array::from_fn(|index| color(ANSI_THEME_TOKENS[index], fallbacks[index])),
            fg: color("foreground", theme.fg),
            bg: background,
            cursor: color("cursor", theme.accent),
            cursor_text: color("cursorAccent", background),
            selection: color("selectionBackground", theme.chrome_line),
        }
    }

    pub fn indexed_color(&self, index: u8) -> Hsla {
        match index {
            0..16 => self.ansi[index as usize],
            16..232 => {
                let cube_index = index - 16;
                let level = |channel_level: u8| if channel_level == 0 { 0 } else { 55 + 40 * channel_level as u32 };
                rgb(level(cube_index / 36) << 16 | level(cube_index / 6 % 6) << 8 | level(cube_index % 6)).into()
            }
            _ => {
                let channel_level = 8 + 10 * (index - 232) as u32;
                rgb(channel_level << 16 | channel_level << 8 | channel_level).into()
            }
        }
    }

    pub fn resolve_color(&self, color: Color, colors: &Colors) -> Hsla {
        let spec = |rgb: Rgb| Hsla::from(gpui_kit::rgb((rgb.r as u32) << 16 | (rgb.g as u32) << 8 | rgb.b as u32));
        match color {
            Color::Spec(rgb) => spec(rgb),
            Color::Indexed(index) => colors[index as usize].map_or_else(|| self.indexed_color(index), spec),
            Color::Named(name) => {
                if let Some(rgb) = colors[name] {
                    return spec(rgb);
                }
                let color_index = name as usize;
                match name {
                    _ if color_index < 16 => self.ansi[color_index],
                    NamedColor::Background => self.bg,
                    NamedColor::Cursor => self.cursor,
                    NamedColor::DimForeground => self.fg.opacity(0.5),
                    _ if (NamedColor::DimBlack as usize..=NamedColor::DimWhite as usize).contains(&color_index) => {
                        self.ansi[color_index - NamedColor::DimBlack as usize].opacity(0.5)
                    }
                    _ => self.fg,
                }
            }
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct Run {
    pub len: usize,
    pub fg: Hsla,
    pub bold: bool,
    pub italic: bool,
    pub underline: bool,
    pub strike: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Row {
    pub text: String,
    pub runs: Vec<Run>,
    pub backgrounds: Vec<(Range<usize>, Hsla)>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Caret {
    Block,
    Beam,
    Underline,
    Hollow,
}

pub struct Frame {
    pub rows: Vec<Row>,
    pub caret: Option<(usize, usize, Caret)>,
}

pub struct Emulator {
    term: Term<Replies>,
    parser: Processor,
    replies: Replies,
}

impl Emulator {
    pub fn new(size: Size) -> Self {
        let replies = Replies::default();
        let config = Config { scrolling_history: SCROLLBACK_LINES, ..Config::default() };
        Self { term: Term::new(config, &size, replies.clone()), parser: Processor::new(), replies }
    }

    pub fn feed(&mut self, bytes: &[u8]) {
        self.parser.advance(&mut self.term, bytes);
    }

    pub fn take_replies(&mut self) -> Vec<String> {
        std::mem::take(&mut *self.replies.0.borrow_mut())
    }

    pub fn size(&self) -> Size {
        Size { cols: self.term.columns(), rows: self.term.screen_lines() }
    }

    pub fn resize(&mut self, size: Size) -> bool {
        let size = Size { cols: size.cols.max(2), rows: size.rows.max(1) };
        if size == self.size() {
            return false;
        }
        self.term.resize(size);
        true
    }

    pub fn mode(&self) -> TermMode {
        *self.term.mode()
    }

    pub fn scroll(&mut self, lines: i32) {
        self.term.scroll_display(Scroll::Delta(lines));
    }

    pub fn scroll_to_bottom(&mut self) {
        self.term.scroll_display(Scroll::Bottom);
    }

    pub fn display_offset(&self) -> usize {
        self.term.grid().display_offset()
    }

    pub fn grid_point_at(&self, col: usize, row: usize) -> Point {
        let size = self.size();
        Point::new(
            Line(row.min(size.rows - 1) as i32 - self.display_offset() as i32),
            Column(col.min(size.cols - 1)),
        )
    }

    pub fn select(&mut self, point: Point, side: Side, clicks: usize) {
        let kind = match clicks {
            2 => SelectionType::Semantic,
            3.. => SelectionType::Lines,
            _ => SelectionType::Simple,
        };
        self.term.selection = Some(Selection::new(kind, point, side));
    }

    pub fn extend(&mut self, point: Point, side: Side) {
        if let Some(selection) = self.term.selection.as_mut() {
            selection.update(point, side);
        }
    }

    pub fn clear_selection(&mut self) {
        self.term.selection = None;
    }

    pub fn selected_text(&self) -> Option<String> {
        self.term.selection.as_ref().filter(|s| !s.is_empty())?;
        self.term.selection_to_string().filter(|text| !text.is_empty())
    }

    pub fn clear_keeping_cursor_line(&mut self) {
        let row = self.term.grid().cursor.point.line.0;
        if row > 0 {
            self.feed(format!("\x1b[{row}S\x1b[{row}A").as_bytes());
        }
        self.feed(b"\x1b7\x1b[2;1H\x1b[J\x1b8\x1b[3J");
    }

    pub fn link_at(&self, point: Point) -> Option<(Vec<(usize, Range<usize>)>, String)> {
        let grid = self.term.grid();
        let cols = self.term.columns();
        let wraps = |line: Line| grid[line][Column(cols - 1)].flags.contains(Flags::WRAPLINE);
        let mut first = point.line;
        while first > self.term.topmost_line() && wraps(first - 1) {
            first -= 1;
        }
        let mut last = point.line;
        while last < self.term.bottommost_line() && wraps(last) {
            last += 1;
        }
        let mut text = String::new();
        for line in first.0..=last.0 {
            let row = &grid[Line(line)];
            text.extend((0..cols).map(|col| {
                let cell = &row[Column(col)];
                if cell.flags.contains(Flags::WIDE_CHAR_SPACER) { '\0' } else { cell.c }
            }));
        }
        let hovered_index = (point.line.0 - first.0) as usize * cols + point.column.0;
        let (range, url) = crate::screens::terminal::links::find_links(&text).into_iter().find(|(range, _)| range.contains(&hovered_index))?;
        let offset = self.display_offset() as i32;
        let mut spans = Vec::new();
        let mut index = range.start;
        while index < range.end {
            let line = first.0 + (index / cols) as i32;
            let end = range.end.min((index / cols + 1) * cols);
            let row = line + offset;
            if (0..self.term.screen_lines() as i32).contains(&row) {
                spans.push((row as usize, index % cols..(end - 1) % cols + 1));
            }
            index = end;
        }
        Some((spans, url))
    }

    pub fn frame(&self, palette: &Palette, focused: bool) -> Frame {
        let content = self.term.renderable_content();
        let colors = content.colors;
        let selection = content.selection;
        let offset = content.display_offset as i32;
        let grid = self.term.grid();
        let size = self.size();
        let cursor = content.cursor;
        let cursor_row = cursor.point.line.0 + offset;
        let caret = visible_caret(
            cursor.shape,
            focused,
            CursorPosition { cursor_column: cursor.point.column.0, cursor_row, row_count: size.rows },
        );
        let block = caret.filter(|(_, _, shape)| *shape == Caret::Block).map(|(column, row, _)| (column, row));
        let rows = (0..size.rows)
            .map(|screen_row| {
                let line = Line(screen_row as i32 - offset);
                let mut row = Row::default();
                for column in 0..size.cols {
                    let cell = &grid[line][Column(column)];
                    let is_selected = selection.is_some_and(|span| span.contains(Point::new(line, Column(column))));
                    let (foreground, background) = cell_colors(cell, palette, colors);
                    let (foreground, background) = match () {
                        _ if block == Some((column, screen_row)) => (palette.cursor_text, palette.cursor),
                        _ if is_selected => (foreground, palette.selection),
                        _ => (foreground, background),
                    };
                    append_cell(&mut row, cell, column, CellColors { foreground, background, default_background: palette.bg });
                }
                row
            })
            .collect();
        Frame { rows, caret }
    }
}

struct CursorPosition {
    cursor_column: usize,
    cursor_row: i32,
    row_count: usize,
}

fn visible_caret(
    cursor_shape: CursorShape,
    focused: bool,
    CursorPosition { cursor_column, cursor_row, row_count }: CursorPosition,
) -> Option<(usize, usize, Caret)> {
    let shape = match cursor_shape {
        CursorShape::Hidden => None,
        _ if !focused => Some(Caret::Hollow),
        CursorShape::Beam => Some(Caret::Beam),
        CursorShape::Underline => Some(Caret::Underline),
        _ => Some(Caret::Block),
    };
    shape
        .filter(|_| (0..row_count as i32).contains(&cursor_row))
        .map(|shape| (cursor_column, cursor_row as usize, shape))
}

struct CellColors {
    foreground: Hsla,
    background: Hsla,
    default_background: Hsla,
}

fn append_cell(row: &mut Row, cell: &Cell, column: usize, CellColors { foreground, background, default_background }: CellColors) {
    if background != default_background {
        match row.backgrounds.last_mut() {
            Some((range, color)) if range.end == column && *color == background => range.end += 1,
            _ => row.backgrounds.push((column..column + 1, background)),
        }
    }
    let previous_text_length = row.text.len();
    if cell.flags.contains(Flags::WIDE_CHAR_SPACER) || cell.c == '\0' {
        row.text.push(' ');
    } else {
        row.text.push(cell.c);
        row.text.extend(cell.zerowidth().into_iter().flatten());
    }
    let run = Run {
        len: row.text.len() - previous_text_length,
        fg: foreground,
        bold: cell.flags.contains(Flags::BOLD),
        italic: cell.flags.contains(Flags::ITALIC),
        underline: cell.flags.intersects(Flags::ALL_UNDERLINES),
        strike: cell.flags.contains(Flags::STRIKEOUT),
    };
    match row.runs.last_mut() {
        Some(last) if Run { len: last.len, ..run.clone() } == *last => last.len += run.len,
        _ => row.runs.push(run),
    }
}

fn cell_colors(cell: &Cell, palette: &Palette, colors: &Colors) -> (Hsla, Hsla) {
    let fg = match cell.fg {
        Color::Named(name) if cell.flags.contains(Flags::BOLD) && (name as usize) < 8 => {
            palette.resolve_color(Color::Indexed(name as u8 + 8), colors)
        }
        color => palette.resolve_color(color, colors),
    };
    let fg = if cell.flags.contains(Flags::DIM) { fg.opacity(0.5) } else { fg };
    let bg = palette.resolve_color(cell.bg, colors);
    let (fg, bg) = if cell.flags.contains(Flags::INVERSE) { (bg, fg) } else { (fg, bg) };
    (if cell.flags.contains(Flags::HIDDEN) { bg } else { fg }, bg)
}

#[cfg(test)]
mod tests {
    use super::{Caret, Emulator, Palette, Size};
    use crate::design::theme::Theme;
    use alacritty_terminal::index::Side;
    use core::prelude::rust_2024::test;
    use gpui_kit::{Hsla, rgb};

    fn term(cols: usize, rows: usize, output: &str) -> Emulator {
        let mut emulator = Emulator::new(Size { cols, rows });
        emulator.feed(output.as_bytes());
        emulator
    }

    fn line(emulator: &Emulator, palette: &Palette, row: usize) -> String {
        emulator.frame(palette, true).rows[row].text.trim_end().to_owned()
    }

    #[test]
    fn the_palette_comes_from_the_theme() {
        let theme = Theme::default();
        let palette = Palette::new(&theme);
        assert_eq!(palette.ansi[1], theme.error);
        assert_eq!(palette.ansi[6], theme.info);
        assert_eq!(palette.ansi[15], theme.fg);
        assert_eq!(palette.indexed_color(16), Hsla::from(rgb(0x000000)));
        assert_eq!(palette.indexed_color(196), Hsla::from(rgb(0xff0000)));
        assert_eq!(palette.indexed_color(67), Hsla::from(rgb(0x5f87af)));
        assert_eq!(palette.indexed_color(232), Hsla::from(rgb(0x080808)));
        assert_eq!(palette.indexed_color(255), Hsla::from(rgb(0xeeeeee)));
    }

    #[test]
    fn terminal_theme_tokens_override_the_palette_and_keep_missing_defaults() {
        let definition: crate::design::theme::ThemeDefinition = serde_json::from_value(serde_json::json!({
            "id": "example",
            "scheme": "dark",
            "colors": {},
            "terminal": {
                "background": "#112233", "foreground": "#eeddcc",
                "cursor": "#aabbcc", "cursorAccent": "#221144",
                "selectionBackground": "#334455", "red": "#993344",
                "brightCyan": "#66eeee", "green": "invalid"
            },
        })).unwrap();
        let theme = definition.preview(&Theme::default());
        let palette = Palette::new(&theme);
        let color = |hex| Hsla::from(rgb(hex));
        assert_eq!(palette.bg, color(0x112233));
        assert_eq!(palette.fg, color(0xeeddcc));
        assert_eq!(palette.cursor, color(0xaabbcc));
        assert_eq!(palette.cursor_text, color(0x221144));
        assert_eq!(palette.selection, color(0x334455));
        assert_eq!(palette.indexed_color(1), color(0x993344));
        assert_eq!(palette.indexed_color(2), theme.success);
        assert_eq!(palette.indexed_color(14), color(0x66eeee));
    }

    #[test]
    fn output_lands_in_cells() {
        let theme = Theme::default();
        let palette = Palette::new(&theme);
        let emulator = term(10, 3, "ab\r\n\x1b[31mred\x1b[0m \x1b[1;32mB\x1b[0m\x1b[38;2;1;2;3mT\x1b[48;5;196mX");
        assert_eq!(line(&emulator, &palette, 0), "ab");
        let frame = emulator.frame(&palette, true);
        let row = &frame.rows[1];
        assert_eq!(row.text.trim_end(), "red BTX");
        assert_eq!((row.runs[0].len, row.runs[0].fg), (3, theme.error));
        let bold = row.runs.iter().find(|run| run.bold).unwrap();
        assert_eq!(bold.fg, palette.ansi[10]);
        assert!(row.runs.iter().any(|run| run.fg == Hsla::from(rgb(0x010203))));
        assert_eq!(row.backgrounds, vec![(6..7, Hsla::from(rgb(0xff0000))), (7..8, palette.cursor)]);
        assert_eq!(frame.caret, Some((7, 1, Caret::Block)));
        assert_eq!(emulator.frame(&palette, false).caret, Some((7, 1, Caret::Hollow)));
        let emulator = term(10, 3, "hello\x1b[1;2HE\x1b[K");
        assert_eq!(line(&emulator, &palette, 0), "hE");
        let emulator = term(4, 1, "\x1b[7mI\x1b[?25l");
        let frame = emulator.frame(&palette, true);
        assert_eq!(frame.rows[0].backgrounds, vec![(0..1, theme.fg)]);
        assert_eq!(frame.caret, None);
        let emulator = term(6, 1, "漢x");
        assert_eq!(emulator.frame(&palette, true).rows[0].text, "漢 x   ");
    }

    #[test]
    fn queries_get_replies_and_modes_are_tracked() {
        let mut emulator = term(10, 3, "\x1b[2;3H\x1b[6n\x1b[?1h\x1b[?2004h");
        assert_eq!(emulator.take_replies(), vec!["\x1b[2;3R".to_owned()]);
        assert!(emulator.take_replies().is_empty());
        use alacritty_terminal::term::TermMode;
        assert!(emulator.mode().contains(TermMode::APP_CURSOR | TermMode::BRACKETED_PASTE));
    }

    #[test]
    fn resize_and_scrollback() {
        let palette = Palette::new(&Theme::default());
        let mut emulator = term(10, 2, "1\r\n2\r\n3\r\n4");
        assert_eq!(line(&emulator, &palette, 0), "3");
        emulator.scroll(2);
        assert_eq!(line(&emulator, &palette, 0), "1");
        emulator.scroll_to_bottom();
        assert!(emulator.resize(Size { cols: 4, rows: 4 }));
        assert!(!emulator.resize(Size { cols: 4, rows: 4 }));
        assert_eq!(emulator.size(), Size { cols: 4, rows: 4 });
        assert_eq!((0..4).map(|r| line(&emulator, &palette, r)).collect::<Vec<_>>(), ["1", "2", "3", "4"]);
        let mut emulator = term(6, 2, "abcdef");
        emulator.resize(Size { cols: 3, rows: 2 });
        assert_eq!(line(&emulator, &palette, 0), "def");
        emulator.scroll(1);
        assert_eq!((0..2).map(|r| line(&emulator, &palette, r)).collect::<Vec<_>>(), ["abc", "def"]);
    }

    #[test]
    fn clearing_keeps_only_the_cursor_line() {
        let mut emulator = term(10, 3, "a\r\nb\r\nc\r\nd\r\n$ ls");
        emulator.clear_keeping_cursor_line();
        let theme = Theme::default();
        let palette = Palette::new(&theme);
        assert_eq!([0, 1, 2].map(|row| line(&emulator, &palette, row)), ["$ ls", "", ""]);
        emulator.scroll(10);
        assert_eq!(line(&emulator, &palette, 0), "$ ls");
    }

    #[test]
    fn selected_text_and_links_come_from_the_grid() {
        let mut emulator = term(12, 3, "x https://a.io/b y");
        let point_at = |column, row| emulator.grid_point_at(column, row);
        let (spans, url) = emulator.link_at(point_at(4, 0)).unwrap();
        assert_eq!(url, "https://a.io/b");
        assert_eq!(spans, vec![(0, 2..12), (1, 0..4)]);
        assert!(emulator.link_at(point_at(0, 0)).is_none());
        let (start, end) = (emulator.grid_point_at(2, 0), emulator.grid_point_at(5, 0));
        emulator.select(start, Side::Left, 1);
        emulator.extend(end, Side::Right);
        assert_eq!(emulator.selected_text().as_deref(), Some("http"));
        emulator.clear_selection();
        assert_eq!(emulator.selected_text(), None);
    }
}
