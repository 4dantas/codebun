use super::*;
use super::frame::RenderContext;
use super::options::MAX_NUMBERED_OPTIONS;
use crate::design::art::engine_mark;
use crate::design::kit::focus_ring;
use crate::shell::dialogs::{activate, badge, busy_indicator, close_button};
use crate::design::kit;
use crate::design::theme::Theme;
use gpui_kit::base::{Button, SelectableText, actions::Confirm};
use gpui_kit::component::clipboard::Clipboard;
use gpui_kit::component::{Sizable as _, Size as ControlSize};
use gpui_kit::prelude::FluentBuilder as _;

const FOOTER_BUTTON_PADDING: Pixels = px(12.);
const SURFACE_PADDING: Pixels = px(16.);
const MAX_SUBMIT_LABEL_WIDTH: Pixels = px(220.);
const MAX_CONTEXT_HEIGHT_FRACTION: f32 = 0.38;

pub(crate) struct QuestionLayout<'a> {
    pub(crate) locale: &'a str,
    pub(crate) frame: Frame,
    pub(crate) theme: &'a Theme,
}

pub(crate) struct QueueStatus {
    pub(crate) queued: usize,
    pub(crate) sending: bool,
}

impl QuestionDialog {
    pub(crate) fn body(
        &self,
        view: &WeakEntity<Dialogs>,
        QuestionLayout { locale, frame, theme }: QuestionLayout<'_>,
        window: &Window,
        cx: &App,
    ) -> impl IntoElement + use<> {
        let context = RenderContext { view, locale, theme, is_stacked: frame.is_stacked };
        let footer_height = theme.control.sm + SURFACE_PADDING * 1.5;
        self.answer_controls(view)
            .max_h(frame.height - footer_height)
            .child(self.render_header(&context))
            .children(self.render_context(&context, frame))
            .child(self.render_content(&context, window, cx))
    }

    pub(super) fn answer_controls(&self, view: &WeakEntity<Dialogs>) -> Stateful<Div> {
        let number_keys = view.clone();
        let enter = view.clone();
        div()
            .id("codebun-question-body")
            .track_focus(&self.body)
            .flex()
            .flex_col()
            .on_key_down(move |event, window, cx| handle_question_key(event, &number_keys, window, cx))
            .on_action(move |_: &Confirm, window, cx| {
                let _ = enter.update(cx, |this, cx| this.confirm_step(window, cx));
            })
    }

