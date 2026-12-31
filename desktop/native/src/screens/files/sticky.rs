use crate::design::WindowScope;
use gpui_kit::component::input::{EditorState, RopeExt as _};
use gpui_kit::*;

use super::editor::FileTab;
use super::symbols::{self, Kind, Symbol};
use crate::design::kit;
use crate::design::theme::Theme;

const MAX_PINNED_HEADERS: usize = 3;
const GUTTER_WIDTH_AFTER_LINE_NUMBER: f32 = 24.;
const SCROLLBAR_CLEARANCE: f32 = 14.;

pub fn enclosing(symbols: &[Symbol], line: u32) -> Vec<Symbol> {
    symbols.iter().filter(|symbol| symbol.line <= line && line <= symbol.end).cloned().collect()
}

pub fn pinned_headers(symbols: &[Symbol], first: u32) -> Vec<Symbol> {
    let mut scopes: Vec<Symbol> = Vec::new();
    for symbol in symbols {
        if scopes.len() == MAX_PINNED_HEADERS {
            break;
        }
        let covered = first + scopes.len() as u32;
        if symbol.line < covered && covered <= symbol.end && scopes.last().is_none_or(|last| symbol.line > last.line) {
            scopes.push(symbol.clone());
        }
    }
    scopes
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Geometry {
    first: u32,
    top: Pixels,
    left: Pixels,
    width: Pixels,
    gutter: Pixels,
    scroll_x: Pixels,
    line: Pixels,
}

#[derive(Default)]
pub struct Sticky {
    geometry: Geometry,
    lines: Vec<(Symbol, SharedString)>,
    pub path: Vec<Symbol>,
}

impl Sticky {
    pub fn caret(&mut self, symbols: &[Symbol], editor: &Entity<EditorState>, cx: &App) -> bool {
        let path = enclosing(symbols, editor.read(cx).cursor_position().line + 1);
        let changed = path != self.path;
        self.path = path;
        changed
    }

    pub fn pick(&mut self, symbols: &[Symbol], editor: &Entity<EditorState>, tab_width: usize, cx: &App) -> bool {
        let text = editor.read(cx).text();
        let lines: Vec<(Symbol, SharedString)> = pinned_headers(symbols, self.geometry.first.max(1))
            .into_iter()
            .filter(|symbol| (symbol.line as usize) <= text.lines_len())
            .map(|symbol| {
                let line = text.slice_line(symbol.line as usize - 1).to_string();
                let line = line.trim_end().replace('\t', &" ".repeat(tab_width));
                (symbol, line.into())
            })
            .collect();
        let changed = lines != self.lines;
        self.lines = lines;
        changed
    }

    pub fn set_geometry(&mut self, geometry: Geometry) -> bool {
        let changed = geometry != self.geometry;
        self.geometry = geometry;
        changed
    }

    pub fn overlay(&self, theme: &Theme, cx: &mut Context<FileTab>) -> Option<impl IntoElement + use<>> {
        let geometry = self.geometry;
        if self.lines.is_empty() || geometry.line <= px(0.) {
            return None;
        }
        let rows = self.lines.iter().enumerate().map(|(index, (symbol, line))| {
            let (number, column) = (symbol.line, symbol.column);
            div()
                .id(("sticky", index))
                .role(Role::Button)
                .aria_label(line.clone())
                .flex()
                .h(geometry.line)
                .cursor_pointer()
                .hover(|style| style.bg(theme.hover))
                .on_click(cx.listener(move |tab, _, window, cx| {
                    tab.go_to(number, column, window, cx);
                    tab.focus(window, cx);
                }))
                .child(
                    div()
                        .flex_shrink_0()
                        .w(geometry.gutter)
                        .pr(px(GUTTER_WIDTH_AFTER_LINE_NUMBER))
                        .text_right()
                        .text_color(theme.subtle)
                        .child(number.to_string()),
                )
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .overflow_hidden()
                        .child(div().relative().left(geometry.scroll_x).whitespace_nowrap().child(line.clone())),
                )
        });
        Some(
            div()
                .absolute()
                .top(geometry.top)
                .left(geometry.left)
                .w((geometry.width - px(SCROLLBAR_CLEARANCE)).max(px(0.)))
                .block_mouse_except_scroll()
                .bg(theme.app)
                .border_b_1()
                .border_color(theme.line_subtle)
                .font_family(theme.mono.clone())
                .text_size(theme.text_code.size)
                .line_height(geometry.line)
                .children(rows),
        )
    }
}

