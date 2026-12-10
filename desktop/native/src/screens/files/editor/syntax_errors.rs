use std::ops::Range;

use serde_json::{Value, json};
use tree_sitter::Node;

use crate::screens::files::symbols::MAX_PARSED_BYTES;
use crate::screens::files::{commands, text};

const MAX_SYNTAX_ERRORS: usize = 50;

#[derive(Debug, PartialEq, Eq)]
pub struct SyntaxError {
    pub start: (usize, usize),
    pub end: (usize, usize),
    pub missing_kind: Option<&'static str>,
}

impl SyntaxError {
    pub fn message(&self, is_portuguese: bool) -> String {
        match self.missing_kind {
            Some(kind) => text::syntax_missing(is_portuguese).replace("{kind}", kind),
            None => text::syntax_error(is_portuguese).to_owned(),
        }
    }

    pub fn diagnostic_json(&self, is_portuguese: bool) -> Value {
        let position = |(line, character): (usize, usize)| json!({ "line": line, "character": character });
        json!({
            "range": { "start": position(self.start), "end": position(self.end) },
            "severity": 1,
            "source": "tree-sitter",
            "message": self.message(is_portuguese),
        })
    }
}

pub fn has_checkable_syntax(file_name: &str) -> bool {
    let lower = file_name.to_lowercase();
    !lower.ends_with(".scss") && !lower.ends_with(".zsh")
}

pub fn syntax_errors(language: &str, text: &str) -> Vec<SyntaxError> {
    let has_grammar = matches!(language, "typescript" | "tsx" | "javascript" | "rust" | "python" | "go" | "bash" | "css");
    if !has_grammar || text.len() > MAX_PARSED_BYTES {
        return Vec::new();
    }
    let Some(tree) = commands::parse(language, text) else { return Vec::new() };
    let mut found_errors = Vec::new();
    let mut pending_nodes = vec![tree.root_node()];
    while let Some(node) = pending_nodes.pop() {
        if found_errors.len() >= MAX_SYNTAX_ERRORS {
            break;
        }
        if node.is_error() || node.is_missing() {
            found_errors.push(syntax_error_at(node, text));
        } else if node.has_error() {
            pending_nodes.extend((0..node.child_count()).rev().filter_map(|index| node.child(index as u32)));
        }
    }
    found_errors
}

fn syntax_error_at(node: Node, text: &str) -> SyntaxError {
    let range = visible_range(node.byte_range(), text);
    SyntaxError {
        start: line_and_utf16_column(text, range.start),
        end: line_and_utf16_column(text, range.end),
        missing_kind: node.is_missing().then(|| node.kind()),
    }
}

fn visible_range(range: Range<usize>, text: &str) -> Range<usize> {
    if !range.is_empty() {
        return range;
    }
    let is_on_same_line = |character: &char| *character != '\n' && *character != '\r';
    if let Some(previous) = text[..range.start].chars().next_back().filter(is_on_same_line) {
        return range.start - previous.len_utf8()..range.end;
    }
    let next_length = text[range.end..].chars().next().filter(is_on_same_line).map_or(0, char::len_utf8);
    range.start..range.end + next_length
}

fn line_and_utf16_column(text: &str, offset: usize) -> (usize, usize) {
    let before = &text.as_bytes()[..offset];
    let line_start = before.iter().rposition(|byte| *byte == b'\n').map_or(0, |index| index + 1);
    let line = before.iter().filter(|byte| **byte == b'\n').count();
    (line, text[line_start..offset].encode_utf16().count())
}

pub fn shown_diagnostics<'a>(is_server_active: bool, from_server: &'a [Value], from_syntax: &'a [Value]) -> &'a [Value] {
    if is_server_active || from_syntax.is_empty() { from_server } else { from_syntax }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{MAX_SYNTAX_ERRORS, has_checkable_syntax, shown_diagnostics, syntax_errors};

    #[test]
    fn unclosed_brace_in_typescript_is_reported() {
        let found = syntax_errors("typescript", "function f() {\n  return 1;\n");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].message(true), "Falta `}`");
        assert_eq!(found[0].message(false), "Missing `}`");
        assert!(found[0].start < found[0].end);
    }

    #[test]
    fn broken_python_definition_is_reported() {
        assert!(!syntax_errors("python", "def f(:\n    pass\n").is_empty());
    }

    #[test]
    fn columns_count_utf16_units() {
        let found = syntax_errors("typescript", "const a = '😀' +;\n");
        assert_eq!(found.first().map(|error| error.start.0), Some(0));
        assert!(found[0].end.1 <= "const a = '😀' +;".encode_utf16().count());
    }

    #[test]
    fn valid_code_and_unchecked_languages_have_no_errors() {
        assert!(syntax_errors("rust", "fn main() { let a = 1; }\n").is_empty());
        assert!(syntax_errors("markdown", "# a {\n").is_empty());
        assert!(syntax_errors("html", "<div").is_empty());
        assert!(!has_checkable_syntax("a.SCSS"));
        assert!(has_checkable_syntax("a.css"));
    }

    #[test]
    fn errors_stop_at_the_limit() {
        assert_eq!(syntax_errors("typescript", &"let = ;\n".repeat(200)).len(), MAX_SYNTAX_ERRORS);
    }

    #[test]
    fn the_language_server_wins_over_the_syntax_fallback() {
        let from_server = [json!("server")];
        let from_syntax = [json!("syntax")];
        assert_eq!(shown_diagnostics(true, &from_server, &from_syntax), from_server);
        assert!(shown_diagnostics(true, &[], &from_syntax).is_empty());
        assert_eq!(shown_diagnostics(false, &from_server, &from_syntax), from_syntax);
        assert_eq!(shown_diagnostics(false, &from_server, &[]), from_server);
    }
}
