use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{InputEvent, InputState, MoveDown, MoveUp};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use tree_sitter::Node;

use super::editor::FileTab;
use super::text;
use super::ui::frame;
use crate::design::kit;
use crate::design::theme::Theme;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Type,
    Function,
    Method,
    Module,
    Section,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Symbol {
    pub name: String,
    pub kind: Kind,
    pub line: u32,
    pub column: u32,
    pub end: u32,
    pub depth: usize,
}

pub(super) const MAX_PARSED_BYTES: usize = 400_000;
const MAX_SYMBOLS: usize = 1_000;

fn kind_of(node: Node) -> Option<Kind> {
    Some(match node.kind() {
        "class_declaration" | "abstract_class_declaration" | "class_definition" | "interface_declaration" | "enum_declaration"
        | "type_alias_declaration" | "enum_item" | "struct_item" | "trait_item" | "union_item" | "impl_item" | "type_item"
        | "type_spec" => Kind::Type,
        "function_declaration" | "generator_function_declaration" | "function_definition" | "function_item" | "function_signature_item" => {
            Kind::Function
        }
        "method_definition" | "method_declaration" | "method_signature" => Kind::Method,
        "internal_module" | "module" | "mod_item" if node.child_by_field_name("name").is_some() => Kind::Module,
        "variable_declarator"
            if node.child_by_field_name("value").is_some_and(|initializer| matches!(initializer.kind(), "arrow_function" | "function_expression" | "function")) =>
        {
            Kind::Function
        }
        "atx_heading" | "setext_heading" => Kind::Section,
        _ => return None,
    })
}

pub fn symbols(language: &str, text: &str) -> Vec<Symbol> {
    if text.len() > MAX_PARSED_BYTES {
        return Vec::new();
    }
    let Some(tree) = super::commands::parse(language, text) else { return Vec::new() };
    let mut found_symbols = Vec::new();
    let mut declarations = Vec::new();
    let mut heading_levels = Vec::new();
    let mut pending_nodes = vec![tree.root_node()];
    while let Some(node) = pending_nodes.pop() {
        if found_symbols.len() >= MAX_SYMBOLS {
            break;
        }
        while declarations.last().is_some_and(|(end, _)| node.start_byte() >= *end) {
            declarations.pop();
        }
        if let Some(symbol) = symbol_at(node, text, &declarations, &mut heading_levels) {
            if symbol.kind != Kind::Section && node.kind() != "variable_declarator" {
                declarations.push((node.end_byte(), symbol.kind));
            }
            found_symbols.push(symbol);
        }
        pending_nodes.extend((0..node.child_count()).rev().filter_map(|index| node.child(index as u32)));
    }
    set_section_end_lines(&mut found_symbols, text.lines().count() as u32);
    found_symbols
}

fn symbol_at(node: Node, text: &str, declarations: &[(usize, Kind)], heading_levels: &mut Vec<usize>) -> Option<Symbol> {
    let mut kind = node.is_named().then(|| kind_of(node)).flatten()?;
    let (name, name_node, depth) = if kind == Kind::Section {
        let (name, depth) = heading_name_and_depth(node, text, heading_levels);
        (name, node, depth)
    } else {
        let name_node = node.child_by_field_name("name").or_else(|| node.child_by_field_name("type"))?;
        if kind == Kind::Function && declarations.last().is_some_and(|(_, parent_kind)| *parent_kind == Kind::Type) {
            kind = Kind::Method;
        }
        (text[name_node.byte_range()].to_owned(), name_node, declarations.len())
    };
    if name.is_empty() {
        return None;
    }
    let start = name_node.start_byte();
    let line_start = text[..start].rfind('\n').map_or(0, |index| index + 1);
    Some(Symbol {
        name,
        kind,
        line: name_node.start_position().row as u32 + 1,
        column: text[line_start..start].chars().count() as u32 + 1,
        depth,
        end: node.end_position().row as u32 + 1 - u32::from(node.end_position().column == 0),
    })
}

