use super::*;
use crate::design::art::engine_mark;
use crate::design::kit::focus_ring;
use crate::shell::dialogs::{activate, badge, busy_indicator};
use crate::design::kit;
use crate::design::theme::Theme;
use gpui_kit::base::{Button, Progress, actions::Confirm};
use gpui_kit::component::input::{Input, Textarea};
use gpui_kit::prelude::FluentBuilder as _;

const MAX_NUMBERED_OPTIONS: usize = 9;
const QUESTION_FOOTER_CLEARANCE: Pixels = px(108.);
const ANSWER_OPTION_LINE_HEIGHT: f32 = 1.43;
const MIN_QUESTION_BODY_HEIGHT: Pixels = px(48.);

impl QuestionDialog {
    pub fn body(
        &self,
        view: &WeakEntity<Dialogs>,
        locale: &str,
        limit: Pixels,
        theme: &Theme,
        window: &Window,
        cx: &App,
    ) -> impl IntoElement + use<> {
        let has_multiple_questions = self.answers.len() > 1;
        let field_focus = self.controls[self.step].field.focus_handle(cx);
        let number_keys = view.clone();
        let enter = view.clone();

        div()
            .id("codebun-question-body")
            .track_focus(&self.body)
            .mt(px(7.))
            .pb(px(3.))
            .px(px(3.))
            .mx(px(-3.))
            .max_h((limit - QUESTION_FOOTER_CLEARANCE).max(MIN_QUESTION_BODY_HEIGHT))
            .overflow_y_scroll()
            .flex()
            .flex_col()
            .gap(px(12.))
            .on_key_down(move |event, window, cx| {
                handle_question_key(event, &number_keys, field_focus.as_ref(), window, cx);
            })
            .on_action(move |_: &Confirm, window, cx| {
                let _ = enter.update(cx, |this, cx| this.submit(window, cx));
            })
            .child(self.render_requester(locale, theme))
            .when(has_multiple_questions, |body| body.child(self.render_progress(view, locale, theme, window)))
            .children(self.render_request_detail(theme))
            .child(self.render_question(view, locale, theme, window, cx))
    }

    fn render_requester(&self, locale: &str, theme: &Theme) -> Div {
        let total = self.answers.len();
        let step = self.step;
        let engine = theme.agents.name(&self.request.engine);
        let name = self
            .request
            .task_name
            .as_deref()
            .unwrap_or_else(|| pick(locale, "agente principal", "principal agent"));

        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .text_color(theme.muted)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(engine_mark(&self.request.engine, theme.icon.sm.into(), theme))
            .child(
                div()
                    .min_w_0()
                    .flex_1()
                    .truncate()
                    .child(format!("{engine} · {name}")),
            )
            .when(total > 1, |row| row.child(mono_label(format!("{}/{total}", step + 1), theme)))
    }

    fn render_progress(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme, window: &Window) -> Div {
        let total = self.answers.len();
        let answered = (0..total).filter(|&index| self.answered(index)).count();
        let count_label = if locale == "es" {
            format!("{answered} de {total} respondidas")
        } else if locale == "de" {
            format!("{answered} von {total} beantwortet")
        } else if locale == "fr" {
            format!("{answered} réponses sur {total}")
        } else if locale == "pt" {
            format!("{answered} de {total} respondidas")
        } else {
            format!("{answered} of {total} answered")
        };
        let progress = answered as f32 / total as f32;
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .child(
                Progress::new("codebun-question-progress")
                    .value(progress * 100.)
                    .accessibility_label(count_label)
                    .w_full()
                    .mt(px(4.))
                    .h(px(6.))
                    .rounded(theme.radius_pill)
                    .bg(theme.raised)
                    .child(
                        div()
                            .h_full()
                            .w(relative(progress))
                            .rounded(theme.radius_pill)
                            .bg(theme.accent),
                    ),
            )
            .child(
                div().flex().flex_wrap().gap(px(4.)).children(
                    self.request.questions.iter().enumerate().map(
                        |(index, question)| {
                            self.chip(index, question, view, theme, window)
                        },
                    ),
                ),
            )
    }

