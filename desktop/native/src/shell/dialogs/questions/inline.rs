use crate::shell::dialogs::questions::SubmitState;
use super::frame::RenderContext;
use super::render::render_submit;
use super::{Dialogs, QuestionDialog, pick};
use crate::design::{kit, theme::Theme};
use crate::shell::dialogs::activate;
use gpui_kit::base::{Button, SelectableText};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

impl Dialogs {
    pub(crate) fn has_visual_request(&self, request_id: &str) -> bool {
        self.pending.iter().any(|request| request.id == request_id && request.is_visual())
    }

    pub(crate) fn visual_card(&self, request_id: &str, view: &WeakEntity<Self>, window: &Window, cx: &App) -> Option<Div> {
        let question = self.question.as_ref().filter(|question| question.request.id == request_id && question.request.is_visual())?;
        let theme = Theme::global(cx);
        let context = RenderContext { view, theme, locale: &self.locale, is_stacked: true };
        let is_sending = self.sending.contains(request_id);
        Some(div()
            .key_context(kit::QUESTION_CARD_CONTEXT)
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line)
            .bg(theme.surface)
            .p(px(10.))
            .child(question.inline_controls(&context, is_sending, window, cx)))
    }

    pub(crate) fn question_preview(&self, option: usize, view: &WeakEntity<Self>, is_stacked: bool, cx: &App) -> Option<AnyElement> {
        let question = self.question.as_ref()?;
        let context = RenderContext { view, theme: Theme::global(cx), locale: &self.locale, is_stacked };
        let preview = question.previews[question.step].as_ref()?;
        let panel = preview.render(option, &question.request.questions[question.step], &context)?;
        Some(panel.size_full().into_any_element())
    }
}

impl QuestionDialog {
    fn inline_controls(&self, context: &RenderContext, is_sending: bool, window: &Window, cx: &App) -> Stateful<Div> {
        let theme = context.theme;
        self.answer_controls(context.view)
            .gap(px(6.))
            .child(self.inline_heading(context))
            .when(self.is_context_open, |card| {
                card.child(div().rounded(theme.radius).bg(theme.raised).p(px(8.)).children(self.context.clone()))
            })
            .child(self.render_options(context, window))
            .children(self.render_field(context, window, cx))
            .child(self.inline_actions(context, is_sending))
    }

    fn inline_heading(&self, context: &RenderContext) -> Div {
        let theme = context.theme;
        let later = context.view.clone();
        let label = pick(context.locale, "Responder depois", "Answer later");
        let defer = activate(
            Button::new("codebun-question-later")
                .track_focus(&self.later)
                .accessibility_label(label)
                .tooltip(crate::design::key_badge::tooltip(label))
                .size(theme.control.xs)
                .rounded(theme.radius)
                .hover(|style| style.bg(theme.hover))
                .focus_visible(|style| style.shadow(kit::focus_ring(theme)))
                .child(kit::icon("Clock", theme.icon.sm, theme.muted)),
            move |_, window, cx| {
                let _ = later.update(cx, |this, cx| this.defer_question(window, cx));
            },
        );
        let prompt = SelectableText::new(
            SharedString::from(format!("codebun-question-prompt-{}-{}", self.request.id, self.step)),
            self.request.questions[self.step].question.clone(),
        );
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .when(self.answers.len() > 1, |row| {
                row.child(div().flex_shrink_0().text_color(theme.muted).child(format!("{}/{}", self.step + 1, self.answers.len())))
            })
            .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).text_size(theme.text_base.size)
                .line_height(theme.text_base.line).child(prompt))
            .when(self.context.is_some(), |row| row.child(self.context_button(context)))
            .child(defer)
    }

    fn inline_actions(&self, context: &RenderContext, is_sending: bool) -> Div {
        let RenderContext { view, locale, theme, .. } = *context;
        let is_last_step = self.step + 1 == self.answers.len();
        let action = if is_last_step {
            render_submit(
                view,
                SubmitState { label: pick(locale, "Enviar", "Send").into(), locale, is_complete: self.complete(), is_sending },
                theme,
            )
        } else {
            self.render_next(view, locale, theme)
        };
        div()
            .flex()
            .items_center()
            .gap(px(6.))
            .child(div().flex_1().min_w_0().children(self.render_note(context)))
            .when(self.step > 0, |row| row.child(self.render_back(view, locale, theme)))
            .child(action)
    }
}
