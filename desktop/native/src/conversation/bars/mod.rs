mod btw;
mod goal;
mod labels;
mod prompts;
mod queue;
#[cfg(test)]
mod tests;
mod widgets;

use crate::design::{ViewStyle, WindowScope};
use crate::shell::SessionObserver;
use std::collections::{HashMap, HashSet};

use gpui_kit::component::button::Button;
use gpui_kit::component::input::InputState;
use gpui_kit::component::{WindowExt as _, notification::Notification};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::chat::markdown::MarkdownView;
use crate::conversation::composer::Composer;
use crate::conversation::autopilot_notice::{ScreenNotice, notice_rows, read_notice};
use crate::host::model::{Model, ModelEvent};
use crate::shell::dialogs::Dialogs;
use crate::shell::dialogs::questions::Drafts;
use crate::shell::{active_tasks, watch};
use crate::host::store::Store;
use crate::design::theme::Theme;

use labels::bar_label;
use queue::queued_draft;
use widgets::button;

pub use btw::BtwPanel;
pub(crate) use widgets::button as approval_button;

fn items_of(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn text_of(value: &Value) -> &str {
    value.as_str().unwrap_or_default()
}
#[derive(PartialEq)]
struct Cards {
    locale: String,
    conversation: String,
    unknown: bool,
    busy: bool,
    queue_actions_blocked: bool,
    calling: bool,
    side_open: bool,
    main_id: String,
    queue: Value,
    paused: bool,
    permissions: Value,
    logins: Value,
    goal: Value,
    plan: Value,
    screen_notice: Option<ScreenNotice>,
}
fn read_cards(store: &Store) -> Cards {
    let snapshot = &store.snapshot;
    let conversation = store.conversation_id().unwrap_or_default();
    let screen_notice = read_notice(snapshot, conversation);
    let screen_requests = screen_notice.iter().flat_map(|notice| &notice.requests).map(|request| request.permission_id.as_str());
    let shown_elsewhere: Vec<_> = snapshot["computerControl"]["permission"]["id"].as_str().into_iter().chain(screen_requests).map(str::to_owned).collect();
    Cards {
        locale: store.locale().into(),
        conversation: conversation.into(),
        main_id: text_of(&snapshot["principal"]["id"]).into(),
        unknown: snapshot["principal"]["state"] == "unknown",
        busy: store.busy(),
        queue_actions_blocked: snapshot["switching"] == true
            || matches!(snapshot["principal"]["state"].as_str(), Some("unknown" | "cancelling")),
        calling: !snapshot["voice"]["call"].is_null(),
        side_open: !snapshot["sideConversation"].is_null(),
        queue: snapshot["queue"].clone(),
        paused: snapshot["queuePaused"] == true,
        permissions: Value::Array(items_of(&snapshot["permissions"])
            .iter()
            .filter(|request| request["kind"] != "secret")
            .filter(|request| !shown_elsewhere.iter().any(|id| request["id"] == *id))
            .cloned()
            .collect()),
        logins: snapshot["loginRequests"].clone(),
        goal: snapshot["goal"].clone(),
        plan: if snapshot["conversation"]["mode"] == "plan" {
            snapshot["planProposal"].clone()
        } else {
            Value::Null
        },
        screen_notice,
    }
}

fn escape_command(store: &Store, composer_empty: bool) -> Option<&'static str> {
    let voice = &store.snapshot["voice"];
    if !voice["dictation"].is_null() {
        return Some("dictationCancel");
    }
    if voice["call"]["state"] == "speaking" {
        return Some("callInterrupt");
    }
    let stoppable = (store.busy() && store.snapshot["principal"]["state"] != "cancelling") || active_tasks(store) > 0;
    (composer_empty && stoppable).then_some("stopSessionWork")
}

struct AnswerField {
    step: usize,
    input: Entity<InputState>,
    _typing: Subscription,
}

pub struct BarsView {
    pub(crate) composer: Entity<Composer>,
    model: Entity<Model>,
    cards: Cards,
    rendered_conversation: String,
    goal_panel: goal::GoalPanel,
    folded: HashSet<String>,
    answer_fields: HashMap<String, AnswerField>,
    answering: HashSet<String>,
    plan_summary: Option<(String, Entity<MarkdownView>)>,
    deferred: HashMap<String, Vec<Value>>,
    _subs: [Subscription; 3],
    _questions: Option<Subscription>,
}
pub(crate) struct PromptCommand {
    pub(crate) key: &'static str,
    pub(crate) name: &'static str,
    pub(crate) input: Value,
    pub(crate) primary: bool,
}

