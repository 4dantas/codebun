use std::cell::RefCell;
use std::rc::Rc;

use gpui_kit::component::input::{CompletionProvider, DefinitionProvider, EditorState, HoverProvider, Rope, RopeExt as _};
use gpui_kit::*;
use lsp_types::{
    CompletionContext, CompletionItem, CompletionItemKind, CompletionResponse, CompletionTextEdit, Documentation, Hover, HoverContents,
    LocationLink, MarkupContent, MarkupKind, Position, Range, TextEdit,
};
use serde_json::{Value, json};

use super::{DocumentRef, open_document};
use crate::host::model::Model;

mod semantic_tokens;
mod document_symbols;
pub(super) use document_symbols::document_symbols;

const COMPLETION_LIMIT: usize = 200;

pub fn offset_of_lsp_position(text: &Rope, line: u64, character: u64) -> usize {
    let line = line as usize;
    if line >= text.lines_len() {
        return text.len();
    }
    let start = text.line_start_offset(line);
    let end = text.line_end_offset(line);
    text.offset_utf16_to_offset(text.offset_to_offset_utf16(start) + character as usize).min(end)
}

pub fn lsp_position(text: &Rope, at: usize) -> (u32, u32) {
    let line = text.offset_to_point(at).row;
    let start = text.line_start_offset(line);
    (line as u32, (text.offset_to_offset_utf16(at) - text.offset_to_offset_utf16(start)) as u32)
}

pub fn editor_position(text: &Rope, position: &Value) -> Position {
    text.offset_to_position(position_byte_offset(text, position))
}

fn position_byte_offset(text: &Rope, position: &Value) -> usize {
    offset_of_lsp_position(text, position["line"].as_u64().unwrap_or(0), position["character"].as_u64().unwrap_or(0))
}


pub fn apply_edits(text: &str, edits: &[Value]) -> String {
    checked_text(text, edits).unwrap_or_else(|| text.to_owned())
}

fn word_start(text: &str, at: usize) -> usize {
    let word: usize = text[..at].chars().rev().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '$').map(char::len_utf8).sum();
    at - word
}

pub fn completions(text: &Rope, at: usize, completions_json: &[Value]) -> Vec<CompletionItem> {
    let document_text = text.to_string();
    let start = word_start(&document_text, at);
    let typed = document_text[start..at].to_lowercase();
    let subsequence = |label: &str| {
        let mut label = label.chars();
        typed.chars().all(|wanted| label.any(|c| c == wanted))
    };
    let mut candidates = completions_json.iter().filter_map(|suggestion| {
        let label = suggestion["label"].as_str()?;
        let filter = suggestion["filterText"].as_str().unwrap_or(label).to_lowercase();
        if !subsequence(&filter) {
            return None;
        }
        let order = suggestion["sortText"].as_str().unwrap_or_default();
        Some(((filter != typed, !filter.starts_with(&typed), order), suggestion))
    }).collect::<Vec<_>>();
    candidates.sort_by_key(|(rank, _)| *rank);
    candidates.into_iter().take(COMPLETION_LIMIT).filter_map(|(_, suggestion)| {
        completion_item(text, start..at, suggestion)
    }).collect()
}

