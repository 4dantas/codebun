mod modal;
pub mod questions;

use std::collections::{HashMap, HashSet};
use std::time::Duration;

use gpui_kit::base::Button;
use gpui_kit::component::dialog::{Dialog, DialogEntrance};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Theme as ComponentTheme, WindowExt as _};
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::design::kit;
use crate::design::theme::Theme;

use self::modal::{Menu, ModalView};
use self::questions::{QuestionDialog, Request};

#[derive(Default)]
struct Windows(HashMap<WindowId, WeakEntity<Dialogs>>);
impl Global for Windows {}

pub(crate) struct Dialogs {
    model: Entity<Model>,
    locale: String,
    pending: Vec<Request>,
    later: HashSet<String>,
    sending: HashSet<String>,
    question: Option<QuestionDialog>,
    modal: Option<Menu>,
    covered_focus: Option<(String, FocusHandle)>,
    open: bool,
    waiting_for_dialog: Option<Task<()>>,
    _events: Subscription,
}

impl Dialogs {
    pub(crate) fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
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
            locale: String::new(),
            pending: Vec::new(),
            later: HashSet::new(),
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
        if self.pending == pending && self.locale == locale {
            return;
        }
        self.locale = locale;
        self.pending = pending;
        if let Some(question) = &mut self.question {
            match self
                .pending
                .iter()
                .find(|request| request.id == question.request.id)
            {
                Some(request) if request.questions == question.request.questions => {
                    question.request = request.clone();
                }
                _ => {
                    self.question = None;
                    self.covered_focus = None;
                }
            }
        }
        self.present(window, cx);
    }

    fn modal(&mut self, payload: &Value, window: &mut Window, cx: &mut Context<Self>) {
        if payload.is_null() {
            if self.modal.take().is_none() {
                return;
            }
        } else {
            let Ok(next) = ModalView::decode(payload) else {
                return;
            };
            if let Some(id) = &next.replace_id
                && self.modal.as_ref().is_none_or(|menu| menu.view.id != *id)
            {
                return;
            }
            let generic = next.is_generic();
            if self.modal.is_none() {
                if !generic {
                    return;
                }
                self.covered_focus = self.question.as_ref().and_then(|question| {
                    window
                        .focused(cx)
                        .map(|focus| (question.request.id.clone(), focus))
                });
            }
            self.modal = generic.then(|| Menu::new(next, cx));
        }
        self.present(window, cx);
        self.restore_focus(window, cx);
    }

    fn present(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.modal.is_none() && self.question.is_none() {
            let next = self
                .pending
                .iter()
                .find(|request| !self.later.contains(&request.id));
            if let Some(request) = next {
                if !self.open && window.has_active_dialog(cx) {
                    if self.waiting_for_dialog.is_none() {
                        self.waiting_for_dialog =
                            Some(cx.spawn_in(window, async move |view, cx| {
                                loop {
                                    cx.background_executor()
                                        .timer(Duration::from_millis(400))
                                        .await;
                                    let ready = cx
                                        .update(|window, cx| !window.has_active_dialog(cx))
                                        .unwrap_or(true);
                                    if ready {
                                        let _ = view.update_in(cx, |this, window, cx| {
                                            this.waiting_for_dialog.take();
                                            this.present(window, cx);
                                        });
                                        break;
                                    }
                                }
                            }));
                    }
                    return;
                }
                let quiet = !self.open
                    && window
                        .focused_input(cx)
                        .is_some_and(|input| !input.value(cx).trim().is_empty());
                self.question = Some(QuestionDialog::new(
                    request.clone(),
                    quiet,
                    &self.locale,
                    window,
                    cx,
                ));
                if self.open {
                    self.focus(window, cx);
                }
            }
        }
        self.waiting_for_dialog.take();

        let visible = self.modal.is_some() || self.question.is_some();
        match (self.open, visible) {
            (false, true) => {
                self.open = true;
                let view = cx.entity().downgrade();
                window.open_dialog(cx, move |dialog, window, cx| {
                    let Some(entity) = view.upgrade() else {
                        return dialog;
                    };
                    entity.read(cx).render(dialog, &view, window, cx)
                });
                self.focus(window, cx);
            }
            (true, false) => {
                self.open = false;
                window.close_dialog(cx);
            }
            (true, true) => window.refresh(),
            (false, false) => {}
        }
    }

    fn reopen(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) {
        let Some(request) = self.pending.iter().find(|request| request.id == id) else {
            return;
        };
        self.later.remove(id);
        if self
            .question
            .as_ref()
            .is_none_or(|question| question.request.id != id)
        {
            self.question = Some(QuestionDialog::new(
                request.clone(),
                false,
                &self.locale,
                window,
                cx,
            ));
        }
        self.present(window, cx);
        self.focus(window, cx);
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
            self.later.insert(question.request.id);
        }
        if native_closed {
            self.open = false;
        }
        self.present(window, cx);
        self.restore_focus(window, cx);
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
        if !self.sending.insert(id.clone()) {
            return;
        }
        let call = self.model.read(cx).call("answerPermission", input, cx);
        window.refresh();
        cx.spawn_in(window, async move |view, cx| {
            let result = call.await;
            let _ = view.update_in(cx, |this, window, cx| {
                this.sending.remove(&id);
                if let Err(error) = result {
                    window.push_notification(Notification::error(error), cx);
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
        let close_label = pick(&self.locale, "Fechar", "Close");
        let dialog = dialog
            .centered()
            .entrance(DialogEntrance::None)
            .bg(theme.overlay)
            .border_color(theme.line_strong)
            .rounded(px(16.))
            .p(px(16.))
            .font_family(theme.sans.clone())
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line)
            .text_color(theme.fg)
            .on_ok(|_, _, _| false)
            .on_close(move |_, window, cx| {
                let _ = close.update(cx, |this, cx| this.dismiss(true, window, cx));
            });

        let close = view.clone();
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
                .child(activate(
                    Button::new("codebun-dialog-close")
                        .absolute()
                        .top(px(-4.))
                        .right(px(-4.))
                        .size(theme.control.xs)
                        .rounded_full()
                        .bg(theme.active)
                        .hover(|style| style.bg(theme.line_strong))
                        .focus_visible(|style| style.shadow(focus_ring(theme)))
                        .accessibility_label(close_label)
                        .child(kit::icon("X", theme.icon.sm, theme.muted)),
                    move |_, window, cx| {
                        let _ = close.update(cx, |this, cx| this.dismiss(false, window, cx));
                    },
                ))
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
                .child(menu.body(view, &self.locale, body_limit, theme, window));
        }
        if let Some(question) = &self.question {
            let queued = self
                .pending
                .iter()
                .filter(|request| !self.later.contains(&request.id))
                .count()
                .saturating_sub(1);
            return dialog
                .w(px(520.))
                .title(title(&question.request.title))
                .child(question.body(view, &self.locale, body_limit, theme, window, cx))
                .footer(question.footer(
                    view,
                    &self.locale,
                    queued,
                    self.sending.contains(&question.request.id),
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

fn focus_ring(theme: &Theme) -> Vec<BoxShadow> {
    vec![
        BoxShadow::new(px(0.), px(0.), theme.overlay).spread_radius(px(1.)),
        BoxShadow::new(px(0.), px(0.), theme.accent).spread_radius(px(3.)),
    ]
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
mod tests {
    use std::time::Duration;

    use gpui_kit::{
        App, AppContext as _, Bounds, Context, Entity, IntoElement, Keystroke, Render, Window,
        WindowBounds, WindowOptions, div, platform, px, size,
    };
    use serde_json::{Value, json};

    use super::Dialogs;
    use crate::{design::theme::Theme, host::{bridge::Bridge, model::Model}};

    struct DialogHost(Entity<Dialogs>);

    impl Render for DialogHost {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
        }
    }

    #[test]
    fn plain_tooltips_build_and_host_errors_add_one_notification() {
        use gpui_kit::component::{WindowExt as _, tooltip::Tooltip};

        with_dialogs(|_, window, cx| {
            let tooltip = crate::design::key_badge::plain_tooltip("Stop (Esc)");
            assert!(tooltip(window, cx).downcast::<Tooltip>().is_ok());
            assert!(tooltip(window, cx).downcast::<Tooltip>().is_ok());
            let notification_count = window.notifications(cx).len();
            crate::shell::toast_error("CodeBun host closed", window, cx);
            assert_eq!(window.notifications(cx).len(), notification_count + 1);
        });
    }

    pub(super) fn with_dialogs(
        test: impl FnOnce(&Entity<Dialogs>, &mut Window, &mut App) + 'static,
    ) {
        platform::headless()
            .with_assets(gpui_kit::assets::Assets)
            .run(move |cx| {
                gpui_kit::init(cx);
                Theme::default().install(cx);
                let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
                let (_events, inbound) = futures::channel::mpsc::unbounded();
                let model = cx.new(|cx| Model::new(bridge, inbound, cx));
                let options = WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::centered(
                        None,
                        size(px(800.), px(600.)),
                        cx,
                    ))),
                    ..WindowOptions::default()
                };
                let (handle, host) = gpui_kit::open_window(options, cx, |window, cx| {
                    let dialogs = cx.new(|cx| Dialogs::new(model, window, cx));
                    cx.new(|_| DialogHost(dialogs))
                })
                .unwrap();
                let dialogs = host.read(cx).0.clone();
                handle
                    .update(cx, |_, window, cx| test(&dialogs, window, cx))
                    .unwrap();
                cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
            });
    }

    pub(super) fn snapshot(
        dialogs: &Entity<Dialogs>,
        snapshot: Value,
        window: &mut Window,
        cx: &mut App,
    ) {
        let model = dialogs.read(cx).model.clone();
        model.update(cx, |model, _| model.store.snapshot = snapshot);
        dialogs.update(cx, |dialogs, cx| dialogs.snapshot(window, cx));
    }

    pub(super) fn question_snapshot(questions: Value) -> Value {
        json!({"permissions": [
            {"id": "req", "actorId": "actor", "title": "Request", "questions": questions}
        ]})
    }

    pub(super) fn press(key: &'static str, window: &mut Window, cx: &mut App) {
        window.dispatch_keystroke(Keystroke::parse(key).unwrap(), cx);
    }

    #[test]
    fn escape_on_one_question_shows_the_next() {
        with_dialogs(|dialogs, window, cx| {
            use gpui_kit::component::WindowExt as _;
            let questions = json!([{"question": "Pick", "options": ["a"]}]);
            let both = json!({"permissions": [
                {"id": "one", "actorId": "actor", "title": "One", "questions": questions},
                {"id": "two", "actorId": "actor", "title": "Two", "questions": questions},
            ]});
            snapshot(dialogs, both, window, cx);
            window.draw(cx).clear(cx);
            press("escape", window, cx);
            let dialogs = dialogs.clone();
            window.defer(cx, move |window, cx| {
                assert_eq!(dialogs.read(cx).question.as_ref().unwrap().request.id, "two");
                assert!(window.has_active_dialog(cx));
            });
        });
    }

    #[test]
    fn deferred_question_stays_closed_when_its_conversation_returns() {
        with_dialogs(|dialogs, window, cx| {
            let original = question_snapshot(json!([{"question":"Pick", "options":["a"]}]));
            snapshot(dialogs, original.clone(), window, cx);
            assert!(dialogs.read(cx).question.is_some());
            dialogs.update(cx, |dialogs, cx| dialogs.dismiss(false, window, cx));

            snapshot(dialogs, json!({"permissions": []}), window, cx);
            snapshot(dialogs, original, window, cx);
            assert!(dialogs.read(cx).question.is_none());

            super::questions::reopen("req", window, cx);
            assert!(dialogs.read(cx).question.is_some());
        });
    }
}