    fn render_request_detail(&self, theme: &Theme) -> Option<Div> {
        (!self.request.detail.is_empty()).then(|| {
            div()
                .rounded(theme.radius)
                .border_1()
                .border_color(theme.line_subtle)
                .bg(theme.raised.opacity(0.7))
                .px(px(12.))
                .py(px(8.))
                .text_color(theme.muted)
                .text_size(theme.text_sm.size)
                .line_height(theme.text_sm.line)
                .child(self.request.detail.clone())
        })
    }

    fn render_question(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme, window: &Window, cx: &App) -> Div {
        let question = &self.request.questions[self.step];
        div()
            .flex()
            .flex_col()
            .gap(px(4.))
            .child(
                div()
                    .font_weight(FontWeight::MEDIUM)
                    .child(question.question.clone()),
            )
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .children(question.options.iter().enumerate().map(|(index, option)| {
                        self.option(index, option, view, theme, window)
                    }))
                    .children(self.field(view, locale, theme, window, cx)),
            )
    }

    fn chip(
        &self,
        index: usize,
        question: &Question,
        view: &WeakEntity<Dialogs>,
        theme: &Theme,
        window: &Window,
    ) -> Button {
        let view = view.clone();
        let focus = &self.controls[index].chip;
        let done = self.answered(index);
        let active = self.step == index;
        let (line, fill, text) = if active {
            (theme.accent, theme.chrome, theme.fg)
        } else if done {
            (theme.line, theme.surface, theme.fg)
        } else {
            (theme.line_subtle, theme.raised, theme.subtle)
        };
        let label = question
            .header
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map_or_else(|| (index + 1).to_string(), str::to_owned);
        activate(
            Button::new(("codebun-question-step", index))
                .track_focus(focus)
                .h(theme.control.xs)
                .gap(px(4.))
                .rounded(theme.radius_pill)
                .border_1()
                .border_color(if focus.is_focused(window) {
                    theme.accent
                } else {
                    line
                })
                .bg(fill)
                .text_color(text)
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .px(px(8.))
                .when(active, |chip| chip.font_weight(FontWeight::MEDIUM))
                .hover(|style| style.text_color(theme.fg))
                .focus_visible(|style| style.shadow(focus_ring(theme)))
                .when(done, |chip| {
                    chip.child(kit::icon("Check", theme.icon.xs, theme.success))
                })
                .when(!done, |chip| {
                    chip.child(
                        div()
                            .font_family(theme.mono.clone())
                            .child((index + 1).to_string()),
                    )
                })
                .child(div().max_w(px(128.)).truncate().child(label)),
            move |enter, window, cx| {
                let _ = view.update(cx, |this, cx| {
                    if let Some(question) = &mut this.question {
                        if enter && question.complete() {
                            this.submit(window, cx);
                        } else {
                            question.go(index, window, cx);
                        }
                    }
                });
            },
        )
    }

    fn option(
        &self,
        index: usize,
        option: &str,
        view: &WeakEntity<Dialogs>,
        theme: &Theme,
        window: &Window,
    ) -> Button {
        let question = &self.request.questions[self.step];
        let answer = &self.answers[self.step];
        let is_selected = !answer.custom && answer.options.iter().any(|choice| choice == option);
        let description = question
            .descriptions
            .get(index)
            .and_then(Option::as_ref)
            .filter(|text| !text.is_empty())
            .cloned();
        let focus = &self.controls[self.step].options[index];
        let focused = focus.is_focused(window);
        let view = view.clone();

        activate(
            Button::new(("codebun-question-option", index))
                .track_focus(focus)
                .accessibility_label(option.to_owned())
                .aria_toggled(if is_selected {
                    accesskit::Toggled::True
                } else {
                    accesskit::Toggled::False
                })
                .w_full()
                .items_start()
                .justify_start()
                .gap(px(10.))
                .rounded(theme.radius)
                .border_1()
                .border_color(if is_selected || focused {
                    theme.accent
                } else {
                    theme.line_subtle
                })
                .bg(if is_selected {
                    theme.chrome
                } else {
                    theme.surface
                })
                .when(!is_selected, |button| {
                    button.hover(|style| style.border_color(theme.line).bg(theme.hover))
                })
                .focus_visible(|style| style.shadow(focus_ring(theme)))
                .line_height(theme.font_size * ANSWER_OPTION_LINE_HEIGHT)
                .px(px(12.))
                .py(px(10.))
                .child(option_marker(question.multiple, is_selected, theme))
                .child(option_label(option, description, theme))
                .when(index < MAX_NUMBERED_OPTIONS, |button| button.child(option_shortcut(index, theme))),
            move |enter, window, cx| {
                let _ = view.update(cx, |this, cx| {
                    if let Some(question) = &mut this.question {
                        if enter && question.complete() {
                            this.submit(window, cx);
                        } else {
                            question.select(index, window, cx);
                        }
                    }
                });
            },
        )
    }

    fn field(
        &self,
        view: &WeakEntity<Dialogs>,
        locale: &str,
        theme: &Theme,
        window: &Window,
        cx: &App,
    ) -> Option<Div> {
        let answer = &self.answers[self.step];
        let label = pick(locale, "Outra resposta…", "Another answer…");
        let box_style = div()
            .rounded(theme.radius)
            .border_1()
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line);
        match &self.controls[self.step].field {
            Field::None => None,
            Field::Secret(input) => {
                let focused = input.focus_handle(cx).is_focused(window);
                Some(
                    box_style
                        .border_color(if focused { theme.accent } else { theme.line })
                        .bg(theme.raised)
                        .px(px(10.))
                        .child(
                            Input::new(input)
                                .appearance(false)
                                .aria_label(self.request.questions[self.step].question.clone()),
                        ),
                )
            }
            Field::Free(input) => {
                let focused = input.focus_handle(cx).is_focused(window);
                let question = &self.request.questions[self.step];
                Some(
                    box_style
                        .border_color(if focused { theme.accent } else { theme.line })
                        .bg(theme.raised)
                        .p(px(10.))
                        .child(
                            Textarea::new(input)
                                .appearance(false)
                                .text_size(theme.text_sm.size)
                                .line_height(theme.text_sm.line)
                                .aria_label(question.question.clone()),
                        ),
                )
            }
            Field::Other(input) => {
                let view = view.clone();
                let input_handle = input.focus_handle(cx);
                Some(
                    box_style
                        .flex()
                        .items_center()
                        .gap(px(10.))
                        .border_color(if answer.custom {
                            theme.accent
                        } else {
                            theme.line_subtle
                        })
                        .bg(if answer.custom {
                            theme.chrome
                        } else {
                            theme.surface
                        })
                        .px(px(12.))
                        .py(px(8.))
                        .child(kit::icon("Pencil", theme.icon.sm, theme.subtle))
                        .child(
                            div().flex_1().min_w_0().child(
                                Input::new(input)
                                    .appearance(false)
                                    .p_0()
                                    .text_size(theme.text_sm.size)
                                    .line_height(theme.text_sm.line)
                                    .h(theme.control.sm)
                                    .aria_label(label),
                            ),
                        )
                        .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                            let _ = view.update(cx, |this, _| {
                                if let Some(question) = &mut this.question {
                                    question.answers[question.step].answer_freely();
                                }
                            });
                            input_handle.focus(window, cx);
                            window.refresh();
                        }),
                )
            }
        }
    }

    pub fn footer(
        &self,
        view: &WeakEntity<Dialogs>,
        locale: &str,
        queued: usize,
        sending: bool,
        theme: &Theme,
    ) -> impl IntoElement + use<> {
        let step = self.step;
        let total = self.answers.len();
        let complete = self.complete();
        div()
            .flex()
            .items_center()
            .flex_wrap()
            .gap(px(8.))
            .when(queued != 0, |row| {
                let label = if locale == "es" {
                    format!("+{queued} en espera")
                } else if locale == "de" {
                    format!("+{queued} in der Warteschlange")
                } else if locale == "fr" {
                    format!("+{queued} en attente")
                } else if locale == "pt" {
                    format!("+{queued} aguardando")
                } else {
                    format!("+{queued} waiting")
                };
                row.child(badge(label, false, theme))
            })
            .child(self.render_answer_later(view, locale, theme))
            .child(div().flex_1())
            .when(total > 1, |row| {
                row.child(self.render_back(view, locale, theme))
                    .when(step + 1 < total, |row| row.child(self.render_next(view, locale, theme)))
            })
            .when(step + 1 == total || complete, |row| {
                row.child(render_submit(view, locale, self.request.is_secret(), complete, sending, theme))
            })
    }

    fn render_answer_later(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme) -> Button {
        let later = view.clone();
        activate(
            footer_button("codebun-question-later", false, true, theme)
                .track_focus(&self.later)
                .child(pick(locale, "Responder depois", "Answer later")),
            move |_, window, cx| {
                let _ = later.update(cx, |this, cx| this.defer_question(window, cx));
            },
        )
    }

    fn render_back(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme) -> Button {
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

    fn render_next(&self, view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme) -> Button {
        let next = view.clone();
        let step = self.step;
        let is_answered = self.answered(step);
        activate(
            footer_button("codebun-question-next", is_answered, false, theme)
                .track_focus(&self.next)
                .child(pick(locale, "Próxima", "Next"))
                .child(kit::icon("ChevronRight", theme.icon.sm, if is_answered {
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

fn render_submit(view: &WeakEntity<Dialogs>, locale: &str, is_secret: bool, is_complete: bool, is_sending: bool, theme: &Theme) -> Button {
    let send = view.clone();
    activate(
        footer_button("codebun-question-send", true, false, theme)
            .disabled(!is_complete || is_sending)
            .when(is_sending, |button| {
                button.child(busy_indicator(pick(locale, "Enviando", "Sending"), theme))
            })
            .child(if is_secret {
                pick(locale, "Salvar com segurança", "Save securely")
            } else {
                pick(locale, "Enviar", "Send")
            }),
        move |_, window, cx| {
            let _ = send.update(cx, |this, cx| this.submit(window, cx));
        },
    )
}

fn handle_question_key(
    event: &KeyDownEvent,
    presenter: &WeakEntity<Dialogs>,
    field_focus: Option<&FocusHandle>,
    window: &mut Window,
    cx: &mut App,
) {
    if field_focus
        .is_some_and(|focus| focus.is_focused(window))
    {
        return;
    }
    let modifiers = &event.keystroke.modifiers;
    if event.keystroke.key == "enter" && modifiers.secondary(cx) && !modifiers.shift {
        let _ = presenter.update(cx, |this, cx| this.submit(window, cx));
        return;
    }
    if modifiers.modified() {
        return;
    }
    if let Ok(digit @ 1..=MAX_NUMBERED_OPTIONS) = event.keystroke.key.parse::<usize>() {
        let _ = presenter.update(cx, |this, cx| {
            if let Some(question) = &mut this.question {
                question.select(digit - 1, window, cx);
            }
        });
    }
}

fn option_marker(accepts_multiple: bool, is_selected: bool, theme: &Theme) -> Div {
    div()
        .mt(px(2.))
        .size(theme.icon.md)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .border_1()
        .border_color(if is_selected { theme.accent } else { theme.line })
        .when(accepts_multiple, |marker| marker.rounded(theme.radius_sm))
        .when(!accepts_multiple, |marker| marker.rounded_full())
        .when(is_selected, |marker| {
            marker.bg(theme.accent).child(kit::icon("Check", theme.icon.xs, theme.surface))
        })
}

fn option_label(option: &str, description: Option<String>, theme: &Theme) -> Div {
    div()
        .min_w_0()
        .flex_1()
        .flex()
        .flex_col()
        .gap(px(2.))
        .child(
            div()
                .font_weight(FontWeight::MEDIUM)
                .child(option.to_owned()),
        )
        .when_some(description, |label, text| {
            label.child(
                div()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.muted)
                    .child(text),
            )
        })
}

fn option_shortcut(index: usize, theme: &Theme) -> Div {
    mono_label((index + 1).to_string(), theme)
        .flex_shrink_0()
        .mt(px(2.))
        .px(px(4.))
        .rounded(theme.radius_sm)
        .bg(theme.active)
}

fn mono_label(text: String, theme: &Theme) -> Div {
    div()
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.subtle)
        .child(text)
}

fn footer_button(id: &'static str, primary: bool, ghost: bool, theme: &Theme) -> Button {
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
        .px(px(12.))
        .gap(px(6.))
        .rounded(theme.radius_pill)
        .line_height(theme.text_base.line)
        .text_color(text)
        .bg(background)
        .hover(|style| style.bg(hover))
        .focus_visible(|style| style.shadow(focus_ring(theme)))
        .styles(|styles| styles.disabled(|style| style.opacity(0.5)))
}
