mod presentation;

mod modal;
pub mod questions;

use crate::shell::dialogs::modal::DialogStyle;
use crate::shell::dialogs::questions::{QuestionLayout, QueueStatus};
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use gpui_kit::base::Button;
use gpui_kit::component::dialog::{Dialog, DialogEntrance};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Theme as ComponentTheme, WindowExt as _};
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit::focus_ring;
use crate::host::model::{Model, ModelEvent};
use crate::design::kit;
use crate::design::theme::Theme;

use self::modal::{Menu, ModalView};
use self::questions::{DocumentViews, QuestionDialog, Request};

#[derive(Default)]
struct Windows(HashMap<WindowId, WeakEntity<Dialogs>>);
impl Global for Windows {}

pub(crate) struct Dialogs {
    model: Entity<Model>,
    documents: DocumentViews,
    locale: String,
    pending: Vec<Request>,
    later: HashMap<String, Option<String>>,
    conversation: Option<String>,
    sending: HashSet<String>,
    question: Option<QuestionDialog>,
    modal: Option<Menu>,
    covered_focus: Option<(String, FocusHandle)>,
    open: bool,
    waiting_for_dialog: Option<Task<()>>,
    _events: Subscription,
}

pub(crate) enum QuestionPreview {
    Selected(usize),
    Closed,
}

impl EventEmitter<QuestionPreview> for Dialogs {}

impl Dialogs {
    pub(crate) fn in_window(window: &Window, cx: &App) -> Option<Entity<Self>> {
        cx.try_global::<Windows>()?.0.get(&window.window_handle().window_id())?.upgrade()
    }

    pub(crate) fn new(documents: DocumentViews, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let model = documents.model.clone();
        let view = cx.entity().downgrade();
        let windows = cx.default_global::<Windows>();
        windows.0.retain(|_, view| view.upgrade().is_some());
        windows
            .0
            .insert(window.window_handle().window_id(), view.clone());

        let scrim = Theme::global(cx).scrim;
        ComponentTheme::update(cx, |theme| theme.overlay = scrim);

        let _events =
            cx.subscribe_in(
                &model,
                window,
                |this, _, event: &ModelEvent, window, cx| match event {
                    ModelEvent::Changed(changed) if changed.snapshot => this.snapshot(window, cx),
                    ModelEvent::Other(name, payload) if name == "modal" => {
                        this.modal(payload, window, cx)
                    }
                    _ => {}
                },
            );
        let mut this = Self {
            model,
            documents,
            locale: String::new(),
            pending: Vec::new(),
            later: HashMap::new(),
            conversation: None,
            sending: HashSet::new(),
            question: None,
            modal: None,
            covered_focus: None,
            open: false,
            waiting_for_dialog: None,
            _events,
        };
        window.defer(cx, move |window, cx| {
            let _ = view.update(cx, |this, cx| this.snapshot(window, cx));
        });
        this.locale = this.model.read(cx).store.locale().to_owned();
        this
    }

    fn snapshot(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let pending = questions::pending(&store.snapshot, &store.agents);
        let locale = store.locale().to_owned();
        let conversation = store.conversation_id().map(str::to_owned);
        if self.pending == pending && self.locale == locale && self.conversation == conversation {
            return;
        }
        self.locale = locale;
        self.conversation = conversation;
        self.pending = pending;
        self.later.retain(|id, conversation| {
            if *conversation != self.conversation {
                return true;
            }
            let pending = self.pending.iter().any(|request| request.id == *id);
            if !pending {
                questions::forget(id, cx);
            }
            pending
        });
        if let Some(question) = &mut self.question {
            match self
                .pending
                .iter()
                .find(|request| request.id == question.request.id)
            {
                Some(request) if request.questions == question.request.questions => {
                    question.replace_request(request.clone(), &self.documents, cx);
                }
                _ => {
                    cx.emit(QuestionPreview::Closed);
                    self.question = None;
                    self.covered_focus = None;
                }
            }
        }
        self.present(window, cx);
    }

