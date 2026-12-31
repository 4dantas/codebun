use super::{Composer, ComposerSnapshot, Draft, list};
use gpui_kit::{Context, Window};
use serde_json::{Value, json};
use std::collections::HashSet;
use std::time::Duration;

const QUEUE_CONFIRMATION_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) struct PrioritySend {
    conversation: String,
    turn: (String, u64),
    draft: Draft,
    known_messages: HashSet<String>,
}

impl PrioritySend {
    fn from_snapshot(view: &ComposerSnapshot, draft: Draft, snapshot: &Value) -> Option<Self> {
        Some(Self {
            conversation: view.conversation.clone(),
            turn: active_turn(snapshot)?,
            draft,
            known_messages: list(snapshot, "/queue")
                .iter()
                .filter_map(|queued| queued["id"].as_str().map(str::to_owned))
                .collect(),
        })
    }

    fn matches_turn(&self, view: &ComposerSnapshot, snapshot: &Value) -> bool {
        self.conversation == view.conversation
            && !view.switching
            && active_turn(snapshot).as_ref() == Some(&self.turn)
    }

    fn queued_id<'a>(&self, snapshot: &'a Value) -> Option<&'a str> {
        let mut matches = list(snapshot, "/queue").iter().filter_map(|queued| {
            let message_id = queued["id"].as_str()?;
            (!self.known_messages.contains(message_id)
                && queued["draft"].as_str() == Some(&self.draft.0)
                && list(queued, "/attachments") == self.draft.1)
                .then_some(message_id)
        });
        let message_id = matches.next()?;
        matches.next().is_none().then_some(message_id)
    }

    pub(super) fn matches_draft(&self, draft: &Value) -> bool {
        draft["text"].as_str() == Some(&self.draft.0) && list(draft, "/attachments") == self.draft.1
    }
}

fn active_turn(snapshot: &Value) -> Option<(String, u64)> {
    let principal = &snapshot["principal"];
    if principal["busy"] != true || matches!(principal["state"].as_str(), Some("cancelling" | "unknown")) {
        return None;
    }
    Some((principal["id"].as_str()?.to_owned(), principal["startedAt"].as_u64()?))
}

impl Composer {
    pub(super) fn can_interrupt_and_send(&self, draft: &str) -> bool {
        let can_prioritize = self.priority_send.is_none() && self.view.has_active_turn && !self.view.cancelling;
        can_prioritize && super::queues_draft(&self.view, draft, &self.attachments) && self.extras.pending.is_empty()
    }

    pub(super) fn interrupt_and_send(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let draft = self.input.read(cx).value().to_string();
        if !self.can_interrupt_and_send(&draft) {
            return;
        }
        let store = &self.model.read(cx).store;
        if store.conversation_id() != Some(&self.view.conversation) {
            return;
        }
        let Some(priority) = PrioritySend::from_snapshot(&self.view, (draft, self.attachments.clone()), &store.snapshot) else {
            return;
        };
        self.priority_send = Some(priority);
        self.priority_timeout = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(QUEUE_CONFIRMATION_TIMEOUT).await;
            let _ = this.update(cx, |this, cx| this.clear_priority_send(cx));
        }));
        self.send(window, cx);
    }

    pub(super) fn prioritize_queued_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(priority) = &self.priority_send else { return };
        let snapshot = &self.model.read(cx).store.snapshot;
        if !priority.matches_turn(&self.view, snapshot) {
            self.clear_priority_send(cx);
        } else if let Some(message_id) = priority.queued_id(snapshot) {
            let input = json!({ "id": message_id });
            self.clear_priority_send(cx);
            self.run("queueSendNow", input, window, cx);
        }
    }

    pub(super) fn clear_priority_send(&mut self, cx: &mut Context<Self>) {
        self.priority_send = None;
        self.priority_timeout = None;
        cx.notify();
    }

    pub(crate) fn stop_work(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.clear_priority_send(cx);
        self.run("stopSessionWork", Value::Null, window, cx);
    }
}

pub(super) fn has_active_turn(snapshot: &Value) -> bool {
    active_turn(snapshot).is_some()
}

