use std::time::Duration;

use gpui_kit::component::highlighter::{Diagnostic, DiagnosticSeverity};
use gpui_kit::component::input::Rope;
use gpui_kit::component::notification::Notification;
use gpui_kit::component::WindowExt as _;
use serde_json::{Value, json};

use super::syntax_errors::{SyntaxError, has_checkable_syntax, shown_diagnostics, syntax_errors};
use super::*;
use crate::screens::files::lsp::{self, Client};
use crate::screens::files::model::language;

impl FileTab {
    pub(super) fn lsp_open(&mut self, cx: &mut Context<Self>) {
        let Some(text) = self.text(cx) else { return };
        let open = self.call("plugin", json!({ "id": "lsp", "name": "open", "input": { "path": self.path, "text": text } }), cx);
        let generation = self.load_generation;
        cx.spawn(async move |this, cx| {
            let Ok(reply) = open.await else { return };
            if !reply.as_bool().unwrap_or(!reply.is_null()) {
                return;
            }
            let has_semantic_tokens = reply["semanticTokens"].as_bool().unwrap_or(false);
            this.update(cx, |this, cx| {
                let Some(editor) = this.editor.clone().filter(|_| this.load_generation == generation) else { return };
                let client = Client::new(this.model.clone(), this.path.clone(), text);
                client.attach(&editor, has_semantic_tokens, cx);
                client.sync(&editor.read(cx).value(), cx);
                this.lsp = Some(client);
                this.refresh_outline_later(Duration::ZERO, cx);
                this.refresh_lsp_later(Duration::ZERO, cx);
                this.show_diagnostics(cx);
            })
            .ok();
        })
        .detach();
    }

    pub fn lsp_close(&self, cx: &App) {
        if self.lsp.is_some() {
            self.call("plugin", json!({ "id": "lsp", "name": "close", "input": { "path": self.path } }), cx).detach();
        }
    }