    fn is_deferred(&self, request: &Request) -> bool {
        self.later.contains_key(&request.id)
    }

    fn focus(&self, window: &mut Window, cx: &mut App) {
        if let Some(menu) = &self.modal {
            menu.initial_focus().focus(window, cx);
        } else if let Some(question) = &self.question {
            question.initial_focus(cx).focus(window, cx);
        }
    }

    fn restore_focus(&mut self, window: &mut Window, cx: &mut App) {
        if self.modal.is_none()
            && let Some((id, focus)) = self.covered_focus.take()
            && self
                .question
                .as_ref()
                .is_some_and(|question| question.request.id == id)
        {
            focus.focus(window, cx);
        } else {
            self.focus(window, cx);
        }
    }

    fn dismiss(&mut self, native_closed: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.modal.take().is_none()
            && let Some(question) = self.question.take()
        {
            if question.request.is_secret() {
                let id = question.request.id;
                let input = json!({"id": id, "answer": {"allow": false}});
                self.send_answer(id, input, window, cx);
            } else {
                self.keep_question_for_later(question, cx);
            }
        }
        if native_closed {
            self.open = false;
        }
        self.present(window, cx);
        self.restore_focus(window, cx);
    }

    fn keep_question_for_later(&mut self, question: QuestionDialog, cx: &mut Context<Self>) {
        cx.emit(QuestionPreview::Closed);
        let request_id = question.request.id.clone();
        if !question.request.is_secret() {
            questions::keep(request_id.clone(), question.into_draft(), cx);
        }
        self.later.insert(request_id, self.conversation.clone());
    }

    fn defer_question(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(question) = self.question.take() {
            self.keep_question_for_later(question, cx);
            self.present(window, cx);
            self.restore_focus(window, cx);
        }
    }

    fn choose(&mut self, id: &str, value: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.modal.as_ref().is_none_or(|menu| menu.view.id != id) {
            return;
        }
        let input = json!({"id": id, "choiceValue": value});
        self.dismiss(false, window, cx);
        let call = self.model.read(cx).call("modalChoose", input, cx);
        window
            .spawn(cx, async move |cx| {
                if let Err(error) = call.await {
                    let _ = cx.update(|window, cx| {
                        window.push_notification(Notification::error(error), cx)
                    });
                }
            })
            .detach();
    }

    fn confirm_step(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.modal.is_none() && self.question.as_mut().is_some_and(|question| question.advance(window, cx)) {
            self.submit(window, cx);
        }
    }