    fn render_header(&self, context: &RenderContext) -> Div {
        let theme = context.theme;
        let engine = theme.agents.name(&self.request.engine);
        let name = self
            .request
            .task_name
            .as_deref()
            .unwrap_or_else(|| pick(context.locale, "agente principal", "principal agent"));
        div()
            .flex()
            .flex_shrink_0()
            .items_start()
            .gap(px(8.))
            .p(SURFACE_PADDING)
            .pb(px(12.))
            .border_b_1()
            .border_color(theme.line)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .child(
                        div()
                            .id("codebun-dialog-title")
                            .role(Role::Heading)
                            .truncate()
                            .font_weight(FontWeight::MEDIUM)
                            .text_size(theme.text_md.size)
                            .line_height(theme.text_md.line)
                            .child(self.request.title.clone()),
                    )
                    .child(
                        div()
                            .flex()
                            .items_center()
                            .gap(px(6.))
                            .text_color(theme.muted)
                            .text_size(theme.text_sm.size)
                            .line_height(theme.text_sm.line)
                            .child(engine_mark(&self.request.engine, theme.icon.sm.into(), theme))
                            .child(div().min_w_0().truncate().child(format!("{engine} · {name}"))),
                    ),
            )
            .child(
                div()
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(8.))
                    .child(self.render_copy_button(context.locale))
                    .child(close_button(context.view, context.locale, theme)),
            )
    }

    pub(super) fn resolve_clipboard_text(&self) -> &str {
        if self.request.detail.is_empty() {
            &self.request.questions[self.step].question
        } else {
            &self.request.detail
        }
    }

    fn render_copy_button(&self, locale: &str) -> Clipboard {
        let copy_label = pick(locale, "Copiar conteúdo", "Copy contents");
        let button_id = format!("codebun-question-copy-{}-{}", self.request.id, self.step);
        Clipboard::new(SharedString::from(button_id))
            .with_size(ControlSize::Small)
            .accessibility_label(copy_label)
            .tooltip(copy_label)
            .value(self.resolve_clipboard_text().to_owned())
    }

    fn render_content(&self, context: &RenderContext, window: &Window, cx: &App) -> impl IntoElement + use<> {
        div()
            .id(("codebun-question-answers", self.step))
            .overflow_y_scroll()
            .min_w_0()
            .min_h_0()
            .flex_1()
            .p(SURFACE_PADDING)
            .flex()
            .flex_col()
            .gap(px(14.))
            .children(self.render_answers(context, window, cx))
    }

    fn render_context(&self, context: &RenderContext, frame: Frame) -> Option<impl IntoElement + use<>> {
        let theme = context.theme;
        let detail = self.context.clone()?;
        let title = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .font_weight(FontWeight::MEDIUM)
            .child(kit::icon("Layers", theme.icon.md, theme.muted))
            .child(pick(context.locale, "Contexto", "Context"));
        Some(
            div()
                .id("codebun-question-context")
                .flex_shrink_0()
                .max_h(frame.height * MAX_CONTEXT_HEIGHT_FRACTION)
                .overflow_y_scroll()
                .p(SURFACE_PADDING)
                .bg(theme.raised)
                .border_b_1()
                .border_color(theme.line)
                .child(div().flex().flex_col().gap(px(10.)).child(title).child(detail)),
        )
    }

    fn render_answers(&self, context: &RenderContext, window: &Window, cx: &App) -> Vec<AnyElement> {
        let theme = context.theme;
        if self.request.is_secret() {
            return self.render_secret_answers(context, window, cx);
        }
        let steps = (self.answers.len() > 1).then(|| self.render_steps(context, window).into_any_element());
        let answer = div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(self.render_options(context, window))
            .children(self.render_field(context, window, cx));
        [
            steps,
            Some(self.render_prompt(theme).into_any_element()),
            Some(answer.into_any_element()),
        ]
        .into_iter()
        .flatten()
        .collect()
    }

    pub(super) fn context_button(&self, context: &RenderContext) -> Button {
        let theme = context.theme;
        let view = context.view.clone();
        let (icon, label) = if self.is_context_open {
            ("ChevronDown", pick(context.locale, "Ocultar contexto", "Hide context"))
        } else {
            ("ChevronRight", pick(context.locale, "Ver contexto", "Show context"))
        };
        activate(
            Button::new("codebun-question-toggle-context")
                .accessibility_label(label)
                .aria_toggled(self.is_context_open.into())
                .h(theme.control.sm)
                .gap(px(6.))
                .text_color(theme.muted)
                .text_size(theme.text_sm.size)
                .hover(|style| style.text_color(theme.fg))
                .focus_visible(|style| style.shadow(focus_ring(theme)))
                .child(kit::icon(icon, theme.icon.sm, theme.muted))
                .child(label),
            move |_, window, cx| change_question(&view, window, cx, |question, _, _| {
                question.is_context_open = !question.is_context_open;
            }),
        )
    }

    fn render_secret_answers(&self, context: &RenderContext, window: &Window, cx: &App) -> Vec<AnyElement> {
        let theme = context.theme;
        let request = div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .child(self.render_prompt(theme))
            .children(self.render_secret_purpose(theme));
        [
            Some(request.into_any_element()),
            self.render_saved_secrets(context).map(IntoElement::into_any_element),
            self.render_field(context, window, cx).map(IntoElement::into_any_element),
            self.render_secret_retention(context).map(IntoElement::into_any_element),
            self.render_private_target(context).map(IntoElement::into_any_element),
        ]
        .into_iter()
        .flatten()
        .collect()
    }

    fn render_secret_purpose(&self, theme: &Theme) -> Option<Div> {
        (self.request.is_secret() && !self.request.detail.is_empty()).then(|| {
            div().text_color(theme.muted).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(
                SelectableText::new(
                    SharedString::from(format!("codebun-question-detail-{}", self.request.id)),
                    self.request.detail.clone(),
                ),
            )
        })
    }

    fn render_prompt(&self, theme: &Theme) -> Div {
        let (prompt, support) = split_prompt(&self.request.questions[self.step].question);
        let selectable = |part: &str, text: &str| {
            SelectableText::new(
                SharedString::from(format!("codebun-question-{part}-{}-{}", self.request.id, self.step)),
                text.to_owned(),
            )
        };
        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .text_size(theme.text_lg.size)
                    .line_height(theme.text_lg.line)
                    .child(selectable("prompt", prompt)),
            )
            .children(support.map(|support| div().text_color(theme.muted).child(selectable("support", support))))
    }

    pub(crate) fn footer(
        &self,
        view: &WeakEntity<Dialogs>,
        locale: &str,
        QueueStatus { queued, sending }: QueueStatus,
        theme: &Theme,
    ) -> impl IntoElement + use<> {
        let is_last_step = self.step + 1 == self.answers.len();
        let has_several_steps = self.answers.len() > 1;
        let is_complete = self.complete();
        div()
            .flex()
            .items_center()
            .flex_wrap()
            .gap(px(8.))
            .px(SURFACE_PADDING)
            .py(px(12.))
            .border_t_1()
            .border_color(theme.line)
            .when(queued != 0, |row| row.child(badge(describe_queue(queued, locale), false, theme)))
            .child(self.render_answer_later(view, locale, theme))
            .child(div().flex_1())
            .when(has_several_steps, |row| {
                row.child(self.render_back(view, locale, theme))
                    .when(!is_last_step, |row| row.child(self.render_next(view, locale, theme)))
            })
            .when(is_last_step, |row| {
                row.child(render_submit(
                    view,
                    SubmitState { label: self.submit_label(locale), locale, is_complete, is_sending: sending },
                    theme,
                ))
            })
    }

    fn render_answer_later(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme) -> Button {
        let later = view.clone();
        let is_secret = self.request.is_secret();
        activate(
            footer_button("codebun-question-later", false, true, theme)
                .track_focus(&self.later)
                .ml(-FOOTER_BUTTON_PADDING)
                .when(!is_secret, |button| button.child(kit::icon("Clock", theme.icon.sm, theme.muted)))
                .child(if is_secret {
                    pick(locale, "Cancelar", "Cancel")
                } else {
                    pick(locale, "Responder depois", "Answer later")
                }),
            move |_, window, cx| {
                let _ = later.update(cx, |this, cx| {
                    if is_secret {
                        this.dismiss(false, window, cx);
                    } else {
                        this.defer_question(window, cx);
                    }
                });
            },
        )
    }

    pub(super) fn render_back(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme) -> Button {
        let back = view.clone();
        let step = self.step;
        activate(
            footer_button("codebun-question-back", false, false, theme)
                .track_focus(&self.back)
                .disabled(step == 0)
                .child(kit::icon("ChevronLeft", theme.icon.sm, theme.fg))
                .child(pick(locale, "Anterior", "Back")),
            move |_, window, cx| {
                let _ = back.update(cx, |this, cx| {
                    if let Some(question) = &mut this.question {
                        question.go(step.saturating_sub(1), window, cx);
                    }
                });
            },
        )
    }

    pub(super) fn render_next(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme) -> Button {
        let next = view.clone();
        let step = self.step;
        let is_answered = self.answered(step);
        activate(
            footer_button("codebun-question-next", is_answered, false, theme)
                .disabled(self.request.is_visual() && !is_answered)
                .track_focus(&self.next)
                .child(pick(locale, "Próxima", "Next"))
                .child(kit::icon("CornerDownLeft", theme.icon.sm, if is_answered {
                        theme.on_accent
                    } else {
                        theme.fg
                    })),
            move |_, window, cx| {
                let _ = next.update(cx, |this, cx| {
                    if let Some(question) = &mut this.question {
                        question.go(step + 1, window, cx);
                    }
                });
            },
        )
    }
}

