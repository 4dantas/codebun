use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::{Diff, DiffAnnotation, DiffLinePosition, DiffLineRange, DiffSide, DiffState};
use gpui_kit::component::input::{InputEvent, Textarea, TextareaState};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Disableable as _, Sizable as _};
use gpui_kit::*;
use serde_json::json;

use super::context::{basename, text_attachment};
use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

#[derive(Clone)]
pub enum Target {
    Composer { origin: Option<String> },
    Field(WeakEntity<TextareaState>),
}

struct Draft {
    range: DiffLineRange,
    code: String,
    field: Entity<TextareaState>,
    _enter: Subscription,
}

pub struct LineComments {
    model: Entity<Model>,
    state: Entity<DiffState>,
    target: Target,
    draft: Option<Draft>,
}

const DRAFT: &str = "line-comment-draft";

pub(crate) struct AnnotatedDiff {
    pub(crate) diff: Diff,
    pub(crate) extra: Vec<DiffAnnotation>,
}

impl LineComments {
    pub fn new(model: Entity<Model>, state: Entity<DiffState>, target: Target, cx: &mut App) -> Entity<Self> {
        cx.new(|_| Self { model, state, target, draft: None })
    }

    pub fn set_target(&mut self, target: Target) {
        self.target = target;
    }

    pub fn typing(&self, window: &Window, cx: &App) -> bool {
        self.draft.as_ref().is_some_and(|draft| draft.field.read(cx).focus_handle(cx).is_focused(window))
    }

    pub fn wire(
        this: &Entity<Self>,
        AnnotatedDiff { diff, extra }: AnnotatedDiff,
        render: impl Fn(&DiffAnnotation, &mut Window, &mut App) -> AnyElement + 'static,
        cx: &App,
    ) -> Diff {
        let mut annotations = extra;
        if let Some(draft) = &this.read(cx).draft {
            let range = &draft.range;
            annotations.push(DiffAnnotation::line(DRAFT, DiffLinePosition::new(range.path().clone(), range.end_side(), range.end())));
        }
        let (start, field) = (this.downgrade(), this.downgrade());
        diff.annotations(annotations)
            .on_add_annotation(move |range, window, cx| {
                let _ = start.update(cx, |this, cx| this.start(range.clone(), window, cx));
            })
            .render_annotation(move |annotation, window, cx| match annotation.id() {
                ElementId::Name(name) if name.as_ref() == DRAFT => {
                    field.upgrade().map_or_else(|| div().into_any_element(), |this| this.update(cx, |this, cx| this.field(cx)))
                }
                _ => render(annotation, window, cx),
            })
    }

    fn start(&mut self, range: DiffLineRange, window: &mut Window, cx: &mut Context<Self>) {
        self.state.update(cx, |state, cx| state.set_selected_lines(Some(range.clone()), cx));
        let code = self.state.read(cx).selected_text(cx);
        let locale = self.locale(cx);
        let field = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(2, 8)
                .submit_on_enter(true)
                .placeholder(pick(locale, "Comente estas linhas", "Comment on these lines"))
        });
        let _enter = cx.subscribe_in(&field, window, |this, _, event: &InputEvent, window, cx| {
            if let InputEvent::PressEnter { shift: false, .. } = event {
                this.submit(window, cx);
            }
        });
        field.update(cx, |field, cx| field.focus(window, cx));
        self.draft = Some(Draft { range, code, field, _enter });
        cx.notify();
    }

    fn cancel(&mut self, cx: &mut Context<Self>) {
        self.draft = None;
        self.state.update(cx, |state, cx| state.set_selected_lines(None, cx));
        cx.notify();
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(draft) = &self.draft else { return };
        let comment = draft.field.read(cx).value().trim().to_owned();
        if comment.is_empty() {
            return;
        }
        let locale = self.locale(cx);
        match &self.target {
            Target::Composer { origin } => {
                let (name, text) = chip_name_and_agent_text(
                    locale,
                    LineComment { range: &draft.range, code: &draft.code, comment: &comment, origin: origin.as_deref() },
                );
                let draft = json!({ "text": "", "attachments": [text_attachment(&name, &text)] });
                self.model.update(cx, |_, cx| cx.emit(ModelEvent::Other("restoreDraft".into(), draft)));
                window.push_notification(Notification::info(pick(locale, "Comentário adicionado à mensagem.", "Comment added to the message.")), cx);
            }
            Target::Field(field) => {
                let (_, text) = chip_name_and_agent_text(
                    locale,
                    LineComment { range: &draft.range, code: &draft.code, comment: &comment, origin: None },
                );
                let _ = field.update(cx, |field, cx| {
                    let typed = field.value().trim_end().to_owned();
                    let next = if typed.is_empty() { text } else { format!("{typed}\n\n{text}") };
                    field.set_value(next, window, cx);
                    field.focus(window, cx);
                });
            }
        }
        self.cancel(cx);
    }

    fn field(&mut self, cx: &mut Context<Self>) -> AnyElement {
        let Some(draft) = &self.draft else { return div().into_any_element() };
        let theme = Theme::global(cx);
        let locale = self.locale(cx);
        let empty = draft.field.read(cx).value().trim().is_empty();
        div()
            .mx(px(8.))
            .my(px(4.))
            .p(px(8.))
            .flex()
            .flex_col()
            .gap(px(6.))
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line)
            .bg(theme.surface)
            .child(Textarea::new(&draft.field))
            .child(
                div()
                    .flex()
                    .justify_end()
                    .gap(px(6.))
                    .child(
                        Button::new("line-comment-cancel")
                            .xsmall()
                            .ghost()
                            .label(pick(locale, "Cancelar", "Cancel"))
                            .on_click(cx.listener(|this, _, _, cx| this.cancel(cx))),
                    )
                    .child(
                        Button::new("line-comment-add")
                            .xsmall()
                            .primary()
                            .disabled(empty)
                            .label(match self.target {
                                Target::Composer { .. } => pick(locale, "Adicionar à mensagem", "Add to message"),
                                Target::Field(_) => pick(locale, "Adicionar ao recado", "Add to the note"),
                            })
                            .on_click(cx.listener(|this, _, window, cx| this.submit(window, cx))),
                    ),
            )
            .into_any_element()
    }

    fn locale(&self, cx: &App) -> &'static str {
        self.model.read(cx).store.locale()
    }
}

