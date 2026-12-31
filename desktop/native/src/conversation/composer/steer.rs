use serde_json::{Value, json};

use super::snapshot::ComposerSnapshot;

pub(super) fn steer_command(view: &ComposerSnapshot, draft: &str, attachments: &[Value]) -> Option<(&'static str, Value)> {
    let is_turn_unavailable = !view.busy || view.cancelling || view.dictation.is_some();
    if is_turn_unavailable || view.switching || !view.connected || !view.is_principal_connected {
        return None;
    }
    let message = draft.trim();
    if message.is_empty() && attachments.is_empty() {
        let first_queued = view.first_queued_id.as_ref()?;
        return Some(("queueSendNow", json!({ "id": first_queued })));
    }
    if !view.can_steer || message.is_empty() || !attachments.is_empty() || message.starts_with('/') {
        return None;
    }
    Some(("steer", json!({ "text": draft })))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn working() -> ComposerSnapshot {
        ComposerSnapshot {
            connected: true,
            is_principal_connected: true,
            busy: true,
            can_steer: true,
            ..ComposerSnapshot::default()
        }
    }

    #[test]
    fn an_empty_composer_sends_the_first_queued_message_now() {
        let queued = ComposerSnapshot { first_queued_id: Some("q1".into()), ..working() };
        assert_eq!(steer_command(&queued, " ", &[]), Some(("queueSendNow", json!({"id": "q1"}))));
        assert_eq!(steer_command(&queued, "x", &[]).unwrap().0, "steer");
        assert_eq!(steer_command(&queued, "", &[json!({"id":"file"})]), None);
    }

    #[test]
    fn a_typed_message_steers_the_running_turn() {
        assert_eq!(steer_command(&working(), "mude", &[]), Some(("steer", json!({"text": "mude"}))));
    }

    #[test]
    fn nothing_steers_when_the_turn_is_idle_or_the_draft_would_lose_data() {
        let idle = ComposerSnapshot { busy: false, ..working() };
        assert_eq!(steer_command(&idle, "x", &[]), None);
        assert_eq!(steer_command(&idle, "", &[]), None);
        assert_eq!(steer_command(&working(), "x", &[json!({"id": "a"})]), None);
        assert_eq!(steer_command(&working(), "/compact", &[]), None);
        let unsupported = ComposerSnapshot { can_steer: false, ..working() };
        assert_eq!(steer_command(&unsupported, "x", &[]), None);
        let cancelling = ComposerSnapshot { cancelling: true, ..working() };
        assert_eq!(steer_command(&cancelling, "x", &[]), None);
        let switching = ComposerSnapshot { switching: true, ..working() };
        assert_eq!(steer_command(&switching, "x", &[]), None);
    }
}
