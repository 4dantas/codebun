use super::btw::side_quote;
use super::{escape_command, read_cards};
use crate::host::store::Store;
use serde_json::{Value, json};

fn store(snapshot: Value) -> Store {
    Store {
        snapshot,
        ..Store::default()
    }
}

#[test]
fn cards_ignore_unrelated_updates_and_hide_a_proposal_outside_plan() {
    let mut state_store = store(
        json!({"conversation":{"mode":"auto"},"principal":{"busy":true},"planProposal":{"summary":"review"},"voice":{"call":{}}}),
    );
    let before = read_cards(&state_store);
    assert!(before.busy && before.calling && before.plan.is_null());
    state_store.snapshot["usage"] = json!({"total":42});
    state_store.snapshot["activity"] = json!({"p":{"title":"Edit"}});
    assert!(before == read_cards(&state_store));
    state_store.snapshot["conversation"]["mode"] = "plan".into();
    assert_eq!(read_cards(&state_store).plan["summary"], "review");
}

#[test]
fn queue_actions_are_blocked_during_cancellation_switching_and_reconciliation() {
    for snapshot in [
        json!({"principal":{"state":"cancelling","busy":true}}),
        json!({"switching":true}),
        json!({"principal":{"state":"unknown"}}),
    ] {
        assert!(read_cards(&store(snapshot)).queue_actions_blocked);
    }
    let ready = store(json!({"principal":{"state":"running","busy":true}}));
    assert!(!read_cards(&ready).queue_actions_blocked);
}

#[test]
fn delegate_alone_can_be_stopped_while_composer_is_empty() {
    let mut state_store =
        store(json!({"principal":{"id":"principal","state":"idle","busy":false},"tasks":[{"state":"running"}]}));
    assert_eq!(escape_command(&state_store, true), Some("stopSessionWork"));
    assert_eq!(escape_command(&state_store, false), None);
    state_store.snapshot["principal"] = json!({"busy":true,"state":"cancelling"});
    assert_eq!(escape_command(&state_store, true), Some("stopSessionWork"));
    state_store.snapshot["tasks"] = json!([{"state":"completed"}]);
    assert_eq!(escape_command(&state_store, true), None);
    state_store.snapshot["principal"]["state"] = "running".into();
    assert_eq!(escape_command(&state_store, true), Some("stopSessionWork"));
}

#[test]
fn escape_handles_voice_before_a_running_turn() {
    let mut state_store = store(json!({"principal":{"busy":true}, "voice":{"call":{"state":"speaking"}, "dictation":"recording"}}));
    assert_eq!(escape_command(&state_store, true), Some("dictationCancel"));
    state_store.snapshot["voice"]["dictation"] = Value::Null;
    assert_eq!(escape_command(&state_store, false), Some("callInterrupt"));
}

#[test]
fn side_answers_become_individually_removable_text_attachments() {
    let draft = side_quote(42, "first\n\nlast", "en");
    let quote = &draft["attachments"][0];
    assert_eq!(quote["name"], "Quote · message 42");
    assert_eq!(quote["kind"], "text");
    assert_eq!(quote["text"], "Excerpt from message 42:\n> first\n> \n> last");
    assert_ne!(quote["id"], side_quote(42, "again", "en")["attachments"][0]["id"]);
}