struct LineComment<'a> {
    range: &'a DiffLineRange,
    code: &'a str,
    comment: &'a str,
    origin: Option<&'a str>,
}

fn chip_name_and_agent_text(l: &str, LineComment { range, code, comment, origin }: LineComment<'_>) -> (String, String) {
    let path = range.path().as_ref();
    let lines = if range.start() == range.end() { range.start().to_string() } else { format!("{}–{}", range.start(), range.end()) };
    let side = match (range.side(), range.end_side()) {
        (DiffSide::Original, DiffSide::Original) => pick(l, " (versão anterior)", " (old version)"),
        (DiffSide::Modified, DiffSide::Modified) => "",
        _ => pick(l, " (antes e depois)", " (before and after)"),
    };
    let name = format!("{} · {}:{lines}", pick(l, "Comentário", "Comment"), basename(path));
    let origin_note = origin.map(|origin| format!("{}{origin}", pick(l, ", nas alterações de ", ", in the changes of "))).unwrap_or_default();
    let head = match l {
        "pt" => format!("Comentário de revisão em `{path}`, linhas {lines}{side}{origin_note}:"),
        "es" => format!("Comentario de revisión en `{path}`, líneas {lines}{side}{origin_note}:"),
        "fr" => format!("Commentaire de révision dans `{path}`, lignes {lines}{side}{origin_note} :"),
        "de" => format!("Kommentar zur Prüfung von `{path}`, Zeilen {lines}{side}{origin_note}:"),
        _ => format!("Review comment on `{path}`, lines {lines}{side}{origin_note}:"),
    };
    let fence = if code.contains("```") { "````" } else { "```" };
    (name, format!("{head}\n\n{fence}\n{}\n{fence}\n\n{comment}", code.trim_end_matches('\n')))
}

#[cfg(test)]
mod tests {
    use super::chip_name_and_agent_text;
    use gpui_kit::component::diff::{DiffLineRange, DiffSide};

    #[test]
    fn a_comment_names_its_file_lines_and_side_and_quotes_the_code() {
        let range = DiffLineRange::new("src/cart/totals.ts", DiffSide::Modified, 12, 14);
        let (name, text) = chip_name_and_agent_text(
            "en",
            super::LineComment { range: &range, code: "a\nb\n", comment: "Clamp this.", origin: None },
        );
        assert_eq!(name, "Comment · totals.ts:12–14");
        assert_eq!(text, "Review comment on `src/cart/totals.ts`, lines 12–14:\n\n```\na\nb\n```\n\nClamp this.");
        let old = DiffLineRange::new("x.rs", DiffSide::Original, 3, 3);
        let agent_text = chip_name_and_agent_text(
            "en",
            super::LineComment { range: &old, code: "x", comment: "?", origin: Some("Bento (task t1)") },
        )
        .1;
        assert!(agent_text.starts_with("Review comment on `x.rs`, lines 3 (old version), in the changes of Bento (task t1):"));
        assert!(
            chip_name_and_agent_text("pt", super::LineComment { range: &old, code: "```x```", comment: "?", origin: None })
                .1
                .contains("linhas 3 (versão anterior):\n\n````\n```x```\n````")
        );
    }
}
