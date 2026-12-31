use gpui_kit::base::Button;
use gpui_kit::component::input::{Input, InputState, Textarea};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::frame::RenderContext;
use super::previews::miniature;
use super::{Field, QuestionDialog, change_question};
use crate::design::i18n::pick;
use crate::design::key_badge::keys;
use crate::design::kit::{self, focus_ring};
use crate::design::theme::Theme;
use crate::shell::dialogs::activate;

pub(super) const MAX_NUMBERED_OPTIONS: usize = 9;
const GHOST_BUTTON_PADDING: Pixels = px(8.);
const ANSWER_OPTION_LINE_HEIGHT: f32 = 1.43;

pub(crate) struct OptionTitle<'a> {
    pub(crate) option: &'a str,
    label: &'a str,
    recommendation: Option<&'static str>,
}

fn strip_recommendation(option: &str) -> Option<&str> {
    let (label, suffix) = option.trim_end().strip_suffix(')')?.rsplit_once('(')?;
    let label = label.trim_end();
    match suffix.trim().to_lowercase().as_str() {
        "recommended" | "recomendada" | "recomendado" | "recommandée" | "recommandé" | "empfohlen"
            if !label.is_empty() => Some(label),
        _ => None,
    }
}

pub(crate) fn option_titles<'a>(
    options: impl Iterator<Item = &'a str>,
    suggest_first: bool,
    locale: &str,
) -> Vec<OptionTitle<'a>> {
    let mut titles: Vec<_> = options
        .map(|option| OptionTitle {
            option,
            label: strip_recommendation(option).unwrap_or(option),
            recommendation: None,
        })
        .collect();
    let tagged = titles.iter().position(|title| title.label != title.option);
    if let Some(index) = tagged.or(suggest_first.then_some(0))
        && let Some(title) = titles.get_mut(index)
    {
        title.recommendation = Some(pick(locale, "Recomendada", "Recommended"));
    }
    titles
}

impl OptionTitle<'_> {
    pub(crate) fn accessible_label(&self) -> String {
        match self.recommendation {
            Some(tag) => format!("{}, {tag}", self.label),
            None => self.label.to_owned(),
        }
    }

    pub(crate) fn render_title(&self, theme: &Theme) -> Div {
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap_x(px(6.))
            .gap_y(px(2.))
            .child(div().min_w_0().child(self.label.to_owned()))
            .when_some(self.recommendation, |row, tag| row.child(kit::badge(tag, theme.success, theme)))
    }
}

impl QuestionDialog {
    pub(super) fn render_options(&self, context: &RenderContext, window: &Window) -> Div {
        let question = &self.request.questions[self.step];
        let titles = option_titles(
            question.options.iter().map(String::as_str),
            question.suggest_first_option != Some(false),
            context.locale,
        );
        let options = titles.into_iter().enumerate().map(|(index, title)| self.option(index, title, context, window));
        let gap = if self.request.is_visual() { px(4.) } else { px(8.) };
        div().flex().flex_col().gap(gap).children(options)
    }

    fn option(&self, index: usize, title: OptionTitle<'_>, context: &RenderContext, window: &Window) -> Button {
        let theme = context.theme;
        let question = &self.request.questions[self.step];
        let is_selected = self.answers[self.step].has_picked(title.option);
        let preview = question.previews.get(index).and_then(Option::as_ref);
        let is_visual = self.request.is_visual();
        let description = question.descriptions.get(index).and_then(Option::as_ref)
            .filter(|text| preview.is_none() && !text.is_empty()).cloned();
        let focus = &self.controls[self.step].options[index];
        let line = if is_selected {
            theme.accent
        } else if focus.is_focused(window) {
            theme.line_strong
        } else {
            theme.line
        };
        let view = context.view.clone();

        activate(
            Button::new(("codebun-question-option", index))
                .track_focus(focus)
                .accessibility_label(title.accessible_label())
                .aria_toggled(is_selected.into())
                .w_full()
                .items_center()
                .justify_start()
                .gap(px(12.))
                .rounded(theme.radius)
                .border_1()
                .border_color(line)
                .bg(if is_selected { theme.chrome } else { theme.surface })
                .when(!is_selected, |button| button.hover(|style| style.border_color(theme.line_strong).bg(theme.raised)))
                .when(!is_selected || question.multiple, |button| button.focus_visible(|style| style.shadow(focus_ring(theme))))
                .line_height(theme.font_size * ANSWER_OPTION_LINE_HEIGHT)
                .px(if is_visual { px(8.) } else { px(12.) })
                .py(if is_visual { px(5.) } else { px(10.) })
                .child(option_marker(question.multiple, is_selected, theme))
                .child(option_label(title, description, theme))
                .children(preview.map(|preview| miniature(preview.kind, theme.muted, theme)))
                .when(index < MAX_NUMBERED_OPTIONS, |button| button.child(keys(&(index + 1).to_string(), theme))),
            move |is_enter, window, cx| {
                let _ = view.update(cx, |this, cx| {
                    if is_enter && is_selected && !is_visual {
                        this.confirm_step(window, cx);
                    } else if let Some(question) = &mut this.question {
                        question.select(index, window, cx);
                    }
                });
            },
        )
    }