pub fn probe(editor: Entity<EditorState>, tab: WeakEntity<FileTab>) -> impl IntoElement {
    canvas(
        |_, _, _| {},
        move |bounds, _, _, cx| {
            let editor_state = editor.read(cx);
            let (Some(rows), Some(line)) = (editor_state.visible_row_range(), editor_state.line_height()) else { return };
            let input = editor_state.input_bounds();
            let start = editor_state.text().line_start_offset(rows.start);
            let scroll_x = editor_state.scroll_offset().x;
            let Some(first_row_bounds) = editor_state.range_to_bounds(&(start..start)) else { return };
            let geometry = Geometry {
                first: rows.start as u32 + 1,
                top: input.top() - bounds.top(),
                left: input.left() - bounds.left(),
                width: input.size.width,
                gutter: (first_row_bounds.left() - input.left() - scroll_x).max(px(0.)),
                scroll_x,
                line,
            };
            let tab = tab.clone();
            cx.defer(move |cx| {
                tab.update(cx, |tab, cx| tab.painted(geometry, cx)).ok();
            });
        },
    )
    .absolute()
    .size_full()
}

pub fn crumbs(path: &[Symbol], theme: &Theme, cx: &mut Context<FileTab>) -> Vec<AnyElement> {
    path.iter()
        .enumerate()
        .flat_map(|(index, symbol)| {
            let line = symbol.line;
            let icon = if symbol.kind == Kind::Section { "Hash" } else { "Code2" };
            [
                div().flex_shrink_0().px(px(2.)).text_color(theme.disabled).child("›").into_any_element(),
                div()
                    .id(("crumb-symbol", index))
                    .role(Role::Button)
                    .aria_label(symbol.name.clone())
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(4.))
                    .px(px(2.))
                    .rounded(theme.radius_sm)
                    .cursor_pointer()
                    .hover(|style| style.bg(theme.hover))
                    .on_click(cx.listener(move |tab, _, window, cx| {
                        let ui_locale = tab.ui_locale(cx);
                        symbols::go_to_symbol_at(cx.entity(), Some(line), ui_locale, WindowScope { window, cx });
                    }))
                    .child(kit::icon(icon, theme.icon.xs, theme.subtle))
                    .child(symbol.name.clone())
                    .into_any_element(),
            ]
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::super::symbols::symbols;
    use super::{enclosing, pinned_headers};

    fn symbol_names(found: Vec<super::Symbol>) -> Vec<String> {
        found.into_iter().map(|symbol| symbol.name).collect()
    }

    #[test]
    fn headers_of_the_scopes_around_the_top_line() {
        let text = "impl S {\n    fn a() {\n        x();\n        y();\n    }\n    fn b() {\n        z();\n        w();\n    }\n}\nfn c() {}\n";
        let found = symbols("rust", text);
        assert!(pinned_headers(&found, 1).is_empty());
        assert_eq!(symbol_names(pinned_headers(&found, 2)), ["S", "a"]);
        assert_eq!(symbol_names(pinned_headers(&found, 3)), ["S", "a"]);
        assert_eq!(symbol_names(pinned_headers(&found, 4)), ["S", "a"]);
        assert_eq!(symbol_names(pinned_headers(&found, 5)), ["S"]);
        assert_eq!(symbol_names(pinned_headers(&found, 7)), ["S", "b"]);
        assert!(pinned_headers(&found, 11).is_empty());
        assert_eq!(symbol_names(enclosing(&found, 8)), ["S", "b"]);
        assert!(enclosing(&[], 8).is_empty());
    }

    #[test]
    fn no_more_than_three_and_headings_reach_the_next() {
        let text = "mod a {\n mod b {\n  mod c {\n   mod d {\n    fn e() {\n\n\n\n    }\n   }\n  }\n }\n}\n";
        assert_eq!(symbol_names(pinned_headers(&symbols("rust", text), 7)), ["a", "b", "c"]);
        let found = symbols("markdown", "# One\n\n## Two\ntext\n\n# Three\nmore\n");
        assert_eq!(symbol_names(enclosing(&found, 4)), ["One", "Two"]);
        assert_eq!(symbol_names(enclosing(&found, 7)), ["Three"]);
    }
}
