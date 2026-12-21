use gpui_kit::component::highlighter::LanguageRegistry;
use tree_sitter::{Node, Parser, Tree};

pub fn parse(language: &str, text: &str) -> Option<Tree> {
    let grammar = LanguageRegistry::singleton().language(language).and_then(|config| config.language)?;
    let mut parser = Parser::new();
    parser.set_language(&grammar).ok()?;
    parser.parse(text, None)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Type,
    Function,
    Method,
    Property,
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

pub const MAX_PARSED_BYTES: usize = 400_000;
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
    let Some(tree) = parse(language, text) else { return Vec::new() };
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
