use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{Rope, RopeExt as _};
use gpui_kit::component::notification::Notification;
use gpui_kit::*;
use serde_json::{Value, json};

use super::{Client, EditorPreferences, FileTab, replace_keeping_view};
use crate::design::i18n::pick;
use crate::screens::files::{lsp, references, review};

mod model;
mod overlay;

use model::{Annotations, Hint, Lens, Options, Refresh, group_hints, group_lenses, hint_text_with_edits};

pub(super) use overlay::annotation_overlay;

const EDIT_DEBOUNCE: Duration = Duration::from_millis(300);

#[derive(Default)]
pub(super) struct EditorAnnotations {
    visible: Rc<Annotations>,
    refresh: Option<Refresh>,
    options: Options,
}

impl EditorAnnotations {
    pub(super) fn new(preferences: &EditorPreferences) -> Self {
        Self {
            options: annotation_options(preferences),
            ..Default::default()
        }
    }
}

fn annotation_options(preferences: &EditorPreferences) -> Options {
    Options {
        lenses: preferences.code_lens,
        hints: preferences.inlay_hints,
    }
}

impl FileTab {
    pub(super) fn sync_annotation_preferences(&mut self, preferences: &EditorPreferences, cx: &mut Context<Self>) {
        let options = annotation_options(preferences);
        if self.annotations.options != options {
            self.annotations.options = options;
            self.refresh_lsp_later(Duration::ZERO, cx);
        }
    }

    pub(super) fn refresh_annotations_after_edit(&mut self, cx: &mut Context<Self>) {
        self.refresh_lsp_later(EDIT_DEBOUNCE, cx);
    }

    pub(super) fn clear_annotations(&mut self, cx: &mut Context<Self>) {
        self.lsp_timer = None;
        if !self.annotations.visible.lenses.is_empty() || !self.annotations.visible.hints.is_empty() {
            self.show_annotations(Annotations::default(), cx);
        }
    }

    pub(super) fn refresh_lsp_later(&mut self, after: Duration, cx: &mut Context<Self>) {
        self.clear_annotations(cx);
        if self.lsp.is_none() {
            return;
        }
        let refresh = Refresh::schedule(self.annotations.refresh, Instant::now(), after);
        self.annotations.refresh = Some(refresh);
        let generation = self.load_generation;
        self.lsp_timer = Some(cx.spawn(async move |this, cx| {
            let remaining = refresh.remaining(Instant::now());
            if !remaining.is_zero() {
                cx.background_executor().timer(remaining).await;
            }
            let Ok(Some(request)) = this.update(cx, |tab, cx| tab.request_annotations(cx)) else {
                return;
            };
            let annotations = request.finish(cx).await;
            let _ = this.update(cx, |tab, cx| {
                if tab.annotations.refresh == Some(refresh) && tab.load_generation == generation {
                    tab.show_annotations(annotations, cx);
                }
            });
        }));
    }

    fn request_annotations(&self, cx: &App) -> Option<AnnotationRequest> {
        let (editor, client) = self.language_server()?;
        let rope = editor.read(cx).text().clone();
        client.sync(&rope.to_string(), cx);
        let options = self.annotations.options;
        if !options.lenses && !options.hints {
            return None;
        }
        Some(AnnotationRequest::new(client, self.path.clone(), rope, options, cx))
    }

    fn show_annotations(&mut self, annotations: Annotations, cx: &mut Context<Self>) {
        let lens_rows_changed = self.annotations.visible.lenses.keys().ne(annotations.lenses.keys());
        self.annotations.visible = Rc::new(annotations);
        if lens_rows_changed {
            review::refresh_spacers(self, cx);
        }
        cx.notify();
    }

