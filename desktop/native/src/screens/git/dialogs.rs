use crate::design::WindowScope;
use std::rc::Rc;

use gpui_kit::component::button::{Button, ButtonVariant, ButtonVariants as _};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::input::Textarea;
use gpui_kit::component::{Disableable as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::repository::{self, AiSession, ConflictTarget, Status};
use super::translations::translate;
use super::{FollowUp, AiDialog, DiffView, GitView, PendingConflictResolution, request_target};
use crate::design::theme::Theme;

fn muted_line(text: SharedString, theme: &Theme) -> Div {
    div().text_color(theme.muted).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(text)
}

pub(super) type Confirmed = Rc<dyn Fn(&mut GitView, &mut Window, &mut Context<GitView>)>;

enum AiSessionRequest {
    Dialog(&'static str),
    Conflict(ConflictTarget),
}

pub(crate) struct GitOperation {
    pub(crate) name: &'static str,
    pub(crate) input: Value,
    pub(crate) after: FollowUp,
}

struct ActionState<'a> {
    ai: &'a AiDialog,
    disabled: bool,
    is_plan: bool,
}

impl GitView {
    pub(super) fn confirm(
        &mut self,
        title: String,
        GitOperation { name, input, after }: GitOperation,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let request = move |this: &mut Self, window: &mut Window, cx: &mut Context<Self>| {
            this.run_exclusive_request(name, input.clone(), after.clone(), WindowScope { window, cx })
        };
        self.ask_confirmation(title, Rc::new(request), window, cx);
    }

    pub(super) fn ask_confirmation(&mut self, title: String, on_confirmed: Confirmed, window: &mut Window, cx: &mut Context<Self>) {
        let view = cx.entity().downgrade();
        let ui_locale = self.scope.ui_locale;
        let title = SharedString::from(title);
        let target_when_asked = request_target(&self.scope, &self.root);
        window.open_alert_dialog(cx, move |dialog, _, _| {
            let (view, on_confirmed, target_when_asked) = (view.clone(), on_confirmed.clone(), target_when_asked.clone());
            let buttons = DialogButtonProps::default()
                .show_cancel(true)
                .cancel_text(translate(ui_locale, "cancel"))
                .ok_text(translate(ui_locale, "confirm"))
                .ok_variant(ButtonVariant::Danger)
                .on_ok(move |_, window, cx| {
                    let _ = view.update(cx, |this, cx| {
                        if request_target(&this.scope, &this.root) != target_when_asked {
                            this.repository.error = translate(ui_locale, "targetChanged").into();
                            return cx.notify();
                        }
                        on_confirmed(this, window, cx)
                    });
                    true
                });
            dialog.title(title.clone()).button_props(buttons)
        });
    }

    pub(super) fn open_comparison(&mut self, title: SharedString, patch: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.comparison = Some((title, DiffView::new(patch, self.split, &self.model, cx)));
        let view = cx.entity().downgrade();
        window.open_dialog(cx, move |dialog, window, cx| {
            let Some(entity) = view.upgrade() else { return dialog };
            let this = entity.read(cx);
            let Some((title, diff)) = &this.comparison else { return dialog };
            let height = window.viewport_size().height * 0.65;
            let width = (window.viewport_size().width - px(120.)).min(px(960.));
            let body = div()
                .flex()
                .flex_col()
                .gap(px(12.))
                .children(this.diff_layout_toggle(Some(diff), "compare", &view, Theme::global(cx)))
                .child(div().h(height).w_full().child(this.diff_body(diff, None, cx)));
            dialog.title(title.clone()).w(width).margin_top(px(48.)).child(body)
        });
    }

    pub(super) fn open_ai(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.repository.has_completed = false;
        self.repository.progress = None;
        self.ai = Some(AiDialog { pending_action: None, error: SharedString::default(), task: None });
        self.fields.ai_prompt.update(cx, |field, cx| field.set_value("", window, cx));
        let view = cx.entity().downgrade();
        window.open_dialog(cx, move |dialog, _, cx| {
            let Some(entity) = view.upgrade() else { return dialog };
            let this = entity.read(cx);
            let ui_locale = this.scope.ui_locale;
            let (body, footer) = this.ai_body(&view, cx);
            let closed = view.clone();
            dialog.title(translate(ui_locale, "aiManage")).child(body).footer(footer).on_close(move |_, _, cx| {
                let _ = closed.update(cx, |this, _| this.drop_ai_dialog_and_pending_answer());
            })
        });
    }

    fn drop_ai_dialog_and_pending_answer(&mut self) {
        self.ai = None;
    }

    fn ai_body(&self, view: &WeakEntity<Self>, cx: &App) -> (Div, Div) {
        let theme = Theme::global(cx);
        let ui_locale = self.scope.ui_locale;
        let (Some(status), Some(ai)) = (&self.repository.status, &self.ai) else { return (div(), div()) };
        let snapshot = &self.model.read(cx).store.snapshot;
        let session = status.ai_session.as_ref();
        let is_running = repository::ai_session_state(snapshot, session.map(|session| session.id.as_str())) != "aiRequested";
        let disabled = !self.can_start_ai_session();
        let mode = snapshot.pointer("/conversation/mode").and_then(Value::as_str).unwrap_or("auto");
        let is_plan = mode == "plan";
        let muted = |text: SharedString| muted_line(text, theme);
        let body = div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .child(
                div()
                    .child(muted(translate(ui_locale, "aiRepository").into()))
                    .child(div().font_family(theme.mono.clone()).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(status.root.clone()))
                    .child(muted(status.branch.clone().into())),
            )
            .child(muted(translate(ui_locale, "aiSessionHint").into()))
            .when(mode != "auto", |body| body.child(muted(translate(ui_locale, if is_plan { "aiPlanMode" } else { "aiGoalMode" }).into())))
            .when_some(session.filter(|_| is_running), |body, session| body.child(self.ai_notice(session, view, cx)))
            .child(self.ai_action_list(status, ActionState { ai, disabled, is_plan }, view, theme))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(6.))
                    .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(translate(ui_locale, "aiRequest")))
                    .child(Textarea::new(&self.fields.ai_prompt).disabled(ai.pending_action.is_some())),
            )
            .when(ai.pending_action.is_some(), |body| body.child(muted(translate(ui_locale, "aiStarting").into())))
            .when(!ai.error.is_empty(), |body| body.child(div().text_color(theme.error).child(ai.error.clone())));
        (body, self.ai_footer(ai, disabled, view, cx))
    }

    fn ai_action_list(
        &self,
        status: &Status,
        ActionState { ai, disabled, is_plan }: ActionState<'_>,
        view: &WeakEntity<Self>,
        theme: &Theme,
    ) -> Div {
        let ui_locale = self.scope.ui_locale;
        let actions = ["review", "prepare", "resolve"].into_iter().filter(|&action| match action {
            "resolve" => status.changes.iter().any(|change| change.conflict),
            _ => !status.changes.is_empty(),
        });
        div().flex().flex_col().gap(px(8.)).children(actions.map(|action| {
            let (label, hint) = match (action, is_plan) {
                ("review", _) => ("aiReview", "aiReviewHint"),
                ("prepare", false) => ("aiPrepare", "aiPrepareHint"),
                ("prepare", true) => ("aiPreparePlan", "aiPreparePlanHint"),
                (_, false) => ("aiResolve", "aiResolveHint"),
                (_, true) => ("aiResolvePlan", "aiResolvePlanHint"),
            };
            let view = view.clone();
            div()
                .flex()
                .items_center()
                .gap(px(12.))
                .child(
                    Button::new(action)
                        .small()
                        .flex_shrink_0()
                        .label(translate(ui_locale, label))
                        .disabled(disabled)
                        .loading(ai.pending_action == Some(action))
                        .on_click(move |_, window, cx| {
                            let _ = view.update(cx, |this, cx| this.start_ai(action, window, cx));
                        }),
                )
                .child(muted_line(translate(ui_locale, hint).into(), theme).flex_1().min_w_0())
        }))
    }

    fn ai_footer(&self, ai: &AiDialog, disabled: bool, view: &WeakEntity<Self>, cx: &App) -> Div {
        let ui_locale = self.scope.ui_locale;
        let has_empty_prompt = self.fields.ai_prompt.read(cx).value().trim().is_empty();
        let view = view.clone();
        div()
            .flex()
            .justify_end()
            .gap(px(8.))
            .child(Button::new("git-ai-close").small().label(translate(ui_locale, "close")).on_click({
                let view = view.clone();
                move |_, window, cx| {
                    let _ = view.update(cx, |this, _| this.drop_ai_dialog_and_pending_answer());
                    window.close_dialog(cx);
                }
            }))
            .child(
                Button::new("git-ai-custom")
                    .small()
                    .primary()
                    .label(translate(ui_locale, "aiStartRequest"))
                    .disabled(disabled || has_empty_prompt)
                    .loading(ai.pending_action == Some("custom"))
                    .on_click(move |_, window, cx| {
                        let _ = view.update(cx, |this, cx| this.start_ai("custom", window, cx));
                    }),
            )
    }

    pub(super) fn ai_notice(&self, session: &AiSession, view: &WeakEntity<Self>, cx: &App) -> Div {
        let theme = Theme::global(cx);
        let ui_locale = self.scope.ui_locale;
        let state = repository::ai_session_state(&self.model.read(cx).store.snapshot, Some(&session.id));
        let action = match session.action.as_str() {
            "prepare" => "aiPrepare",
            "resolve" if self.is_ai_plan_mode(cx) => "aiResolvePlan",
            "resolve" => "aiResolve",
            _ => "aiRequest",
        };
        let (view, id) = (view.clone(), session.id.clone());
        div()
            .flex()
            .items_center()
            .gap(px(12.))
            .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
            .child(div().flex_1().min_w_0().text_color(theme.muted).child(format!("{} · {}", translate(ui_locale, state), translate(ui_locale, action))))
            .child(Button::new("git-ai-open").small().label(translate(ui_locale, "aiOpenSession")).on_click(move |_, window, cx| {
                window.close_all_dialogs(cx);
                let _ = view.update(cx, |this, cx| {
                    this.ai = None;
                    let answer = this.model.read(cx).call("sessionOpen", json!({"id": id}), cx);
                    let model = this.model.clone();
                    cx.spawn(async move |this, cx| {
                        let answer = answer.await;
                        let _ = this.update(cx, |this, cx| match answer {
                            Ok(_) => model.update(cx, |model, cx| model.navigate("agent", cx)),
                            Err(error) => {
                                this.repository.error = error.into();
                                cx.notify();
                            }
                        });
                    })
                    .detach();
                });
            }))
    }

    fn start_ai(&mut self, action: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        if self.ai.is_none() || (action == "custom" && self.fields.ai_prompt.read(cx).value().trim().is_empty()) {
            return;
        }
        self.launch_ai_session(AiSessionRequest::Dialog(action), window, cx);
    }

    pub(super) fn resolve_conflicts_with_ai(&mut self, target: ConflictTarget, window: &mut Window, cx: &mut Context<Self>) {
        if self.repository.status.as_ref().is_some_and(|status| status.changes.iter().any(|change| target.matches(change))) {
            self.launch_ai_session(AiSessionRequest::Conflict(target), window, cx);
        }
    }

    pub(super) fn can_start_ai_session(&self) -> bool {
        let can_start_operation = !self.repository.is_busy && !self.scope.switching && !self.repository.is_ai_running;
        can_start_operation
            && self.repository.commit_message_task.is_none() && self.repository.conflict_resolution.is_none()
            && self.ai.as_ref().is_none_or(|dialog| dialog.pending_action.is_none())
    }

    pub(super) fn is_ai_plan_mode(&self, cx: &App) -> bool {
        self.model.read(cx).store.snapshot.pointer("/conversation/mode").and_then(Value::as_str) == Some("plan")
    }

    fn launch_ai_session(&mut self, request: AiSessionRequest, window: &mut Window, cx: &mut Context<Self>) {
        let Some(status) = &self.repository.status else { return };
        if !self.can_start_ai_session() {
            return;
        }
        let answer = self.request_ai_session(&request, &status.root, cx);
        let is_dialog = matches!(request, AiSessionRequest::Dialog(_));
        let is_review = matches!(request, AiSessionRequest::Dialog("review"));
        let task = cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                let answer = answer.and_then(|payload| if is_review { Ok(()) } else { this.apply_ai_session_response(payload, cx) });
                if is_dialog {
                    this.finish_ai_dialog(answer, window, cx);
                } else {
                    this.repository.conflict_resolution = None;
                    this.repository.conflict_error = answer.err().unwrap_or_default().into();
                }
                cx.notify();
                window.refresh();
            });
        });
        match request {
            AiSessionRequest::Dialog(action) => {
                self.ai = Some(AiDialog { pending_action: Some(action), error: SharedString::default(), task: Some(task) });
            }
            AiSessionRequest::Conflict(target) => {
                self.repository.conflict_error = SharedString::default();
                self.repository.conflict_resolution = Some(PendingConflictResolution { target, _task: task });
            }
        }
        cx.notify();
        window.refresh();
    }

    fn request_ai_session(&self, request: &AiSessionRequest, root: &str, cx: &App) -> Task<Result<Value, String>> {
        let input = match request {
            AiSessionRequest::Dialog("review") => return self.model.read(cx).call("reviewStart", json!({"rootId": self.root}), cx),
            AiSessionRequest::Dialog("custom") => json!({"action": "custom", "root": root, "prompt": self.fields.ai_prompt.read(cx).value().as_ref()}),
            AiSessionRequest::Dialog(action) => json!({"action": action, "root": root}),
            AiSessionRequest::Conflict(ConflictTarget::All) => json!({"action": "resolve", "root": root}),
            AiSessionRequest::Conflict(ConflictTarget::File(path)) => {
                let key = if self.is_ai_plan_mode(cx) { "aiResolveFilePlanPrompt" } else { "aiResolveFilePrompt" };
                let prompt = self.translate(key).replace("{path}", &json!(path).to_string());
                json!({"action": "custom", "root": root, "prompt": prompt})
            }
        };
        self.plugin_request("manage", input, cx)
    }

    fn apply_ai_session_response(&mut self, payload: Value, cx: &App) -> Result<(), String> {
        let session = serde_json::from_value::<AiSession>(payload).map_err(|_| self.translate("aiSessionFailed").to_owned())?;
        if let Some(status) = &mut self.repository.status {
            self.repository.is_ai_running = repository::ai_session_state(&self.model.read(cx).store.snapshot, Some(&session.id)) != "aiRequested";
            status.ai_session = Some(session);
        }
        Ok(())
    }

    fn finish_ai_dialog(&mut self, response: Result<(), String>, window: &mut Window, cx: &mut Context<Self>) {
        match response {
            Ok(()) => {
                self.ai = None;
                window.close_dialog(cx);
            }
            Err(error) => {
                if let Some(ai) = &mut self.ai {
                    ai.pending_action = None;
                    ai.error = error.into();
                    ai.task = None;
                }
            }
        }
    }
}