pub(crate) struct SubmitState<'a> {
    pub(crate) label: SharedString,
    pub(crate) locale: &'a str,
    pub(crate) is_complete: bool,
    pub(crate) is_sending: bool,
}

pub(super) fn render_submit(
    view: &WeakEntity<Dialogs>,
    SubmitState { label, locale, is_complete, is_sending }: SubmitState<'_>,
    theme: &Theme,
) -> Button {
    let send = view.clone();
    activate(
        footer_button("codebun-question-send", true, false, theme)
            .disabled(!is_complete || is_sending)
            .when(is_sending, |button| {
                button.child(busy_indicator(pick(locale, "Enviando", "Sending"), theme))
            })
            .child(div().max_w(theme.scale_with_text(MAX_SUBMIT_LABEL_WIDTH)).truncate().child(label))
            .child(kit::icon("CornerDownLeft", theme.icon.sm, theme.on_accent)),
        move |_, window, cx| {
            let _ = send.update(cx, |this, cx| this.submit(window, cx));
        },
    )
}

fn describe_queue(queued: usize, locale: &str) -> String {
    match locale {
        "es" => format!("+{queued} en espera"),
        "de" => format!("+{queued} in der Warteschlange"),
        "fr" => format!("+{queued} en attente"),
        "pt" => format!("+{queued} aguardando"),
        _ => format!("+{queued} waiting"),
    }
}

