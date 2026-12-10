use std::collections::{BTreeMap, HashSet};

use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::screens::files::{DocumentRef, open_document};
use crate::design::kit;
use crate::design::theme::Theme;

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
struct DiagnosticPosition {
    line: u64,
    character: u64,
}

#[derive(Debug, Default, Deserialize)]
struct DiagnosticRange {
    start: DiagnosticPosition,
}

#[derive(Debug, Deserialize)]
struct Diagnostic {
    #[serde(default)]
    range: DiagnosticRange,
    severity: Option<u8>,
    message: String,
}

#[derive(Clone, Copy, Debug, PartialEq)]
enum Severity {
    Error,
    Warning,
    Info,
    Hint,
}

#[derive(Clone, Debug, PartialEq)]
struct DiagnosticRow {
    severity: Severity,
    message: SharedString,
    location_label: SharedString,
    path: SharedString,
    line: u32,
}

#[derive(Default)]
struct Problems {
    files: BTreeMap<String, Vec<Diagnostic>>,
    paths_updated_during_load: Option<HashSet<String>>,
}

impl Problems {
    fn replace_file_diagnostics(&mut self, path: String, items: &Value) {
        let diagnostics: Vec<Diagnostic> = serde_json::from_value(items.clone()).unwrap_or_default();
        if diagnostics.is_empty() {
            self.files.remove(&path);
        } else {
            self.files.insert(path, diagnostics);
        }
    }

    fn receive_live_diagnostics(&mut self, path: String, items: &Value) {
        if let Some(paths_updated_during_load) = &mut self.paths_updated_during_load {
            paths_updated_during_load.insert(path.clone());
        }
        self.replace_file_diagnostics(path, items);
    }

    fn merge_initial_diagnostics(&mut self, answer: &Value) {
        let paths_updated_during_load = self.paths_updated_during_load.take().unwrap_or_default();
        for (path, items) in answer.as_object().into_iter().flatten() {
            if !paths_updated_during_load.contains(path) {
                self.replace_file_diagnostics(path.clone(), items);
            }
        }
    }

    fn diagnostic_rows(&self, root: &str) -> Vec<DiagnosticRow> {
        self.files
            .iter()
            .flat_map(|(path, items)| {
                let shown = path.strip_prefix(root).and_then(|rest| rest.strip_prefix('/')).filter(|_| !root.is_empty()).unwrap_or(path);
                items.iter().map(move |diagnostic| {
                    let DiagnosticPosition { line, character } = diagnostic.range.start;
                    DiagnosticRow {
                        severity: match diagnostic.severity {
                            Some(LSP_WARNING_SEVERITY) => Severity::Warning,
                            Some(LSP_INFORMATION_SEVERITY) => Severity::Info,
                            Some(LSP_HINT_SEVERITY) => Severity::Hint,
                            _ => Severity::Error,
                        },
                        message: diagnostic.message.replace('\n', " ").into(),
                        location_label: format!("{shown}:{}:{}", line + 1, character + 1).into(),
                        path: path.clone().into(),
                        line: u32::try_from(line + 1).unwrap_or(u32::MAX),
                    }
                })
            })
            .collect()
    }
}

struct ProblemsPanel {
    model: Entity<Model>,
    workspace: String,
    root: String,
    is_portuguese: bool,
    problems: Problems,
    diagnostic_rows: std::rc::Rc<Vec<DiagnosticRow>>,
    load: Option<Task<()>>,
    _events: Subscription,
}

const LSP_WARNING_SEVERITY: u8 = 2;
const LSP_INFORMATION_SEVERITY: u8 = 3;
const LSP_HINT_SEVERITY: u8 = 4;

fn diagnostic_scope(model: &Model) -> (String, String, bool) {
    let workspace = model.store.workspace_scope();
    let root = workspace.active_folder().and_then(|folder| folder["path"].as_str());
    (
        workspace.id().to_owned(),
        root.unwrap_or_default().to_owned(),
        model.store.locale() == "pt",
    )
}

impl ProblemsPanel {
    fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let _events = cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| match event {
            ModelEvent::Changed(changed) if changed.snapshot => this.sync(cx),
            ModelEvent::Other(name, payload) if name == "plugin" && payload["id"] == "lsp" && payload["name"] == "diagnostics" => {
                let diagnostic_event = &payload["payload"];
                if diagnostic_event["workspaceId"].as_str() == Some(this.workspace.as_str())
                    && let Some(path) = diagnostic_event["path"].as_str()
                {
                    this.problems.receive_live_diagnostics(path.to_owned(), &diagnostic_event["diagnostics"]);
                    this.refresh(cx);
                }
            }
            _ => {}
        });
        let (workspace, root, is_portuguese) = diagnostic_scope(model.read(cx));
        let mut this = Self { model, workspace, root, is_portuguese, problems: Problems::default(), diagnostic_rows: Default::default(), load: None, _events };
        this.request_initial_diagnostics(cx);
        this
    }

    fn sync(&mut self, cx: &mut Context<Self>) {
        let (workspace, root, is_portuguese) = diagnostic_scope(self.model.read(cx));
        let has_workspace_changed = workspace != self.workspace;
        if !has_workspace_changed && root == self.root && is_portuguese == self.is_portuguese {
            return;
        }
        (self.workspace, self.root, self.is_portuguese) = (workspace, root, is_portuguese);
        if has_workspace_changed {
            self.request_initial_diagnostics(cx);
        }
        self.refresh(cx);
    }

    fn request_initial_diagnostics(&mut self, cx: &mut Context<Self>) {
        self.problems = Problems { paths_updated_during_load: Some(HashSet::new()), ..Problems::default() };
        let answer = self.model.read(cx).call("plugin", json!({"id": "lsp", "name": "problems"}), cx);
        self.load = Some(cx.spawn(async move |this, cx| {
            let answer = answer.await.unwrap_or_default();
            let _ = this.update(cx, |this, cx| {
                this.problems.merge_initial_diagnostics(&answer);
                this.refresh(cx);
            });
        }));
        self.refresh(cx);
    }

    fn refresh(&mut self, cx: &mut Context<Self>) {
        self.diagnostic_rows = self.problems.diagnostic_rows(&self.root).into();
        cx.notify();
    }
}