#[cfg(test)]
mod tests {
    use super::{Composer, ComposerSnapshot, PrioritySend};
    use crate::design::theme::Theme;
    use crate::host::{bridge::Bridge, model::Model};
    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::{Value, json};

    #[test]
    fn priority_send_requires_a_new_unambiguous_queue_item_with_the_exact_draft() {
        let view = ComposerSnapshot { conversation: "session".into(), ..Default::default() };
        let mut snapshot = json!({
            "principal": {"id": "main", "state": "running", "busy": true, "startedAt": 10},
            "queue": [{"id": "previous", "draft": "again", "attachments": [{"id": "file"}]}]
        });
        let priority = PrioritySend::from_snapshot(&view, ("again".into(), vec![json!({"id": "file"})]), &snapshot).unwrap();
        assert_eq!(priority.queued_id(&snapshot), None);
        let queue = snapshot["queue"].as_array_mut().unwrap();
        queue.push(json!({"id": "other", "draft": "again", "attachments": []}));
        queue.push(json!({"id": "new", "draft": "again", "attachments": [{"id": "file"}]}));
        assert_eq!(priority.queued_id(&snapshot), Some("new"));
        assert!(priority.matches_turn(&view, &snapshot));
        snapshot["principal"]["startedAt"] = json!(11);
        assert!(!priority.matches_turn(&view, &snapshot));
        snapshot["principal"]["startedAt"] = json!(10);
        assert!(!priority.matches_turn(&ComposerSnapshot::default(), &snapshot));
        snapshot["principal"]["state"] = json!("cancelling");
        assert!(!priority.matches_turn(&view, &snapshot));
        snapshot["queue"].as_array_mut().unwrap().push(json!({"id": "duplicate", "draft": "again", "attachments": [{"id": "file"}]}));
        assert_eq!(priority.queued_id(&snapshot), None);
    }
    #[test]
    fn interrupt_and_send_waits_for_the_host_queue_and_keeps_a_newer_draft() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| {
                let mut model = Model::new(bridge, inbound, cx);
                model.store.snapshot = json!({
                    "conversation": {"id": "session", "engine": "gemini"},
                    "principal": {"id": "main", "state": "running", "engine": "gemini", "busy": true, "startedAt": 10},
                    "plugins": [{"id": "gemini", "connected": true}],
                    "draft": {"text": "send this", "attachments": [{"id": "file"}]},
                    "queue": [{"id": "previous", "draft": "earlier"}]
                });
                model
            });
            let (handle, composer) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Composer::new(model.clone(), window, cx))
            }).unwrap();
            let take_commands = || requests.try_iter()
                .map(|line| serde_json::from_str::<Value>(&line).unwrap())
                .filter(|request| matches!(request["command"].as_str(), Some("submit" | "queueSendNow" | "stopSessionWork" | "steer")))
                .map(|request| (request["command"].clone(), request["input"].clone()))
                .collect::<Vec<_>>();
            handle.update(cx, |_, window, cx| {
                window.draw(cx).clear(cx);
                composer.update(cx, |composer, cx| {
                    composer.send_now(window, cx);
                    assert_eq!(composer.input.read(cx).value().as_ref(), "send this");
                    assert!(take_commands().is_empty());
                    composer.interrupt_and_send(window, cx);
                    composer.fill("next draft".into(), window, cx);
                    composer.prioritize_queued_draft(window, cx);
                });
                assert_eq!(take_commands(), vec![(json!("submit"), json!({"text": "send this", "attachments": [{"id": "file"}]}))]);
                model.update(cx, |model, _| {
                    model.store.snapshot["queue"].as_array_mut().unwrap()
                        .push(json!({"id": "new", "draft": "send this", "attachments": [{"id": "file"}]}));
                });
                composer.update(cx, |composer, cx| {
                    composer.prioritize_queued_draft(window, cx);
                    assert_eq!(composer.input.read(cx).value().as_ref(), "next draft");
                });
                assert_eq!(take_commands(), vec![(json!("queueSendNow"), json!({"id": "new"}))]);
                composer.update(cx, |composer, cx| {
                    composer.stop_work(window, cx);
                    assert_eq!(composer.input.read(cx).value().as_ref(), "next draft");
                });
                assert_eq!(take_commands(), vec![(json!("stopSessionWork"), Value::Null)]);
            }).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }

}