fn completion_item(text: &Rope, typed: std::ops::Range<usize>, suggestion: &Value) -> Option<CompletionItem> {
    let label = suggestion["label"].as_str()?;
    let mut replacement = typed.clone();
    let mut insertion = suggestion["insertText"].as_str().unwrap_or(label).to_owned();
    if let Some(edit) = suggestion.get("textEdit").filter(|edit| edit.is_object()) {
        replacement = checked_range(text, &edit["range"])?;
        if replacement.start > typed.end {
            return None;
        }
        replacement.end = replacement.end.max(typed.end);
        insertion = edit["newText"].as_str()?.to_owned();
    }
    if let Some(imports) = suggestion["additionalTextEdits"].as_array().filter(|edits| !edits.is_empty()) {
        let mut ordered = checked_edits(text, imports)?;
        let first = ordered.first()?.0.start;
        if ordered.last()?.0.end > replacement.start {
            return None;
        }
        let mut prefix = text.slice(first..replacement.start).to_string();
        for (range, import) in ordered.drain(..).rev() {
            prefix.replace_range(range.start - first..range.end - first, import);
        }
        prefix.push_str(&insertion);
        insertion = prefix;
        replacement.start = first;
    }
    Some(CompletionItem {
        label: label.to_owned(),
        kind: suggestion["kind"].as_u64().and_then(|kind| serde_json::from_value::<CompletionItemKind>(json!(kind)).ok()),
        detail: suggestion["detail"].as_str().map(str::to_owned),
        documentation: suggestion["documentation"].as_str().map(|doc| Documentation::String(doc.to_owned())),
        text_edit: Some(CompletionTextEdit::Edit(TextEdit {
            range: Range::new(text.offset_to_position(replacement.start), text.offset_to_position(replacement.end)),
            new_text: insertion,
        })),
        ..Default::default()
    })
}

pub(super) fn checked_range(text: &Rope, range: &Value) -> Option<std::ops::Range<usize>> {
    let offset = |position: &Value| {
        let line = position["line"].as_u64()?.try_into().ok()?;
        let character = position["character"].as_u64()?.try_into().ok()?;
        let at = offset_of_lsp_position(text, u64::from(line), u64::from(character));
        (lsp_position(text, at) == (line, character)).then_some(at)
    };
    let start = offset(&range["start"])?;
    let end = offset(&range["end"])?;
    (start <= end).then_some(start..end)
}

fn checked_edits<'edits>(text: &Rope, edits: &'edits [Value]) -> Option<Vec<(std::ops::Range<usize>, &'edits str)>> {
    let mut ordered = edits.iter().map(|edit| {
        Some((checked_range(text, &edit["range"])?, edit["newText"].as_str()?))
    }).collect::<Option<Vec<_>>>()?;
    ordered.sort_by_key(|(range, _)| (range.start, range.end));
    ordered.windows(2).all(|pair| pair[0].0.end <= pair[1].0.start).then_some(ordered)
}

pub(super) fn checked_text(text: &str, edits: &[Value]) -> Option<String> {
    let rope = Rope::from(text);
    let mut updated = text.to_owned();
    for (range, replacement) in checked_edits(&rope, edits)?.into_iter().rev() {
        updated.replace_range(range, replacement);
    }
    Some(updated)
}

pub fn file_uri(path: &str) -> String {
    let mut uri = String::from("file://");
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || b"/-._~".contains(&byte) {
            uri.push(byte as char);
        } else {
            uri.push_str(&format!("%{byte:02X}"));
        }
    }
    uri
}

pub fn uri_path(uri: &str) -> Option<String> {
    let mut bytes = uri.strip_prefix("file://")?.bytes();
    let mut decoded = Vec::new();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let hex = [bytes.next()?, bytes.next()?];
            decoded.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
        } else {
            decoded.push(byte);
        }
    }
    String::from_utf8(decoded).ok()
}

pub struct Client {
    model: Entity<Model>,
    path: String,
    last_sent_text: RefCell<String>,
}

impl Client {
    pub fn new(model: Entity<Model>, path: String, text: String) -> Rc<Self> {
        Rc::new(Self { model, path, last_sent_text: RefCell::new(text) })
    }

    pub(super) fn request(&self, name: &str, input: Value, cx: &App) -> Task<Result<Value, String>> {
        self.model.read(cx).call("plugin", json!({ "id": "lsp", "name": name, "input": input }), cx)
    }

    pub fn sync(&self, text: &str, cx: &App) {
        if *self.last_sent_text.borrow() != text {
            *self.last_sent_text.borrow_mut() = text.to_owned();
            self.request("change", json!({ "path": self.path, "text": text }), cx).detach();
        }
    }