impl Render for ProblemsPanel {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        let base = div().size_full().p(px(4.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line);
        if self.diagnostic_rows.is_empty() {
            let text = pick(if self.is_portuguese { "pt" } else { "en" }, "Nenhum problema", "No problems");
            return base.child(div().p(px(8.)).text_color(theme.subtle).child(text));
        }
        let diagnostic_rows = self.diagnostic_rows.clone();
        let model = self.model.clone();
        base.child(
            uniform_list("problems", diagnostic_rows.len(), move |range, _, cx| {
                let theme = Theme::global(cx);
                range
                    .map(|index| render_problem_row(index, &diagnostic_rows[index], &model, theme))
                    .collect()
            })
            .size_full(),
        )
    }
}

fn render_problem_row(index: usize, row: &DiagnosticRow, model: &Entity<Model>, theme: &Theme) -> Stateful<Div> {
    let (icon_name, color) = match row.severity {
        Severity::Error => ("CircleAlert", theme.error),
        Severity::Warning => ("TriangleAlert", theme.warning),
        Severity::Info => ("Info", theme.info),
        Severity::Hint => ("Info", theme.subtle),
    };
    let hover = theme.hover;
    let (model, path, line) = (model.clone(), row.path.to_string(), row.line);
    div()
        .id(index)
        .cursor_pointer()
        .on_click(move |_, _, cx| {
            open_document(DocumentRef { path: path.clone(), line: Some(line), reveal: false }, &model, cx)
        })
        .h(theme.control.sm)
        .w_full()
        .px(px(8.))
        .flex()
        .items_center()
        .gap(px(8.))
        .rounded(theme.radius_md)
        .hover(move |style| style.bg(hover))
        .child(kit::icon(icon_name, theme.icon.sm, color))
        .child(div().flex_1().min_w_0().truncate().child(row.message.clone()))
        .child(
            div()
                .flex_shrink_0()
                .font_family(theme.mono.clone())
                .text_size(theme.text_xs.size)
                .text_color(theme.subtle)
                .child(row.location_label.clone()),
        )
}

pub fn view(model: Entity<Model>, _window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| ProblemsPanel::new(model, cx)).into()
}

#[cfg(test)]
mod tests {
    use super::{Problems, Severity};
    use serde_json::json;
    use std::collections::HashSet;

    fn diagnostic(message: &str, severity: Option<u8>) -> serde_json::Value {
        json!({"range": {"start": {"line": 11, "character": 3}, "end": {"line": 11, "character": 4}},
            "severity": severity, "message": message})
    }

    #[test]
    fn diagnostics_become_rows_by_file_with_one_based_positions() {
        let mut problems = Problems::default();
        problems.replace_file_diagnostics("/w/b.ts".into(), &json!([diagnostic("b", Some(2))]));
        problems.replace_file_diagnostics("/other/a.ts".into(), &json!([diagnostic("a", None), diagnostic("hint", Some(4))]));
        let diagnostic_rows = problems.diagnostic_rows("/w");
        let shown: Vec<_> = diagnostic_rows.iter().map(|row| (row.location_label.as_ref(), row.severity)).collect();
        assert_eq!((diagnostic_rows[2].path.as_ref(), diagnostic_rows[2].line), ("/w/b.ts", 12));
        assert_eq!(shown, [
            ("/other/a.ts:12:4", Severity::Error),
            ("/other/a.ts:12:4", Severity::Hint),
            ("b.ts:12:4", Severity::Warning),
        ]);
        problems.replace_file_diagnostics("/other/a.ts".into(), &json!([]));
        assert_eq!(problems.diagnostic_rows("/w").len(), 1);
        assert_eq!(problems.diagnostic_rows("/")[0].location_label.as_ref(), "/w/b.ts:12:4");
    }

    #[test]
    fn a_late_snapshot_does_not_undo_a_live_report() {
        let mut problems = Problems { paths_updated_during_load: Some(HashSet::new()), ..Problems::default() };
        problems.receive_live_diagnostics("/w/a.ts".into(), &json!([]));
        problems.merge_initial_diagnostics(&json!({"/w/a.ts": [diagnostic("old", Some(1))], "/w/b.ts": [diagnostic("b", Some(3))]}));
        let diagnostic_rows = problems.diagnostic_rows("/w");
        assert_eq!(diagnostic_rows.len(), 1);
        assert_eq!(diagnostic_rows[0].location_label.as_ref(), "b.ts:12:4");
    }
}
