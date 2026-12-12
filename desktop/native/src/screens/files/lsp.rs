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

fn byte_range(text: &Rope, range: &Value) -> std::ops::Range<usize> {
    let start = position_byte_offset(text, &range["start"]);
    start..position_byte_offset(text, &range["end"]).max(start)
}

pub fn apply_edits(text: &str, edits: &[Value]) -> String {
    let rope = Rope::from(text);
    let mut ranges: Vec<(std::ops::Range<usize>, &str)> =
        edits.iter().map(|edit| (byte_range(&rope, &edit["range"]), edit["newText"].as_str().unwrap_or(""))).collect();
    ranges.reverse();
    ranges.sort_by(|a, b| b.0.start.cmp(&a.0.start).then(b.0.end.cmp(&a.0.end)));
    let mut edited = text.to_owned();
    for (range, replacement) in ranges {
        if range.end <= edited.len() {
            edited.replace_range(range, replacement);
        }
    }
    edited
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
    let mut ranked: Vec<(bool, CompletionItem)> = completions_json
        .iter()
        .filter_map(|completion_json| {
            let label = completion_json["label"].as_str()?;
            let lowercase_label = label.to_lowercase();
            if !subsequence(&lowercase_label) {
                return None;
            }
            let (range, new_text) = match completion_json.get("textEdit").filter(|edit| edit.is_object()) {
                Some(edit) => {
                    let range = byte_range(text, &edit["range"]);
                    (range.start..range.end.max(at), edit["newText"].as_str().unwrap_or(label).to_owned())
                }
                None => (start..at, completion_json["insertText"].as_str().unwrap_or(label).to_owned()),
            };
            let completion = CompletionItem {
                label: label.to_owned(),
                kind: completion_json["kind"].as_u64().and_then(|kind| serde_json::from_value::<CompletionItemKind>(json!(kind)).ok()),
                detail: completion_json["detail"].as_str().map(str::to_owned),
                documentation: completion_json["documentation"].as_str().map(|doc| Documentation::String(doc.to_owned())),
                text_edit: Some(CompletionTextEdit::Edit(TextEdit {
                    range: Range::new(text.offset_to_position(range.start), text.offset_to_position(range.end)),
                    new_text,
                })),
                ..Default::default()
            };
            Some((!lowercase_label.starts_with(&typed), completion))
        })
        .collect();
    ranked.sort_by_key(|(is_subsequence_only, _)| *is_subsequence_only);
    ranked.into_iter().take(COMPLETION_LIMIT).map(|(_, completion)| completion).collect()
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
    fn file_uris_escape_paths_and_reject_other_schemes() {
        let path = "/tmp/a b/é#.ts";
        assert_eq!(uri_path(&file_uri(path)).as_deref(), Some(path));
        assert!(file_uri(path).parse::<lsp_types::Uri>().is_ok());
        assert_eq!(uri_path("https://x"), None);
    }
}
