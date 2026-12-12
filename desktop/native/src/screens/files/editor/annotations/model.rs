use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use gpui_kit::component::input::{Rope, RopeExt as _};
use lsp_types::Position;
use serde_json::Value;

use crate::screens::files::lsp;

#[derive(Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Options {
    pub(super) lenses: bool,
    pub(super) hints: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct Refresh {
    generation: u64,
    deadline: Instant,
}

impl Refresh {
    pub(super) fn schedule(previous: Option<Self>, now: Instant, delay: Duration) -> Self {
        Self {
            generation: previous.map_or(0, |previous| previous.generation + 1),
            deadline: now + delay,
        }
    }

    pub(super) fn remaining(self, now: Instant) -> Duration {
        self.deadline.saturating_duration_since(now)
    }
}

pub(super) struct Lens {
    pub(super) title: String,
    pub(super) command: Value,
    pub(super) position: Position,
}

impl Lens {
    pub(super) fn reference_position(&self) -> Option<Position> {
        let command = self.command["command"].as_str().unwrap_or_default();
        let count = self.title.trim().split_once(' ').is_some_and(|(number, label)| {
            number.parse::<usize>().is_ok() && matches!(label, "reference" | "references" | "referência" | "referências")
        });
        (count || matches!(command, "rust-analyzer.showReferences" | "editor.action.showReferences"))
            .then(|| serde_json::from_value(self.command["arguments"][1].clone()).unwrap_or(self.position))
    }
}

pub(super) struct Hint {
    pub(super) label: String,
    pub(super) raw: Value,
}

#[derive(Default)]
pub(super) struct Annotations {
    pub(super) lenses: BTreeMap<usize, Vec<Lens>>,
    pub(super) hints: BTreeMap<usize, Vec<Hint>>,
}

pub(super) fn group_lenses(lenses: Vec<Value>, rows: usize) -> BTreeMap<usize, Vec<Lens>> {
    let mut grouped = BTreeMap::<_, Vec<_>>::new();
    for lens in lenses {
        let Ok(position) = serde_json::from_value::<Position>(lens["range"]["start"].clone()) else {
            continue;
        };
        let command = &lens["command"];
        let Some(title) = command["title"].as_str().map(str::trim).filter(|title| !title.is_empty()) else {
            continue;
        };
        let row = position.line as usize;
        if row < rows {
            grouped.entry(row).or_default().push(Lens {
                title: title.to_owned(),
                command: command.clone(),
                position,
            });
        }
    }
    grouped
}

fn hint_label(label: &Value) -> Option<String> {
    let label = match label {
        Value::String(label) => label.clone(),
        Value::Array(parts) => parts.iter().filter_map(|part| part["value"].as_str()).collect(),
        _ => return None,
    };
    let label = label.trim();
    (!label.is_empty() && !label.contains(['\r', '\n'])).then(|| label.to_owned())
}

fn let_binding_at(line: &str, offset: usize) -> Option<&str> {
    let (declaration, initializer) = line.split_at_checked(offset)?;
    if !initializer.trim_start().starts_with('=') {
        return None;
    }
    let mut tokens = declaration.split_whitespace();
    if tokens.next()? != "let" {
        return None;
    }
    let mut binding = tokens.next()?;
    if binding == "mut" {
        binding = tokens.next()?;
    }
    (declaration.ends_with(binding)
        && tokens.next().is_none()
        && binding
            .chars()
            .all(|character| character.is_alphanumeric() || matches!(character, '_' | '$')))
    .then_some(binding)
}

fn end_of_line_hint(hint: &Value, text: &Rope) -> Option<(usize, String)> {
    let position: Position = serde_json::from_value(hint["position"].clone()).ok()?;
    let row = position.line as usize;
    if row >= text.lines_len() {
        return None;
    }
    let start = text.line_start_offset(row);
    let line = text.slice(start..text.line_end_offset(row)).to_string();
    let without_break = line.trim_end_matches(['\r', '\n']);
    let character = position.character as usize;
    let content_end = without_break.trim_end().encode_utf16().count();
    let line_end = without_break.encode_utf16().count();
    let label = hint_label(&hint["label"])?;
    if (content_end..=line_end).contains(&character) {
        return Some((row, label));
    }
    if character >= content_end || hint["kind"].as_u64() != Some(1) {
        return None;
    }
    let offset = lsp::offset_of_lsp_position(text, u64::from(position.line), u64::from(position.character));
    let binding = let_binding_at(without_break, offset - start)?;
    let type_name = label.trim_start_matches(':').trim_start();
    Some((row, format!("{binding}: {type_name}")))
}

