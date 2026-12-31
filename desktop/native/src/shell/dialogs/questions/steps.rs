use gpui_kit::base::Button;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::QuestionDialog;
use super::frame::RenderContext;
use crate::design::kit::{self, focus_ring};
use crate::shell::dialogs::activate;

const MAX_LABELLED_STEPS: usize = 4;
const MAX_LABELLED_STACKED_STEPS: usize = 3;
const MAX_STEP_LABEL_WIDTH: Pixels = px(160.);
const DONE_TINT_OPACITY: f32 = 0.15;

impl QuestionDialog {
    pub(super) fn render_steps(&self, context: &RenderContext, window: &Window) -> Div {
        let last = self.answers.len() - 1;
        div().flex().items_center().gap(px(8.)).children((0..=last).flat_map(|index| {
            let connector = (index < last).then(|| div().flex_1().min_w(px(8.)).h(px(1.)).bg(context.theme.line_strong));
            [Some(self.step_button(index, context, window).into_any_element()), connector.map(IntoElement::into_any_element)]
        }).flatten())
    }

    fn step_label(&self, index: usize) -> Option<&str> {
        self.request.questions[index].header.as_deref().map(str::trim).filter(|label| !label.is_empty())
    }

    fn describe_step(&self, index: usize, locale: &str) -> String {
        let (number, total) = (index + 1, self.answers.len());
        let position = match locale {
            "pt" => format!("Etapa {number} de {total}"),
            "es" => format!("Paso {number} de {total}"),
            "fr" => format!("Étape {number} sur {total}"),
            "de" => format!("Schritt {number} von {total}"),
            _ => format!("Step {number} of {total}"),
        };
        match self.step_label(index) {
            Some(label) => format!("{position}, {label}"),
            None => position,
        }
    }

    fn step_button(&self, index: usize, context: &RenderContext, window: &Window) -> Button {
        let theme = context.theme;
        let view = context.view.clone();
        let focus = &self.controls[index].chip;
        let is_active = self.step == index;
        let labelled_steps = if context.is_stacked { MAX_LABELLED_STACKED_STEPS } else { MAX_LABELLED_STEPS };
        let label = self.step_label(index).filter(|_| is_active || self.answers.len() <= labelled_steps);
        activate(
            Button::new(("codebun-question-step", index))
                .track_focus(focus)
                .accessibility_label(self.describe_step(index, context.locale))
                .aria_toggled(is_active.into())
                .h(theme.control.xs)
                .flex_shrink_0()
                .gap(px(6.))
                .rounded(theme.radius_pill)
                .text_size(theme.text_sm.size)
                .line_height(theme.text_sm.line)
                .text_color(if is_active { theme.fg } else { theme.muted })
                .when(is_active, |step| step.font_weight(FontWeight::MEDIUM))
                .hover(|style| style.text_color(theme.fg))
                .when(focus.is_focused(window), |step| step.text_color(theme.fg))
                .focus_visible(|style| style.shadow(focus_ring(theme)))
                .child(self.step_mark(index, context))
                .children(label.map(|label| {
                    div().max_w(theme.scale_with_text(MAX_STEP_LABEL_WIDTH)).pr(px(4.)).truncate().child(label.to_owned())
                })),
            move |_, window, cx| {
                let _ = view.update(cx, |this, cx| {
                    if let Some(question) = &mut this.question {
                        question.go(index, window, cx);
                    }
                });
            },
        )
    }

    fn step_mark(&self, index: usize, context: &RenderContext) -> Div {
        let theme = context.theme;
        let mark = div()
            .size(theme.icon.lg)
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .text_size(theme.text_xs.size)
            .border_1();
        if self.step == index {
            mark.border_color(theme.accent).bg(theme.accent).text_color(theme.on_accent).child((index + 1).to_string())
        } else if self.answered(index) {
            mark.border_color(transparent_black())
                .bg(theme.success.opacity(DONE_TINT_OPACITY))
                .child(kit::icon("Check", theme.icon.xs, theme.success))
        } else {
            mark.border_color(theme.line_strong).child((index + 1).to_string())
        }
    }
}
