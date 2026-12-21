use super::{Rope, Value, position_byte_offset};
use gpui_kit::component::input::RopeExt as _;
use crate::screens::files::symbols::{Kind, Symbol};

const SYMBOL_LIMIT: usize = 1_000;
const MAX_DEPTH: usize = 32;

pub(crate) fn document_symbols(text: &Rope, outline: &Value) -> Vec<Symbol> {
    let mut symbols = Vec::new();
    append_symbols(&mut symbols, text, outline, 0);
    symbols.sort_by_key(|symbol| (symbol.line, symbol.column));
    symbols
}

fn append_symbols(symbols: &mut Vec<Symbol>, text: &Rope, outline: &Value, depth: usize) {
    let Some(entries) = outline.as_array() else { return };
    for entry in entries {
        if symbols.len() >= SYMBOL_LIMIT || depth > MAX_DEPTH {
            break;
        }
        let Some(symbol) = document_symbol(text, entry, depth) else { continue };
        symbols.push(symbol);
        append_symbols(symbols, text, &entry["children"], depth + 1);
    }
}

fn document_symbol(text: &Rope, entry: &Value, depth: usize) -> Option<Symbol> {
    let name = entry["name"].as_str()?.trim();
    let range = entry.get("range").or_else(|| entry.pointer("/location/range"))?;
    let start = &entry.get("selectionRange").unwrap_or(range)["start"];
    let row = start["line"].as_u64()? as usize;
    if name.is_empty() || row >= text.lines_len() {
        return None;
    }
    let offset = position_byte_offset(text, start);
    let column = text.slice(text.line_start_offset(row)..offset).chars().count() as u32 + 1;
    let line = row as u32 + 1;
    let last = range["end"]["line"].as_u64()? as u32;
    let end = last.saturating_add(u32::from(range["end"]["character"].as_u64()? > 0)).max(line);
    let kind = match entry["kind"].as_u64()? {
        1..=4 => Kind::Module,
        5 | 10 | 11 | 23 | 26 => Kind::Type,
        6 | 9 => Kind::Method,
        12 => Kind::Function,
        _ => Kind::Property,
    };
    Some(Symbol { name: name.to_owned(), kind, line, column, depth, end })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn nested_symbols_and_flat_locations_use_character_columns() {
        let text = Rope::from("😀Foo\n  bar\n");
        let range = json!({"start":{"line":0,"character":2},"end":{"line":2,"character":0}});
        let child = json!({"start":{"line":1,"character":2},"end":{"line":1,"character":5}});
        let entries = json!([{"name":"Foo","kind":5,"range":range,"children":[{"name":"bar","kind":7,"range":child}]}]);
        let symbols = document_symbols(&text, &entries);
        assert_eq!((symbols[0].column, symbols[0].end), (2, 2));
        assert_eq!((symbols[1].depth, symbols[1].kind), (1, Kind::Property));
        assert_eq!(document_symbols(&text, &json!([{"name":"Foo","kind":5,"location":{"range":range}}]))[0], symbols[0]);
    }
}