pub(super) fn split_prompt(question: &str) -> (&str, Option<&str>) {
    let whole = (question, None);
    let Some(end) = question.find('?').map(|mark| mark + 1) else { return whole };
    let (prompt, rest) = question.split_at(end);
    let support = rest.trim();
    if support.is_empty() || support.contains('?') || !rest.starts_with(char::is_whitespace) {
        return whole;
    }
    (prompt, Some(support))
}

fn handle_question_key(event: &KeyDownEvent, view: &WeakEntity<Dialogs>, window: &mut Window, cx: &mut App) {
    let _ = view.update(cx, |this, cx| {
        let Some(question) = &mut this.question else { return };
        if event.keystroke.key == "escape" && question.request.is_visual() {
            this.defer_question(window, cx);
            window.prevent_default();
            cx.stop_propagation();
            return;
        }
        if question.is_typing(window, cx) {
            return;
        }
        let modifiers = &event.keystroke.modifiers;
        let key = event.keystroke.key.as_str();
        if key == "enter" && modifiers.secondary(cx) && !modifiers.shift {
            this.submit(window, cx);
        } else if !modifiers.modified() {
            match key {
                "up" | "left" => question.focus_neighbour(false, window, cx),
                "down" | "right" => question.focus_neighbour(true, window, cx),
                _ => {
                    if let Ok(digit @ 1..=MAX_NUMBERED_OPTIONS) = key.parse::<usize>() {
                        question.select(digit - 1, window, cx);
                    }
                }
            }
        }
    });
}

impl QuestionDialog {
    fn is_typing(&self, window: &Window, cx: &App) -> bool {
        let is_note_focused = self.previews[self.step]
            .as_ref()
            .is_some_and(|preview| preview.note.focus_handle(cx).is_focused(window));
        is_note_focused || self.controls[self.step].field.focus_handle(cx).is_some_and(|focus| focus.is_focused(window))
    }

}

pub(super) fn footer_button(id: &'static str, primary: bool, ghost: bool, theme: &Theme) -> Button {
    let (background, text, hover) = if primary {
        (theme.accent, theme.on_accent, theme.accent_hover)
    } else if ghost {
        (theme.overlay, theme.muted, theme.hover)
    } else {
        (theme.active, theme.fg, theme.hover)
    };
    Button::new(id)
        .h(theme.control.sm)
        .flex_shrink_0()
        .px(FOOTER_BUTTON_PADDING)
        .gap(px(6.))
        .rounded(theme.radius_pill)
        .line_height(theme.text_base.line)
        .text_color(text)
        .bg(background)
        .hover(|style| style.bg(hover))
        .focus_visible(|style| style.shadow(focus_ring(theme)))
        .styles(|styles| styles.disabled(|style| style.opacity(0.5)))
}