    fn submit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.modal.is_some() {
            return;
        }
        let Some(question) = &self.question else {
            return;
        };
        let id = question.request.id.clone();
        let Some(input) = question.answer() else {
            return;
        };
        self.send_answer(id, input, window, cx);
    }

    fn send_answer(&mut self, id: String, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        if !self.sending.insert(id.clone()) {
            return;
        }
        let call = self.model.read(cx).call("answerPermission", input, cx);
        cx.notify();
        window.refresh();
        cx.spawn_in(window, async move |view, cx| {
            let result = call.await;
            let _ = view.update_in(cx, |this, window, cx| {
                this.sending.remove(&id);
                cx.notify();
                if result.is_ok() {
                    questions::forget(&id, cx);
                }
                if let Err(error) = result {
                    window.push_notification(Notification::error(error), cx);
                    this.present(window, cx);
                }
                window.refresh();
            });
        })
        .detach();
    }

    fn render(
        &self,
        dialog: Dialog,
        view: &WeakEntity<Self>,
        window: &mut Window,
        cx: &App,
    ) -> Dialog {
        let theme = Theme::global(cx);
        let close = view.clone();
        let dialog = dialog
            .centered()
            .entrance(DialogEntrance::None)
            .bg(theme.overlay)
            .border_color(theme.line)
            .rounded(theme.radius_xl)
            .p(px(16.))
            .font_family(theme.sans.clone())
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line)
            .text_color(theme.fg)
            .on_ok(|_, _, _| false)
            .on_close(move |_, window, cx| {
                let _ = close.update(cx, |this, cx| this.dismiss(true, window, cx));
            });

        let title = |title: &str| {
            div()
                .relative()
                .h(theme.text_base.line)
                .pr(px(32.))
                .font_weight(FontWeight::MEDIUM)
                .text_size(theme.text_base.size)
                .line_height(theme.text_base.line)
                .child(
                    div()
                        .id("codebun-dialog-title")
                        .role(Role::Heading)
                        .truncate()
                        .child(title.to_owned()),
                )
                .child(close_button(view, &self.locale, theme).absolute().top(px(-4.)).right(px(-4.)))
        };

        let dialog = dialog.close_button(false);
        let body_limit = px(640.).min(window.viewport_size().height - px(32.));
        if let Some(menu) = &self.modal {
            return dialog
                .w(px(if menu.view.choices.is_some() {
                    520.
                } else {
                    760.
                }))
                .title(title(&menu.view.title))
                .child(menu.body(view, DialogStyle { locale: &self.locale, limit: body_limit, theme }, window));
        }
        if let Some(question) = &self.question {
            let frame = question.window_frame(theme, window);
            let dialog = dialog.w(frame.width).p_0().gap_0().child(question.body(
                view,
                QuestionLayout { locale: &self.locale, frame, theme },
                window,
                cx,
            ));
            let queued = self.pending.iter().filter(|request| !self.is_deferred(request)).count().saturating_sub(1);
            return dialog.footer(question.footer(
                view,
                &self.locale,
                QueueStatus { queued, sending: self.sending.contains(&question.request.id) },
                theme,
            ));
        }
        dialog
    }
}

fn badge(label: impl Into<SharedString>, accented: bool, theme: &Theme) -> Div {
    let (foreground, background) = if accented {
        (theme.accent, theme.accent.opacity(0.12))
    } else {
        (theme.fg, theme.hover)
    };
    crate::design::kit::badge_pill(foreground, background, theme)
        .font_family(theme.mono.clone())
        .line_height(theme.text_xs.line)
        .child(label.into())
}

fn busy_indicator(label: &'static str, theme: &Theme) -> impl IntoElement + use<> {
    div()
        .id("codebun-dialog-busy")
        .size(theme.icon.xs)
        .flex_shrink_0()
        .rounded_full()
        .border_2()
        .border_color(theme.accent.opacity(0.5))
        .role(Role::ProgressIndicator)
        .aria_label(label)
}

fn close_button(view: &WeakEntity<Dialogs>, locale: &str, theme: &Theme) -> Button {
    let view = view.clone();
    activate(
        Button::new("codebun-dialog-close")
            .size(theme.control.xs)
            .flex_shrink_0()
            .rounded(theme.radius_pill)
            .bg(theme.active)
            .hover(|style| style.bg(theme.line_strong))
            .focus_visible(|style| style.shadow(focus_ring(theme)))
            .accessibility_label(pick(locale, "Fechar", "Close"))
            .child(kit::icon("X", theme.icon.sm, theme.muted)),
        move |_, window, cx| {
            let _ = view.update(cx, |this, cx| this.dismiss(false, window, cx));
        },
    )
}

fn activate(
    button: Button,
    action: impl Fn(bool, &mut Window, &mut App) + Clone + 'static,
) -> Button {
    let enabled = !button.is_disabled();
    let click = action.clone();
    button
        .on_click(move |_, window, cx| click(false, window, cx))
        .on_action(move |_: &gpui_kit::base::actions::Confirm, window, cx| {
            if enabled {
                action(true, window, cx);
            }
        })
}

#[cfg(test)]
mod tests;