pub(super) fn group_hints(hints: Vec<Value>, text: &Rope) -> BTreeMap<usize, Vec<Hint>> {
    let mut grouped = BTreeMap::<_, Vec<_>>::new();
    for raw in hints {
        if let Some((row, label)) = end_of_line_hint(&raw, text) {
            grouped.entry(row).or_default().push(Hint { label, raw });
        }
    }
    grouped
}

pub(super) fn hint_text_with_edits(text: &str, hint: &Value) -> Option<String> {
    let edits = hint["textEdits"].as_array()?;
    let edited = lsp::apply_edits(text, edits);
    (edited != text).then_some(edited)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lenses_on_the_same_line_share_one_spacer_and_keep_server_order() {
        let lens = |row, title, command| {
            json!({
                "range": {"start": {"line": row, "character": 3}},
                "command": {"title": title, "command": command},
            })
        };
        let grouped = group_lenses(
            vec![lens(2, "Run test", "run"), lens(2, "3 references", "refs"), lens(5, "Skipped", "run")],
            5,
        );
        assert_eq!(grouped.keys().copied().collect::<Vec<_>>(), [2]);
        assert_eq!(
            grouped[&2].iter().map(|lens| lens.title.as_str()).collect::<Vec<_>>(),
            ["Run test", "3 references"]
        );
        assert_eq!(grouped[&2][1].reference_position(), Some(Position::new(2, 3)));
        assert_eq!(grouped[&2][0].reference_position(), None);
    }

    #[test]
    fn end_of_line_hints_accept_utf16_columns_and_trailing_space() {
        let hint = |row, column, label| json!({"position":{"line":row,"character":column},"label":label});
        let text = Rope::from("😀.map()  \r\nlet flag = true");
        let grouped = group_hints(
            vec![
                hint(0, 2, json!("midline:")),
                hint(0, 8, json!([{"value":": "},{"value":"Vec<T>"}])),
                hint(0, 10, json!("after space")),
                hint(0, 11, json!("past line")),
                hint(1, 8, json!(": bool")),
                hint(2, 0, json!("past document")),
            ],
            &text,
        );
        assert_eq!(grouped.keys().copied().collect::<Vec<_>>(), [0]);
        assert_eq!(
            grouped[&0].iter().map(|hint| hint.label.as_str()).collect::<Vec<_>>(),
            [": Vec<T>", "after space"]
        );
    }

    #[test]
    fn let_types_move_to_the_end_without_repositioning_their_edits() {
        let text = Rope::from("    let mut total = count();\n    count(total);");
        let hint = json!({
            "position": {"line": 0, "character": 17}, "label": ": usize", "kind": 1,
            "textEdits": [{"range": {"start": {"line": 0, "character": 17}, "end": {"line": 0, "character": 17}}, "newText": ": usize"}],
        });
        let parameter = json!({"position": {"line": 1, "character": 10}, "label": "count:", "kind": 2});
        let grouped = group_hints(vec![hint.clone(), parameter], &text);
        assert_eq!(grouped.keys().copied().collect::<Vec<_>>(), [0]);
        assert_eq!(grouped[&0][0].label, "total: usize");
        assert_eq!(grouped[&0][0].raw, hint);
        assert_eq!(
            hint_text_with_edits(&text.to_string(), &grouped[&0][0].raw).as_deref(),
            Some("    let mut total: usize = count();\n    count(total);")
        );
    }

    #[test]
    fn consecutive_edits_move_the_deadline_and_invalidate_the_inflight_refresh() {
        let start = Instant::now();
        let debounce = Duration::from_millis(300);
        let between_edits = Duration::from_millis(100);
        let initial = Refresh::schedule(None, start, debounce);
        let latest = Refresh::schedule(Some(initial), start + between_edits, debounce);
        assert!(initial != latest);
        assert!(initial.remaining(start + debounce).is_zero());
        assert_eq!(latest.remaining(start + debounce), between_edits);
        assert!(latest.remaining(start + debounce + between_edits).is_zero());
    }

    #[test]
    fn hint_edits_use_the_original_utf16_positions() {
        let edit = |column, new_text| {
            json!({
                "range": {"start": {"line": 0, "character": column}, "end": {"line": 0, "character": column}},
                "newText": new_text,
            })
        };
        let hint = json!({"textEdits": [edit(3, ": u8"), edit(7, ";")]});
        assert_eq!(hint_text_with_edits("x😀 = 1", &hint).as_deref(), Some("x😀: u8 = 1;"));
        assert_eq!(hint_text_with_edits("x😀 = 1", &json!({})), None);
    }
}
