use std::collections::HashMap;
use std::ops::Range;

use gpui_kit::Hsla;
use gpui_kit::component::highlighter::{Diagnostic, DiagnosticSeverity};
use gpui_kit::component::input::EditorState;

use crate::design::theme::Theme;

const DIAGNOSTIC_OPACITY: f32 = 0.75;
const ELLIPSIS: &str = "…";

pub(super) struct LineDiagnostic<'a> {
    primary: &'a Diagnostic,
    additional: usize,
}

impl LineDiagnostic<'_> {
    pub fn color(&self, theme: &Theme) -> Hsla {
        match self.primary.severity {
            DiagnosticSeverity::Error => theme.error,
            DiagnosticSeverity::Warning => theme.warning,
            DiagnosticSeverity::Info => theme.info,
            DiagnosticSeverity::Hint => theme.muted,
        }
        .opacity(DIAGNOSTIC_OPACITY)
    }

    pub fn label(&self, fits: impl FnMut(&str) -> bool) -> Option<String> {
        let message = self.primary.message.split_whitespace().collect::<Vec<_>>().join(" ");
        let count = if self.additional == 0 {
            String::new()
        } else {
            format!(" +{}", self.additional)
        };
        truncate_label(&message, &count, fits)
    }
}

fn severity_rank(severity: DiagnosticSeverity) -> u8 {
    match severity {
        DiagnosticSeverity::Error => 0,
        DiagnosticSeverity::Warning => 1,
        DiagnosticSeverity::Info => 2,
        DiagnosticSeverity::Hint => 3,
    }
}

fn diagnostics_by_line<'a>(
    diagnostics: impl Iterator<Item = &'a Diagnostic>,
    visible_rows: Range<usize>,
) -> HashMap<usize, LineDiagnostic<'a>> {
    let mut lines: HashMap<usize, LineDiagnostic<'_>> = HashMap::new();
    for diagnostic in diagnostics {
        let row = diagnostic.range.start.line as usize;
        if !visible_rows.contains(&row) || diagnostic.message.trim().is_empty() {
            continue;
        }
        lines
            .entry(row)
            .and_modify(|line| {
                line.additional += 1;
                if severity_rank(diagnostic.severity) < severity_rank(line.primary.severity) {
                    line.primary = diagnostic;
                }
            })
            .or_insert(LineDiagnostic {
                primary: diagnostic,
                additional: 0,
            });
    }
    lines
}

pub(super) fn visible_diagnostics(editor: &EditorState, enabled: bool) -> HashMap<usize, LineDiagnostic<'_>> {
    match (enabled, editor.diagnostics(), editor.visible_row_range()) {
        (true, Some(diagnostics), Some(rows)) => diagnostics_by_line(diagnostics.iter().map(|entry| &entry.diagnostic), rows),
        _ => HashMap::new(),
    }
}

pub(super) fn blame_label(label: Option<&str>, has_diagnostic: bool) -> Option<&str> {
    label.filter(|_| !has_diagnostic)
}

fn truncate_label(message: &str, count: &str, mut fits: impl FnMut(&str) -> bool) -> Option<String> {
    let full = format!("{message}{count}");
    if fits(&full) {
        return Some(full);
    }
    if !fits(ELLIPSIS) {
        return None;
    }
    let ending = format!("{ELLIPSIS}{count}");
    if !fits(&ending) {
        return Some(ELLIPSIS.to_owned());
    }
    let boundaries: Vec<_> = message.char_indices().map(|(index, _)| index).collect();
    let first_too_wide = boundaries.partition_point(|&end| fits(&format!("{}{ending}", message[..end].trim_end())));
    let end = boundaries.get(first_too_wide.saturating_sub(1)).copied().unwrap_or_default();
    Some(format!("{}{ending}", message[..end].trim_end()))
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::highlighter::{Diagnostic, DiagnosticSeverity};
    use lsp_types::Position;

    use super::{blame_label, diagnostics_by_line, truncate_label};

    #[test]
    fn selects_the_strongest_diagnostic_and_counts_the_rest_on_that_line() {
        let diagnostic =
            |row, message, severity| Diagnostic::new(Position::new(row, 0)..Position::new(row, 1), message).with_severity(severity);
        let diagnostics = [
            diagnostic(2, "warning", DiagnosticSeverity::Warning),
            diagnostic(2, "first\nerror", DiagnosticSeverity::Error),
            diagnostic(2, "second error", DiagnosticSeverity::Error),
            diagnostic(3, "hint", DiagnosticSeverity::Hint),
            diagnostic(1, "off screen", DiagnosticSeverity::Error),
        ];
        let lines = diagnostics_by_line(diagnostics.iter(), 2..4);
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[&2].label(|_| true).as_deref(), Some("first error +2"));
        assert_eq!(lines[&3].label(|_| true).as_deref(), Some("hint"));
        assert_eq!(blame_label(Some("author"), lines.contains_key(&2)), None);
        assert_eq!(blame_label(Some("author"), lines.contains_key(&4)), Some("author"));
    }

    #[test]
    fn truncates_to_the_measured_width_and_keeps_the_count_when_it_fits() {
        let truncate = |width| {
            truncate_label("ação inválida", " +2", |label| {
                label.chars().map(|character| if character == 'ç' { 2 } else { 1 }).sum::<usize>() <= width
            })
        };
        assert_eq!(truncate(30).as_deref(), Some("ação inválida +2"));
        assert_eq!(truncate(8).as_deref(), Some("açã… +2"));
        assert_eq!(truncate(1).as_deref(), Some("…"));
        assert_eq!(truncate(0), None);
    }
}