    pub(super) fn request_at(&self, name: &str, text: &Rope, at: usize, cx: &App) -> Task<Result<Value, String>> {
        self.sync(&text.to_string(), cx);
        let (line, character) = lsp_position(text, at);
        self.request(name, json!({ "path": self.path, "line": line, "character": character }), cx)
    }

    pub fn format(&self, text: &str, tab_size: usize, spaces: bool, cx: &App) -> Task<Result<Value, String>> {
        self.sync(text, cx);
        self.request("format", json!({ "path": self.path, "tabSize": tab_size, "insertSpaces": spaces }), cx)
    }

    pub fn attach(self: &Rc<Self>, editor: &Entity<EditorState>, has_semantic_tokens: bool, cx: &mut App) {
        let client = self.clone();
        editor.update(cx, |editor, cx| {
            let document_client = client.clone();
            let lsp = editor.lsp_mut();
            lsp.completion_provider = Some(client.clone());
            lsp.hover_provider = Some(client.clone());
            lsp.definition_provider = Some(client.clone());
            lsp.semantic_tokens_provider = has_semantic_tokens.then(|| client.clone() as _);
            lsp.show_document = Some(Rc::new(move |document, _, cx| {
                let Some(path) = uri_path(document.uri.as_str()) else { return false };
                if path == document_client.path {
                    return false;
                }
                let line = document.selection.map(|range| range.start.line + 1);
                open_document(DocumentRef { path, line, reveal: false }, &document_client.model, cx);
                true
            }));
            if has_semantic_tokens {
                editor.refresh(cx);
            } else {
                cx.notify();
            }
        });
    }
}

impl CompletionProvider for Client {
    fn completions(&self, text: &Rope, at: usize, _: CompletionContext, _: &mut Window, cx: &mut App) -> Task<anyhow::Result<CompletionResponse>> {
        let reply = self.request_at("completion", text, at, cx);
        let text = text.clone();
        cx.spawn(async move |_| {
            let completions_json = reply.await.map_err(anyhow::Error::msg)?;
            Ok(CompletionResponse::Array(completions(&text, at, completions_json.as_array().map_or(&[][..], Vec::as_slice))))
        })
    }

    fn is_completion_trigger(&self, _: usize, new_text: &str, _: &mut App) -> bool {
        new_text.chars().last().is_some_and(|c| c.is_alphanumeric() || matches!(c, '_' | '$' | '.'))
    }
}

impl HoverProvider for Client {
    fn hover(&self, text: &Rope, at: usize, _: &mut Window, cx: &mut App) -> Task<anyhow::Result<Option<Hover>>> {
        let reply = self.request_at("hover", text, at, cx);
        let text = text.clone();
        cx.spawn(async move |_| {
            let hover_json = reply.await.map_err(anyhow::Error::msg)?;
            Ok(hover_json["contents"].as_str().filter(|contents| !contents.trim().is_empty()).map(|contents| Hover {
                contents: HoverContents::Markup(MarkupContent { kind: MarkupKind::Markdown, value: contents.to_owned() }),
                range: hover_json
                    .get("range")
                    .filter(|range| range.is_object())
                    .map(|range| Range::new(editor_position(&text, &range["start"]), editor_position(&text, &range["end"]))),
            }))
        })
    }
}

impl DefinitionProvider for Client {
    fn definitions(&self, text: &Rope, at: usize, _: &mut Window, cx: &mut App) -> Task<anyhow::Result<Vec<LocationLink>>> {
        let reply = self.request_at("definition", text, at, cx);
        let (text, current_path) = (text.clone(), self.path.clone());
        cx.spawn(async move |_| {
            let locations_json = reply.await.map_err(anyhow::Error::msg)?;
            Ok(locations_json
                .as_array()
                .map_or(&[][..], Vec::as_slice)
                .iter()
                .filter_map(|location| {
                    let path = location["path"].as_str()?;
                    let point = |position: &Value| {
                        if path == current_path {
                            editor_position(&text, position)
                        } else {
                            Position::new(position["line"].as_u64().unwrap_or(0) as u32, position["character"].as_u64().unwrap_or(0) as u32)
                        }
                    };
                    let range = Range::new(point(&location["range"]["start"]), point(&location["range"]["end"]));
                    Some(LocationLink {
                        origin_selection_range: None,
                        target_uri: file_uri(path).parse().ok()?,
                        target_range: range,
                        target_selection_range: range,
                    })
                })
                .collect())
        })
    }
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::input::Rope;
    use lsp_types::{CompletionItemKind, CompletionTextEdit};
    use serde_json::json;