    pub(in crate::screens::files) fn code_lens_rows(&self) -> impl Iterator<Item = usize> + '_ {
        self.annotations.visible.lenses.keys().copied()
    }

    fn activate_lens(&mut self, lens: &Lens, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(position) = lens.reference_position() {
            let Some(editor) = &self.editor else { return };
            let anchor = references::LensReferences::new(self.path.clone(), position, &lens.command);
            let focus = editor.focus_handle(cx);
            window.defer(cx, move |window, cx| focus.dispatch_action(&anchor, window, cx));
            return;
        }
        let Some(client) = &self.lsp else { return };
        let command = client.request("codeLensExecute", json!({ "path": self.path, "command": lens.command }), cx);
        let snapshot = (self.load_generation, self.revision);
        cx.spawn_in(window, async move |this, cx| {
            let reply = command.await;
            let _ = this.update_in(cx, |tab, window, cx| tab.finish_lens(reply, snapshot, window, cx));
        })
        .detach();
    }

    fn finish_lens(&mut self, reply: Result<Value, String>, snapshot: (u64, u64), window: &mut Window, cx: &mut Context<Self>) {
        let edits = match reply {
            Ok(edits) => edits,
            Err(error) => return window.push_notification(Notification::error(error), cx),
        };
        if edits.as_object().is_some_and(|edits| edits.keys().any(|path| path != &self.path)) {
            let locale = self.model.read(cx).store.locale();
            window.push_notification(
                Notification::info(pick(
                    locale,
                    "O comando retornou edições em outros arquivos.",
                    "The command returned edits in other files.",
                )),
                cx,
            );
        }
        if snapshot != (self.load_generation, self.revision) {
            return;
        }
        if self.takes_edits()
            && let (Some(editor), Some(text), Some(edits)) = (self.editor.as_ref(), self.text(cx), edits[&self.path].as_array())
        {
            let updated = lsp::apply_edits(&text, edits);
            if updated != text {
                replace_keeping_view(editor, updated, window, cx);
                return;
            }
        }
        self.refresh_lsp_later(Duration::ZERO, cx);
    }

    fn apply_hint(&mut self, hint: &Hint, window: &mut Window, cx: &mut Context<Self>) {
        if !self.takes_edits() {
            return;
        }
        let Some(client) = &self.lsp else { return };
        let request = if hint.raw["textEdits"].is_array() {
            Task::ready(Ok(hint.raw.clone()))
        } else {
            client.request("inlayHintResolve", json!({ "path": self.path, "hint": hint.raw }), cx)
        };
        let snapshot = (self.load_generation, self.revision);
        cx.spawn_in(window, async move |this, cx| {
            let Ok(resolved) = request.await else { return };
            let _ = this.update_in(cx, |tab, window, cx| {
                if snapshot == (tab.load_generation, tab.revision)
                    && tab.annotations.options.hints
                    && tab.takes_edits()
                    && let (Some(editor), Some(text)) = (tab.editor.as_ref(), tab.text(cx))
                    && let Some(edited) = hint_text_with_edits(&text, &resolved)
                {
                    replace_keeping_view(editor, edited, window, cx);
                }
            });
        })
        .detach();
    }
}

struct AnnotationRequest {
    client: Rc<Client>,
    path: String,
    rope: Rope,
    lenses: Task<Result<Value, String>>,
    hints: Task<Result<Value, String>>,
}

impl AnnotationRequest {
    fn new(client: Rc<Client>, path: String, rope: Rope, options: Options, cx: &App) -> Self {
        let lenses = if options.lenses {
            client.request("codeLens", json!({ "path": path }), cx)
        } else {
            Task::ready(Ok(Value::Null))
        };
        let hints = if options.hints {
            let (line, character) = lsp::lsp_position(&rope, rope.len());
            let range = json!({ "start": { "line": 0, "character": 0 }, "end": { "line": line, "character": character } });
            client.request("inlayHint", json!({ "path": path, "range": range }), cx)
        } else {
            Task::ready(Ok(Value::Null))
        };
        Self {
            client,
            path,
            rope,
            lenses,
            hints,
        }
    }

    async fn finish(self, cx: &AsyncApp) -> Annotations {
        let Self {
            client,
            path,
            rope,
            lenses,
            hints,
        } = self;
        let lenses = annotation_list(lenses.await);
        let lenses = cx.update(|cx| {
            lenses
                .into_iter()
                .map(|lens| {
                    if lens["command"].is_object() {
                        Task::ready(Ok(lens))
                    } else {
                        client.request("codeLensResolve", json!({ "path": path, "lens": lens }), cx)
                    }
                })
                .collect::<Vec<_>>()
        });
        let lenses = futures::future::join_all(lenses).await.into_iter().filter_map(Result::ok).collect();
        Annotations {
            lenses: group_lenses(lenses, rope.lines_len()),
            hints: group_hints(annotation_list(hints.await), &rope),
        }
    }
}

fn annotation_list(reply: Result<Value, String>) -> Vec<Value> {
    match reply {
        Ok(Value::Array(annotations)) => annotations,
        _ => Vec::new(),
    }
}