impl BarsView {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
        let initial_cards = read_cards(&model.read(cx).store);
        let cards_sub =
            watch(&model, cx, SessionObserver { sessions: false, read: read_cards, state: |this: &mut Self| &mut this.cards });
        let changes = cx.subscribe(&model, |this: &mut Self, model, event: &ModelEvent, cx| {
            let ModelEvent::Changed(changed) = event else {
                return;
            };
            if changed.ui { cx.notify(); }
            if !changed.snapshot {
                return;
            }
            let store = &model.read(cx).store;
            let drafts = this.deferred.remove(store.conversation_id().unwrap_or_default());
            if let Some(drafts) = drafts {
                for draft in drafts {
                    Self::restore(&model, draft, cx);
                }
            }
        });
        Self {
            composer,
            model,
            cards: initial_cards,
            rendered_conversation: String::new(),
            goal_panel: Default::default(),
            folded: Default::default(),
            answer_fields: Default::default(),
            answering: Default::default(),
            plan_summary: None,
            deferred: Default::default(),
            _questions: Dialogs::in_window(window, cx).map(|dialogs| cx.observe(&dialogs, |_, _, cx| cx.notify())),
            _subs: [
                cards_sub,
                changes,
                cx.observe_global::<Drafts>(|_, cx| cx.notify()),
            ],
        }
    }

    pub(crate) fn escape(&self, window: &mut Window, cx: &mut Context<Self>) {
        if cx.try_global::<crate::conversation::agent::search::Open>().is_some_and(|open| open.0) {
            return;
        }
        let store = &self.model.read(cx).store;
        if let Some(command) = escape_command(store, self.composer.read(cx).is_empty(cx)) {
            if command == "stopSessionWork" {
                self.composer.update(cx, |composer, cx| composer.stop_work(window, cx));
            } else {
                self.run_command(command, Value::Null, window, cx);
            }
            cx.stop_propagation();
        }
    }

    fn restore(model: &Entity<Model>, draft: Value, cx: &mut Context<Self>) {
        model.update(cx, |_, cx| cx.emit(ModelEvent::Other("restoreDraft".into(), draft)));
    }
    fn run_command(&self, name: &'static str, input: Value, window: &mut Window, cx: &mut Context<Self>) {
        if name == "goalAction" && input["action"] == "remove" {
            let view = cx.entity().downgrade();
            let conversation = self.cards.conversation.clone();
            let goal = self.cards.goal.clone();
            crate::conversation::sessions::confirm_goal_removal(&self.cards.locale, window, cx, move |window, cx| {
                let _ = view.update(cx, |bars, cx| {
                    let store = &bars.model.read(cx).store;
                    let current = &store.snapshot["goal"];
                    if store.conversation_id() == Some(&conversation)
                        && current["startedAt"] == goal["startedAt"] && current["objective"] == goal["objective"] {
                        crate::shell::run_view_command(&bars.model, name, input.clone(), WindowScope { window, cx });
                    }
                });
            });
            return;
        }
        if name == "answerPermission" || (name == "goalAction" && input["action"] == "new") {
            self.composer.update(cx, |composer, cx| composer.focus(window, cx));
        }
        crate::shell::run_view_command(&self.model, name, input, WindowScope { window, cx });
    }

    fn edit_queued(&self, queued: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        if !self.composer.read(cx).is_empty(cx) {
            window.push_notification(Notification::error(bar_label(store.locale(), "queue.editBlocked")), cx);
            return;
        }
        let origin = store.conversation_id().unwrap_or_default().to_owned();
        let draft =
            json!({"text":queued_draft(queued),"attachments":items_of(&queued["attachments"])});
        let result = self.model.read(cx).call("queueRemove", json!({"id":queued["id"]}), cx);
        cx.spawn_in(window, async move |this, cx| {
            let result = result.await;
            let _ = this.update_in(cx, |this, window, cx| match result {
                Ok(Value::Bool(true)) if this.model.read(cx).store.conversation_id() == Some(&origin) => {
                    Self::restore(&this.model, draft, cx)
                }
                Ok(Value::Bool(true)) => this.deferred.entry(origin).or_default().push(draft),
                Err(error) => window.push_notification(Notification::error(error), cx),
                _ => {}
            });
        })
        .detach();
    }

    fn label(&self, key: &str) -> &'static str {
        bar_label(&self.cards.locale, key)
    }
    fn toggle(&mut self, key: &str, cx: &mut Context<Self>) {
        if !self.folded.remove(key) {
            self.folded.insert(key.into());
        }
        cx.notify();
    }
    fn command_button(&self, PromptCommand { key, name, input, primary }: PromptCommand, cx: &mut Context<Self>) -> Button {
        button(key, self.label(key), primary, Theme::global(cx))
            .on_click(cx.listener(move |this, _, window, cx| this.run_command(name, input.clone(), window, cx)))
    }
}