    use super::{apply_edits, completions, file_uri, lsp_position, offset_of_lsp_position, uri_path};

    #[test]
    fn lsp_positions_count_utf16_units_and_clamp_to_line_bounds() {
        let text = Rope::from("a😀b\nsecond");
        assert_eq!(lsp_position(&text, 5), (0, 3));
        assert_eq!(offset_of_lsp_position(&text, 0, 3), 5);
        assert_eq!(offset_of_lsp_position(&text, 0, 99), 6);
        assert_eq!(offset_of_lsp_position(&text, 1, 2), 9);
        assert_eq!(offset_of_lsp_position(&text, 9, 0), text.len());
    }

    #[test]
    fn edits_apply_against_the_original() {
        let edit = |from: u32, to: u32, new: &str| json!({ "range": { "start": { "line": 0, "character": from }, "end": { "line": 0, "character": to } }, "newText": new });
        assert_eq!(apply_edits("abc def", &[edit(0, 3, "x"), edit(4, 7, "longer"), edit(7, 7, "!")]), "x longer!");
        assert_eq!(apply_edits("ab", &[edit(1, 1, "1"), edit(1, 1, "2")]), "a12b");
    }

    #[test]
    fn completions_replace_the_typed_word() {
        let text = Rope::from("x.le");
        let completions_json = [json!({ "label": "toggle" }), json!({ "label": "length", "kind": 10, "insertText": "length" }), json!({ "label": "map" })];
        let found = completions(&text, 4, &completions_json);
        assert_eq!(found.iter().map(|completion| completion.label.as_str()).collect::<Vec<_>>(), ["length", "toggle"]);
        assert_eq!(found[0].kind, Some(CompletionItemKind::PROPERTY));
        let Some(CompletionTextEdit::Edit(edit)) = &found[0].text_edit else { panic!("no edit") };
        assert_eq!((edit.range.start.character, edit.range.end.character, edit.new_text.as_str()), (2, 4, "length"));
    }

    #[test]
    fn completions_rank_filtered_labels_and_include_imports_in_one_edit() {
        let text = Rope::from("😀\nconst price = Fo");
        let top = json!({"line":0,"character":0});
        let suggestions = [
            json!({"label":"Footer","sortText":"20"}),
            json!({"label":"Foo (module)","filterText":"Foo","sortText":"10","insertText":"Foo","documentation":"type",
                "additionalTextEdits":[{"range":{"start":top,"end":top},"newText":"import Foo;\n"}]}),
        ];
        let found = completions(&text, text.len(), &suggestions);
        assert_eq!(found[0].label, "Foo (module)");
        assert!(found[0].documentation.is_some());
        let Some(CompletionTextEdit::Edit(edit)) = &found[0].text_edit else { panic!("no edit") };
        assert_eq!(edit.new_text, "import Foo;\n😀\nconst price = Foo");
        assert_eq!((edit.range.start.line, edit.range.end.line), (0, 1));
    }

    #[test]
    fn file_uris_escape_paths_and_reject_other_schemes() {
        let path = "/tmp/a b/é#.ts";
        assert_eq!(uri_path(&file_uri(path)).as_deref(), Some(path));
        assert!(file_uri(path).parse::<lsp_types::Uri>().is_ok());
        assert_eq!(uri_path("https://x"), None);
    }
}
