use super::{ListEdit, block_props, list_edit, review_targets, has_newly_sent_message};
use crate::conversation::chat::blocks::{Block, BlockBody, group_rows, regroup_rows};
use crate::conversation::chat::rows::same_block;
use crate::host::store::{Message, Store};
use serde_json::json;
use std::sync::Arc;

fn message(id: i64, role: &str, text: &str) -> Arc<Message> {
    Arc::new(Message {
        id,
        conversation_id: "c".into(),
        actor_id: "principal:1".into(),
        role: role.into(),
        text: text.into(),
        engine: Some("claude".into()),
        mentions: Vec::new(),
        sender: None,
        recorded_at: "2026-12-02T10:00:00Z".into(),
    })
}

fn row(id: i64, role: &str, head: bool) -> Block {
    Block { key: id, head, body: BlockBody::Row(message(id, role, "x")) }
}

#[test]
fn the_list_moves_only_what_changed() {
    assert_eq!(list_edit(&[1, 2, 3], &[1, 2, 3]), ListEdit::Keep);
    assert_eq!(list_edit(&[1, 2], &[1, 2, 5]), ListEdit::Splice { front: 0, prepended: 0, at: 2, removed: 0, added: 1 });
    assert_eq!(list_edit(&[1, 2, 3], &[2, 3, 4]), ListEdit::Splice { front: 1, prepended: 0, at: 2, removed: 0, added: 1 });
    assert_eq!(list_edit(&[], &[7]), ListEdit::Splice { front: 0, prepended: 0, at: 0, removed: 0, added: 1 });
    assert_eq!(list_edit(&[5, 6], &[1, 2]), ListEdit::Reset);
    assert_eq!(list_edit(&[1], &[]), ListEdit::Reset);
    assert_eq!(list_edit(&[5, 6], &[1, 2, 5, 6]), ListEdit::Splice { front: 0, prepended: 2, at: 4, removed: 0, added: 0 });
    assert_eq!(list_edit(&[5, 6], &[1, 4, 6]), ListEdit::Splice { front: 1, prepended: 2, at: 3, removed: 0, added: 0 });
    assert_eq!(list_edit(&[1, 2], &[1, 3, 4]), ListEdit::Splice { front: 0, prepended: 0, at: 1, removed: 1, added: 2 });
}

#[test]
fn a_message_just_sent_brings_the_list_to_its_end() {
    let blocks = [row(1, "user", true), row(2, "assistant", true), row(3, "user", true)];
    assert!(has_newly_sent_message(&[1, 2], &blocks));
    assert!(!has_newly_sent_message(&[1, 2, 3], &blocks));
    assert!(!has_newly_sent_message(&[1], &blocks[..2]));
    let answered = [row(1, "user", true), row(3, "user", true), row(4, "assistant", true)];
    assert!(has_newly_sent_message(&[1], &answered));
    assert!(!has_newly_sent_message(&[4], &answered));
    assert!(!has_newly_sent_message(&[], &[]));
}

#[test]
fn a_reply_reviews_its_request() {
    let blocks = [row(1, "user", true), row(2, "assistant", true), row(3, "assistant", false)];
    let reviews = review_targets(&blocks);
    assert_eq!((reviews.get(&2), reviews.get(&3), reviews.get(&1)), (Some(&1), Some(&1), None));
    assert!(review_targets(&blocks[1..]).is_empty());
}

#[test]
fn props_follow_the_turn() {
    let blocks = vec![row(1, "user", true), row(2, "assistant", true), row(3, "user", true)];
    let props = block_props(&blocks, true, "en", None);
    assert_eq!(props.iter().map(|p| p.gap).collect::<Vec<_>>(), [0., 24., 24.]);
    assert!(!props[1].current && !props[1].writing);
    assert_eq!(props[2].pending_status, Some("Preparing the agent…"));
    assert!(props[0].pending_status.is_none());
    let answered = block_props(&blocks[..2], true, "en", None);
    assert!(answered[1].writing && answered.iter().all(|block| block.pending_status.is_none()));
    let idle = block_props(&blocks[..2], false, "en", None);
    assert!(!idle[1].writing && !idle[1].current);
}

#[test]
fn pending_status_clears_on_cancel_or_first_visible_token() {
    let request = row(1, "user", true);
    let request_props = |busy| block_props(std::slice::from_ref(&request), busy, "pt", None).remove(0);
    assert_eq!(request_props(true).pending_status, Some("Preparando o agente…"));
    assert_eq!(request_props(false).pending_status, None);

    let reply_props = |text, busy| {
        let reply = Block { key: 2, head: true, body: BlockBody::Row(message(2, "assistant", text)) };
        block_props(&[request.clone(), reply], busy, "pt", None)
    };
    let waiting = reply_props(" ", true);
    assert_eq!(waiting[0].pending_status, None);
    assert_eq!(waiting[1].pending_status, Some("Preparando a resposta…"));
    assert_eq!(reply_props("", false)[1].pending_status, None);
    let streaming = reply_props("Olá", true);
    assert_eq!(streaming[1].pending_status, None);
    assert!(!waiting[1].text_only(&streaming[1]));
}

#[test]
fn a_streamed_token_changes_one_block() {
    let question = row(1, "assistant", true);
    let same = Block { key: 1, head: true, body: question.body.clone() };
    let grown = row(1, "assistant", true);
    assert!(same_block(&question, &same));
    assert!(!same_block(&question, &grown));
    let props = |block: Block| block_props(&[block], true, "en", None).remove(0);
    let streamed = Block { key: 1, head: true, body: BlockBody::Row(message(1, "assistant", "xy")) };
    assert!(props(question.clone()).text_only(&props(streamed)));
    let mut other = (*message(1, "assistant", "xy")).clone();
    other.actor_id = "agent:2".into();
    let moved = Block { key: 1, head: true, body: BlockBody::Row(Arc::new(other)) };
    assert!(!props(question).text_only(&props(moved)));
}

#[test]
fn reply_metadata_with_unchanged_text_invalidates_the_rendered_block() {
    let mut store = Store::default();
    let mut reply = json!({"id": 1, "conversationId": "c", "actorId": "principal:c",
        "role": "assistant", "text": "Resposta completa 🧑‍💻", "recordedAt": "2026-12-02T00:00:00Z",
        "sender": {"id": "principal:c", "name": "Agent", "engine": "codex"}});
    store
        .ready(json!({"snapshot": {"conversation": {"id": "c"}},
        "transcript": {"conversationId": "c", "reset": true, "sequence": 1, "rows": [reply]}}))
        .unwrap();
    let before = group_rows(&store.rows);
    reply["sender"]["reply"] = json!({"completed": true});
    let changed = store
        .event(
            "transcript",
            json!({"conversationId": "c", "reset": false,
        "sequence": 2, "rows": [reply]}),
        )
        .unwrap();
    assert!(changed.transcript);
    let after = regroup_rows(&before, &store.rows);
    assert!(!same_block(&before[0], &after[0]));
    let (BlockBody::Row(previous_reply), BlockBody::Row(updated_reply)) = (&before[0].body, &after[0].body) else {
        panic!("expected standalone reply blocks");
    };
    assert_eq!(previous_reply.text, updated_reply.text);
    assert_eq!(updated_reply.sender.as_ref().unwrap()["reply"], reply["sender"]["reply"]);
    let before_props = block_props(&before, false, "en", None);
    let after_props = block_props(&after, false, "en", None);
    assert!(!before_props[0].text_only(&after_props[0]));
}