impl BarsView {
    fn forget_other_conversations(&mut self) {
        if self.rendered_conversation != self.cards.conversation {
            self.rendered_conversation.clone_from(&self.cards.conversation);
            self.goal_panel = Default::default();
            self.folded.clear();
            self.answer_fields.clear();
            self.plan_summary = None;
        }
    }

    fn has_cards(&self) -> bool {
        let has_pending_requests = self.cards.unknown
            || self.cards.screen_notice.is_some()
            || !items_of(&self.cards.logins).is_empty()
            || !items_of(&self.cards.permissions).is_empty();
        has_pending_requests
            || !self.cards.plan.is_null()
            || !self.cards.goal.is_null()
            || !items_of(&self.cards.queue).is_empty()
    }

    fn prompt_cards(&mut self, mut content: Stateful<Div>, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        let has_permission = items_of(&self.cards.permissions)
            .iter()
            .any(|request| items_of(&request["questions"]).is_empty());
        for (position, request) in items_of(&self.cards.logins).iter().enumerate() {
            content = content.child(
                div()
                    .id(SharedString::from(format!("login-{}", text_of(&request["engine"]))))
                    .child(self.login(request, !has_permission && position == 0, cx)),
            );
        }
        let mut approval_seen = false;
        self.answer_fields
            .retain(|id, _| items_of(&self.cards.permissions).iter().any(|request| request["id"] == id.as_str()));
        for request in items_of(&self.cards.permissions.clone()) {
            let primary = !approval_seen && items_of(&request["questions"]).is_empty();
            approval_seen |= primary;
            content = content.child(
                div()
                    .id(SharedString::from(format!("permission-{}", text_of(&request["id"]))))
                    .child(self.permission(request, primary, window, cx)),
            );
        }
        content
    }
}

impl BarsView {
    fn screen_notices(&self, theme: &Theme, cx: &App) -> Vec<Div> {
        let Some(notice) = &self.cards.screen_notice else { return Vec::new() };
        let shown_screen = self.model.read(cx).store.ui.autopilot.as_ref().map(|panel| panel.screen_id.as_str());
        notice_rows(&self.model, notice, shown_screen, ViewStyle { locale: &self.cards.locale, theme })
    }
}

impl Render for BarsView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        self.forget_other_conversations();
        let mut content = div()
            .id("bars")
            .flex()
            .flex_col()
            .gap(px(6.))
            .max_h(window.viewport_size().height * 0.45)
            .overflow_y_scroll();
        let primary_plan = items_of(&self.cards.logins).is_empty() && items_of(&self.cards.permissions).is_empty();
        if self.cards.unknown {
            content = content.child(self.reconcile(cx));
        }
        content = content.children(self.screen_notices(&theme, cx));
        content = self.prompt_cards(content, window, cx);
        if !self.cards.plan.is_null() {
            content = content.child(self.plan(primary_plan, cx));
        }
        if !self.cards.goal.is_null() {
            content = content.child(self.goal(cx));
        } else {
            self.goal_panel = Default::default();
        }
        if !items_of(&self.cards.queue).is_empty() {
            content = content.child(self.queue(cx));
        } else {
            self.folded.remove("queue");
        }
        let visible = self.has_cards();
        div()
            .w_full()
            .flex_shrink_0()
            .px(px(24.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .when(visible, |el| el.pb(px(6.)).child(content))
    }
}