    pub fn format(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Task<Result<(), String>> {
        let (Some(client), Some(editor), Some(text)) = (self.lsp.clone(), self.editor.clone(), self.text(cx)) else {
            return Task::ready(Ok(()));
        };
        if !self.editable() || self.recovery.is_some() || self.board_dirty(cx) {
            return Task::ready(Ok(()));
        }
        let format = client.format(&text, self.indent.width, !self.indent.tabs, cx);
        let snapshot = (self.load_generation, self.revision);
        cx.spawn_in(window, async move |this, cx| {
            let answer = format.await;
            this.update_in(cx, |this, window, cx| {
                let edits = match answer {
                    Ok(reply) => reply.as_array().cloned().unwrap_or_default(),
                    Err(error) => {
                        window.push_notification(Notification::error(error.clone()), cx);
                        return Err(error);
                    }
                };
                if (this.load_generation, this.revision) == snapshot && this.takes_edits() && !edits.is_empty() {
                    let Some(formatted) = lsp::checked_text(&text, &edits) else { return Ok(()) };
                    if formatted != text {
                        replace_keeping_view(&editor, formatted, window, cx);
                    }
                }
                Ok(())
            })
            .unwrap_or(Ok(()))
        })
    }

    pub(super) fn refresh_outline_later(&mut self, after: Duration, cx: &mut Context<Self>) {
        let language = language(&self.name).unwrap_or_default();
        let is_syntax_checked = has_checkable_syntax(&self.name);
        self.symbols_timer = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(after).await;
            let Ok(Some((text, snapshot, request))) = this.read_with(cx, |tab, cx| {
                let text = tab.text(cx)?;
                let request = tab.lsp.as_ref().map(|client| {
                    client.sync(&text, cx);
                    client.request("documentSymbols", json!({"path": tab.path}), cx)
                });
                Some((text, (tab.load_generation, tab.revision), request))
            }) else { return };
            let rope = Rope::from(text.as_str());
            let analysis = cx.background_executor().spawn(async move { analyze_code(language, &text, is_syntax_checked) }).await;
            this.update(cx, |tab, cx| {
                if (tab.load_generation, tab.revision) == snapshot {
                    tab.show_analysis(analysis, cx);
                }
            }).ok();
            let Some(request) = request else { return };
            let Ok(outline) = request.await else { return };
            let symbols = lsp::document_symbols(&rope, &outline);
            this.update(cx, |tab, cx| {
                if (tab.load_generation, tab.revision) == snapshot && !symbols.is_empty() {
                    tab.show_symbols(symbols, cx);
                }
            }).ok();
        }));
    }

    fn show_analysis(&mut self, analysis: CodeAnalysis, cx: &mut Context<Self>) {
        if let Some(decor) = &mut self.decorations {
            decor.set_string_and_comment_ranges(analysis.string_and_comment_ranges);
        }
        self.syntax_errors = analysis.syntax_errors;
        if self.lsp.is_none() {
            self.show_diagnostics(cx);
        }
        self.show_symbols(analysis.symbols, cx);
    }

    fn show_symbols(&mut self, symbols: Vec<Symbol>, cx: &mut Context<Self>) {
        if self.symbols != symbols {
            self.symbols = symbols;
            cx.emit(TabEvent::Symbols);
            cx.notify();
        }
        if let Some(editor) = self.editor.clone() {
            self.moved(&editor, cx);
            self.sticky.pick(&self.symbols, &editor, self.indent.width, cx);
        }
    }

    pub fn set_diagnostics(&mut self, items: &[Value], cx: &mut Context<Self>) {
        self.diagnostics = items.to_vec();
        self.show_diagnostics(cx);
    }

    pub(super) fn show_diagnostics(&mut self, cx: &mut Context<Self>) {
        self.close_diagnostic_card(cx);
        let Some(editor) = &self.editor else { return };
        let ui_locale = self.ui_locale(cx);
        let from_syntax: Vec<Value> = self.syntax_errors.iter().map(|error| error.diagnostic_json(ui_locale)).collect();
        let items = shown_diagnostics(self.lsp.is_some(), &self.diagnostics, &from_syntax);
        let text = editor.read(cx).text().clone();
        let diagnostics: Vec<Diagnostic> = items.iter().map(|diagnostic_json| editor_diagnostic(&text, diagnostic_json)).collect();
        if let Some(decor) = &self.decorations {
            let marks = items.iter().filter_map(|diagnostic_json| {
                let severity = severity_of(diagnostic_json);
                let offset_of = |end: &str| text.position_to_offset(&lsp::editor_position(&text, &diagnostic_json["range"][end]));
                (severity <= 2).then(|| (offset_of("start")..offset_of("end"), severity == 1))
            });
            decor.set_diagnostics(marks, cx);
        }
        editor.update(cx, |editor, cx| {
            if let Some(set) = editor.diagnostics_mut() {
                set.clear();
                set.extend(diagnostics);
            }
            cx.notify();
        });
    }
}

struct CodeAnalysis {
    symbols: Vec<Symbol>,
    string_and_comment_ranges: Vec<std::ops::Range<usize>>,
    syntax_errors: Vec<SyntaxError>,
}

fn analyze_code(language: &str, text: &str, is_syntax_checked: bool) -> CodeAnalysis {
    CodeAnalysis {
        symbols: symbols::symbols(language, text),
        string_and_comment_ranges: decorations::string_and_comment_ranges(language, text),
        syntax_errors: if is_syntax_checked { syntax_errors(language, text) } else { Vec::new() },
    }
}

fn severity_of(diagnostic_json: &Value) -> u64 {
    diagnostic_json.get("severity").and_then(Value::as_u64).unwrap_or(1)
}

fn editor_diagnostic(text: &Rope, diagnostic_json: &Value) -> Diagnostic {
    let range = &diagnostic_json["range"];
    let severity = match severity_of(diagnostic_json) {
        2 => DiagnosticSeverity::Warning,
        3 => DiagnosticSeverity::Info,
        4 => DiagnosticSeverity::Hint,
        _ => DiagnosticSeverity::Error,
    };
    let span = lsp::editor_position(text, &range["start"])..lsp::editor_position(text, &range["end"]);
    let diagnostic = Diagnostic::new(span, diagnostic_json["message"].as_str().unwrap_or("").to_owned()).with_severity(severity);
    match diagnostic_json.get("source").and_then(Value::as_str) {
        Some(source) => diagnostic.with_source(source.to_owned()),
        None => diagnostic,
    }
}