    pub(super) fn render_field(&self, context: &RenderContext, window: &Window, cx: &App) -> Option<Div> {
        let theme = context.theme;
        let label = self.request.questions[self.step].question.clone();
        let field = &self.controls[self.step].field;
        let is_focused = field.focus_handle(cx).is_some_and(|focus| focus.is_focused(window));
        let answer_box = div()
            .rounded(theme.radius)
            .border_1()
            .border_color(if is_focused { theme.accent } else { theme.line })
            .bg(theme.raised)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line);
        match field {
            Field::None => None,
            Field::Secret(_) if !self.needs_secret_input() => None,
            Field::Secret(input) => {
                Some(answer_box.px(px(10.)).child(Input::new(input).appearance(false).mask_toggle().aria_label(label)))
            }
            Field::Free(input) => Some(
                answer_box.p(px(10.)).child(
                    Textarea::new(input)
                        .appearance(false)
                        .text_size(theme.text_sm.size)
                        .line_height(theme.text_sm.line)
                        .aria_label(label),
                ),
            ),
            Field::Other(_) if self.previews[self.step].is_some() && !self.answers[self.step].custom => None,
            Field::Other(input) => Some(self.other_answer_field(input, context)),
        }
    }

    fn other_answer_field(&self, input: &Entity<InputState>, context: &RenderContext) -> Div {
        let theme = context.theme;
        let is_custom = self.answers[self.step].custom;
        let view = context.view.clone();
        let focused_input = input.clone();
        text_row(is_custom, theme)
            .child(row_input(input, pick(context.locale, "Outra resposta…", "Another answer…"), theme))
            .on_mouse_down(MouseButton::Left, move |_, window, cx| {
                change_question(&view, window, cx, |question, _, _| question.answers[question.step].answer_freely());
                focused_input.focus_handle(cx).focus(window, cx);
            })
    }

    pub(super) fn render_note(&self, context: &RenderContext) -> Option<Div> {
        let theme = context.theme;
        let preview = self.previews[self.step].as_ref()?;
        let answer = &self.answers[self.step];
        let can_answer_freely = matches!(self.controls[self.step].field, Field::Other(_)) && !answer.custom;
        let can_note = !answer.custom && !answer.options.is_empty();
        if can_note && preview.is_note_open {
            let label = pick(context.locale, "Descreva o ajuste que você quer nesta opção…", "Describe the change you want in this option…");
            return Some(text_row(true, theme).child(row_input(&preview.note, label, theme)));
        }
        let suggest = context.view.clone();
        let other = context.view.clone();
        Some(
            div()
                .flex()
                .flex_wrap()
                .ml(-GHOST_BUTTON_PADDING)
                .gap(px(8.))
                .when(can_note, |row| {
                    row.child(activate(
                        text_button("codebun-question-note", "Pencil", pick(context.locale, "Sugerir um ajuste", "Suggest a change"), theme),
                        move |_, window, cx| change_question(&suggest, window, cx, QuestionDialog::open_note),
                    ))
                })
                .when(can_answer_freely, |row| {
                    row.child(activate(
                        text_button("codebun-question-other", "MessageSquareText", pick(context.locale, "Dar outra resposta", "Give another answer"), theme),
                        move |_, window, cx| change_question(&other, window, cx, QuestionDialog::open_other_answer),
                    ))
                }),
        )
    }
}

fn text_row(is_active: bool, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(12.))
        .rounded(theme.radius)
        .border_1()
        .border_color(if is_active { theme.accent } else { theme.line })
        .bg(if is_active { theme.chrome } else { theme.surface })
        .px(px(12.))
        .py(px(6.))
        .child(div().w(theme.icon.md).flex_shrink_0().child(kit::icon("Pencil", theme.icon.sm, theme.muted)))
}

fn row_input(input: &Entity<InputState>, label: &'static str, theme: &Theme) -> Div {
    div().flex_1().min_w_0().child(
        Input::new(input)
            .appearance(false)
            .p_0()
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line)
            .h(theme.control.sm)
            .aria_label(label),
    )
}

fn text_button(id: &'static str, icon: &str, label: &'static str, theme: &Theme) -> Button {
    Button::new(id)
        .h(theme.control.sm)
        .px(GHOST_BUTTON_PADDING)
        .gap(px(8.))
        .rounded(theme.radius_pill)
        .text_color(theme.muted)
        .hover(|style| style.bg(theme.hover).text_color(theme.fg))
        .focus_visible(|style| style.shadow(focus_ring(theme)))
        .child(kit::icon(icon, theme.icon.sm, theme.muted))
        .child(label)
}

pub(crate) fn option_marker(accepts_multiple: bool, is_selected: bool, theme: &Theme) -> Div {
    let marker = div()
        .size(theme.icon.md)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .border_1()
        .border_color(if is_selected { theme.accent } else { theme.line_strong })
        .when(is_selected, |marker| marker.bg(theme.accent));
    if accepts_multiple {
        return marker
            .rounded(theme.radius_sm)
            .when(is_selected, |marker| marker.child(kit::icon("Check", theme.icon.xs, theme.on_accent)));
    }
    marker
        .rounded_full()
        .when(is_selected, |marker| marker.child(div().size(theme.icon.md * 0.375).rounded_full().bg(theme.on_accent)))
}

fn option_label(title: OptionTitle<'_>, description: Option<String>, theme: &Theme) -> Div {
    div()
        .min_w_0()
        .flex_1()
        .flex()
        .flex_col()
        .gap(px(2.))
        .child(title.render_title(theme).font_weight(FontWeight::MEDIUM))
        .when_some(description, |label, text| {
            label.child(
                div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(text),
            )
        })
}
