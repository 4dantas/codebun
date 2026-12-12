use std::time::Duration;

use gpui_kit::component::input::Rope;
use gpui_kit::*;
use serde_json::{Value, json};

use super::Files;
use super::editor::ask::excerpt;

pub const CURSOR_REPORT_DEBOUNCE: Duration = Duration::from_millis(300);
pub const MAX_SELECTION_CHARACTERS: usize = 4000;
const EDITOR_STATE_COMMAND: &str = "editorState";

#[derive(Clone, Debug, PartialEq)]
pub struct SelectionReport {
    pub start_line: usize,
    pub end_line: usize,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct CaretReport {
    pub line: u32,
    pub column: u32,
    pub selection: Option<SelectionReport>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct EditorStateSnapshot {
    pub path: Option<String>,
    pub caret: Option<CaretReport>,
    pub open_paths: Vec<String>,
    pub unsaved_paths: Vec<String>,
}

pub fn editor_state_payload(snapshot: &EditorStateSnapshot) -> Value {
    let mut payload = json!({
        "path": snapshot.path,
        "openPaths": snapshot.open_paths,
        "unsavedPaths": snapshot.unsaved_paths,
    });
    let Some(caret) = snapshot.caret.as_ref().filter(|_| snapshot.path.is_some()) else { return payload };
    payload["line"] = json!(caret.line);
    payload["column"] = json!(caret.column);
    if let Some(selection) = caret.selection.as_ref().filter(|selection| !selection.text.is_empty()) {
        payload["selection"] = json!({
            "startLine": selection.start_line,
            "endLine": selection.end_line,
            "text": selection.text.chars().take(MAX_SELECTION_CHARACTERS).collect::<String>(),
        });
    }
    payload
}

#[derive(Default)]
pub struct EditorStateReporter {
    last_sent: Option<Value>,
    pending_cursor_report: Option<Task<()>>,
}

impl EditorStateReporter {
    pub fn is_new_payload(&mut self, payload: &Value) -> bool {
        if self.last_sent.as_ref() == Some(payload) {
            return false;
        }
        self.last_sent = Some(payload.clone());
        true
    }
}

impl Files {
    pub(super) fn report_editor_state_now(&mut self, cx: &mut Context<Self>) {
        self.editor_state_reporter.pending_cursor_report = None;
        self.send_editor_state(cx);
    }

    pub(super) fn report_editor_state_after_pause(&mut self, cx: &mut Context<Self>) {
        let pending = cx.spawn(async move |files, cx| {
            cx.background_executor().timer(CURSOR_REPORT_DEBOUNCE).await;
            files.update(cx, |files, cx| files.send_editor_state(cx)).ok();
        });
        self.editor_state_reporter.pending_cursor_report = Some(pending);
    }

    fn send_editor_state(&mut self, cx: &mut Context<Self>) {
        let payload = editor_state_payload(&self.editor_state_snapshot(cx));
        if !self.editor_state_reporter.is_new_payload(&payload) {
            return;
        }
        self.model.read(cx).call(EDITOR_STATE_COMMAND, payload, cx).detach();
    }

    fn editor_state_snapshot(&self, cx: &App) -> EditorStateSnapshot {
        let active = self.active();
        let open_paths = self.panes.all_tabs();
        let unsaved_paths = open_paths.iter().filter(|path| self.dirty.contains(*path)).cloned().collect();
        EditorStateSnapshot {
            path: self.panes.active_tab().map(str::to_owned),
            caret: active.and_then(|tab| tab.read(cx).caret_report(cx)),
            open_paths,
            unsaved_paths,
        }
    }
}

pub fn selection_report(text: &Rope, range: std::ops::Range<usize>, path: &str) -> Option<SelectionReport> {
    if range.is_empty() {
        return None;
    }
    let selected = excerpt(text, range, path, path);
    Some(SelectionReport { start_line: selected.start, end_line: selected.end, text: selected.text })
}

#[cfg(test)]
mod tests {
    use super::{CaretReport, EditorStateReporter, EditorStateSnapshot, MAX_SELECTION_CHARACTERS, SelectionReport, editor_state_payload, selection_report};
    use gpui_kit::component::input::Rope;
    use serde_json::{Value, json};

    fn snapshot(path: Option<&str>, caret: Option<CaretReport>) -> EditorStateSnapshot {
        EditorStateSnapshot {
            path: path.map(str::to_owned),
            caret,
            open_paths: vec!["/a.ts".into(), "/b.rs".into()],
            unsaved_paths: vec!["/b.rs".into()],
        }
    }

    fn caret(selection: Option<SelectionReport>) -> CaretReport {
        CaretReport { line: 12, column: 5, selection }
    }

    #[test]
    fn a_missing_file_sends_a_null_path_without_a_caret() {
        let payload = editor_state_payload(&snapshot(None, Some(caret(None))));
        assert_eq!(payload["path"], Value::Null);
        assert!(payload.get("line").is_none() && payload.get("column").is_none());
        assert_eq!(payload["openPaths"], json!(["/a.ts", "/b.rs"]));
        assert_eq!(payload["unsavedPaths"], json!(["/b.rs"]));
    }

    #[test]
    fn the_caret_is_sent_as_given_one_based_position() {
        let payload = editor_state_payload(&snapshot(Some("/a.ts"), Some(caret(None))));
        assert_eq!((payload["line"].as_u64(), payload["column"].as_u64()), (Some(12), Some(5)));
        assert!(payload.get("selection").is_none());
    }

    #[test]
    fn a_long_selection_is_cut_at_the_character_limit() {
        let selection = SelectionReport { start_line: 10, end_line: 14, text: "é".repeat(MAX_SELECTION_CHARACTERS + 50) };
        let payload = editor_state_payload(&snapshot(Some("/a.ts"), Some(caret(Some(selection)))));
        assert_eq!(payload["selection"]["text"].as_str().map(|text| text.chars().count()), Some(MAX_SELECTION_CHARACTERS));
        assert_eq!((payload["selection"]["startLine"].as_u64(), payload["selection"]["endLine"].as_u64()), (Some(10), Some(14)));
    }

    #[test]
    fn an_empty_selection_is_left_out() {
        let selection = SelectionReport { start_line: 3, end_line: 3, text: String::new() };
        let payload = editor_state_payload(&snapshot(Some("/a.ts"), Some(caret(Some(selection)))));
        assert!(payload.get("selection").is_none());
    }

    #[test]
    fn an_identical_payload_is_not_sent_twice() {
        let mut reporter = EditorStateReporter::default();
        let first = editor_state_payload(&snapshot(Some("/a.ts"), Some(caret(None))));
        assert!(reporter.is_new_payload(&first));
        assert!(!reporter.is_new_payload(&first));
        let moved = editor_state_payload(&snapshot(Some("/a.ts"), Some(CaretReport { line: 13, ..caret(None) })));
        assert!(reporter.is_new_payload(&moved));
    }

    #[test]
    fn a_selection_over_whole_lines_reports_one_based_lines() {
        let text = Rope::from("one\ntwo\nthree\n");
        let report = selection_report(&text, 4..8, "/a.ts").expect("selection");
        assert_eq!((report.start_line, report.end_line, report.text.as_str()), (2, 2, "two"));
        assert!(selection_report(&text, 3..3, "/a.ts").is_none());
    }
}