fn heading_name_and_depth(node: Node, text: &str, heading_levels: &mut Vec<usize>) -> (String, usize) {
    let heading_line = text[node.start_byte()..].lines().next().unwrap_or("").trim();
    let level = if heading_line.starts_with('#') {
        heading_line.chars().take_while(|character| *character == '#').count()
    } else if text[node.byte_range()].trim_end().ends_with('-') {
        2
    } else {
        1
    };
    while heading_levels.last().is_some_and(|parent_level| level <= *parent_level) {
        heading_levels.pop();
    }
    let depth = heading_levels.len();
    heading_levels.push(level);
    let name = heading_line.trim_start_matches('#').trim_end_matches('#').trim().to_owned();
    (name, depth)
}

fn set_section_end_lines(symbols: &mut [Symbol], last_line: u32) {
    for index in 0..symbols.len() {
        if symbols[index].kind == Kind::Section {
            let next = symbols[index + 1..].iter().find(|next| next.depth <= symbols[index].depth);
            symbols[index].end = next.map_or(last_line, |next| next.line - 1);
        }
    }
}

pub fn matching(symbols: &[Symbol], query: &str) -> Vec<Symbol> {
    let query = query.trim().to_lowercase();
    symbols.iter().filter(|symbol| symbol.name.to_lowercase().contains(&query)).cloned().collect()
}

fn kind_label(kind: Kind, is_portuguese: bool) -> &'static str {
    match kind {
        Kind::Type => text::kind_type(is_portuguese),
        Kind::Function => text::kind_function(is_portuguese),
        Kind::Method => text::kind_method(is_portuguese),
        Kind::Module => text::kind_module(is_portuguese),
        Kind::Section => text::kind_section(is_portuguese),
    }
}

pub fn row(id: impl Into<ElementId>, symbol: &Symbol, is_portuguese: bool, theme: &Theme) -> Stateful<Div> {
    let icon = if symbol.kind == Kind::Section { "Hash" } else { "Code2" };
    div()
        .id(id)
        .role(Role::Button)
        .aria_label(format!("{} {} {}", kind_label(symbol.kind, is_portuguese), symbol.name, symbol.line))
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(8.))
        .h(theme.control.sm)
        .pr(px(8.))
        .rounded(theme.radius_sm)
        .cursor_pointer()
        .text_size(theme.text_sm.size)
        .hover(|style| style.bg(theme.hover))
        .child(kit::icon(icon, theme.icon.sm, if symbol.kind == Kind::Type { theme.accent } else { theme.subtle }))
        .child(div().flex_1().min_w_0().truncate().font_family(theme.mono.clone()).child(symbol.name.clone()))
        .child(
            div()
                .flex_shrink_0()
                .font_family(theme.mono.clone())
                .text_size(theme.text_xs.size)
                .text_color(theme.subtle)
                .child(symbol.line.to_string()),
        )
}

struct GoToSymbol {
    tab: Entity<FileTab>,
    input: Entity<InputState>,
    selected: usize,
    is_portuguese: bool,
    scroll: ScrollHandle,
    _subscription: Subscription,
}

impl GoToSymbol {
    fn results(&self, cx: &App) -> Vec<Symbol> {
        matching(&self.tab.read(cx).symbols, &self.input.read(cx).value())
    }

    fn choose(&mut self, symbol: Symbol, window: &mut Window, cx: &mut Context<Self>) {
        window.close_dialog(cx);
        self.tab.update(cx, |tab, cx| {
            tab.go_to(symbol.line, symbol.column, window, cx);
            tab.focus(window, cx);
        });
    }

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        let count = self.results(cx).len() as isize;
        if count > 0 {
            self.selected = (self.selected as isize + by).rem_euclid(count) as usize;
            self.scroll.scroll_to_item(self.selected);
            cx.notify();
        }
    }
}

impl Render for GoToSymbol {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let results = self.results(cx);
        let active = self.selected.min(results.len().saturating_sub(1));
        let empty = results.is_empty().then(|| {
            if self.input.read(cx).value().trim().is_empty() { text::symbols_empty(self.is_portuguese) } else { text::symbols_no_match(self.is_portuguese) }
        });
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| this.step(-1, cx)))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| this.step(1, cx)))
            .child(kit::search_input(&self.input, &theme))
            .child(div().id("symbol-results").flex().flex_col().max_h(px(256.)).overflow_y_scroll().track_scroll(&self.scroll).children(
                results.into_iter().enumerate().map(|(index, symbol)| {
                    row(("symbol-result", index), &symbol, self.is_portuguese, &theme)
                        .pl(px(8.))
                        .when(index == active, |this| this.bg(theme.raised))
                        .on_click(cx.listener(move |this, _, window, cx| this.choose(symbol.clone(), window, cx)))
                }),
            ))
            .when_some(empty, |this, message| this.child(div().text_size(theme.text_sm.size).text_color(theme.subtle).child(message)))
    }
}

pub fn go_to_symbol(tab: Entity<FileTab>, is_portuguese: bool, window: &mut Window, cx: &mut App) {
    go_to_symbol_at(tab, None, is_portuguese, window, cx);
}

pub fn go_to_symbol_at(tab: Entity<FileTab>, at: Option<u32>, is_portuguese: bool, window: &mut Window, cx: &mut App) {
    let selected = tab.read(cx).symbols.iter().position(|symbol| Some(symbol.line) == at).unwrap_or(0);
    let input = cx.new(|cx| InputState::new(window, cx).placeholder(text::symbols_filter(is_portuguese)));
    let view = cx.new(|cx| {
        let subscription = cx.subscribe_in(&input, window, |this: &mut GoToSymbol, _, event: &InputEvent, window, cx| match event {
            InputEvent::Change => {
                this.selected = 0;
                cx.notify();
            }
            InputEvent::PressEnter { .. } => {
                let results = this.results(cx);
                if let Some(symbol) = results.get(this.selected.min(results.len().saturating_sub(1))).cloned() {
                    this.choose(symbol, window, cx);
                }
            }
            _ => {}
        });
        let scroll = ScrollHandle::new();
        scroll.scroll_to_item(selected);
        GoToSymbol { tab, input: input.clone(), selected, is_portuguese, scroll, _subscription: subscription }
    });
    let theme = Theme::global(cx).clone();
    window.open_dialog(cx, move |dialog, window, cx| {
        let focus = input.focus_handle(cx);
        window.defer(cx, move |window, cx| focus.focus(window, cx));
        frame(dialog, text::symbols_jump(is_portuguese), 440., &theme).child(view.clone())
    });
}

#[cfg(test)]
mod tests {
    use super::{Kind, matching, symbols};

    fn symbol_positions(language: &str, text: &str) -> Vec<(String, Kind, u32, usize)> {
        symbols(language, text).into_iter().map(|symbol| (symbol.name, symbol.kind, symbol.line, symbol.depth)).collect()
    }

    #[test]
    fn declarations_by_language() {
        let typescript = "class A {\n  run() {}\n}\nconst go = () => 1;\nconst n = 2;\nexport function f() {}\n";
        assert_eq!(
            symbol_positions("typescript", typescript),
            [("A".into(), Kind::Type, 1, 0), ("run".into(), Kind::Method, 2, 1), ("go".into(), Kind::Function, 4, 0), ("f".into(), Kind::Function, 6, 0)]
        );
        let rust = "struct S;\nimpl S {\n    fn new() {}\n}\nmod m {}\n";
        assert_eq!(
            symbol_positions("rust", rust),
            [("S".into(), Kind::Type, 1, 0), ("S".into(), Kind::Type, 2, 0), ("new".into(), Kind::Method, 3, 1), ("m".into(), Kind::Module, 5, 0)]
        );
        assert_eq!(
            symbol_positions("markdown", "# One\n\n## Two ##\n\n# Three\n"),
            [("One".into(), Kind::Section, 1, 0), ("Two".into(), Kind::Section, 3, 1), ("Three".into(), Kind::Section, 5, 0)]
        );
        assert!(symbols("nope", "x").is_empty());
        let found = symbols("rust", "fn Alpha() {}\nfn beta() {}\n");
        assert_eq!(matching(&found, "alp").len(), 1);
        assert_eq!(found[1].column, 4);
    }
}
