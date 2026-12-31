use super::{
    ComposerSnapshot, append_draft, models_scope, outgoing_command, queues_draft, read_snapshot, rejected_draft, toolkit_count,
};
use crate::host::store::Store;
use serde_json::json;

fn ready() -> ComposerSnapshot {
    ComposerSnapshot { connected: true, is_principal_connected: true, ..ComposerSnapshot::default() }
}

#[test]
fn input_growth_tracks_the_available_chat_height_and_zoom() {
    use gpui_kit::px;
    assert_eq!(super::input_row_limit(px(600.), px(20.)), 12);
    assert_eq!(super::input_row_limit(px(180.), px(20.)), 3);
    assert_eq!(super::input_row_limit(px(180.), px(28.)), 2);
    assert_eq!(super::input_row_limit(px(0.), px(28.)), 2);
}

#[test]
fn alt_enter_and_ctrl_j_break_the_line() {
    let key = |text: &'static str| super::newline(&gpui_kit::Keystroke::parse(text).unwrap());
    assert!(key("alt-enter") && key("ctrl-j"));
    assert!(!key("enter") && !key("shift-enter") && !key("j"));
}

#[test]
fn submitting_requires_a_connected_principal_except_for_sidebar_questions() {
    assert_eq!(outgoing_command(&ready(), "  \n", &[]), None);
    assert_eq!(outgoing_command(&ready(), "oi\n", &[]), Some(("submit", json!({"text": "oi\n", "attachments": []}))));
    let file = [json!({"id": "a"})];
    assert_eq!(outgoing_command(&ready(), "", &file).unwrap().1["attachments"], json!([{"id": "a"}]));
    for held in [
        ComposerSnapshot { connected: false, ..ready() },
        ComposerSnapshot { is_principal_connected: false, ..ready() },
        ComposerSnapshot { switching: true, ..ready() },
        ComposerSnapshot { dictation: Some("recording".into()), ..ready() },
    ] {
        assert_eq!(outgoing_command(&held, "oi", &[]), None);
    }
    let switching = ComposerSnapshot { switching: true, ..ready() };
    assert_eq!(outgoing_command(&switching, "/btw why?", &[]), Some(("askSideConversation", json!({"question": "why?"}))));
    assert_eq!(outgoing_command(&ready(), "/btwx", &[]).unwrap().0, "submit");
}

#[test]
fn rejected_messages_preserve_original_text_and_attachments() {
    let sent = json!({"text": "oi", "attachments": [{"id": "a"}]});
    assert_eq!(rejected_draft("submit", &sent), Some(sent));
    let directed = json!({"text": "direcione"});
    assert_eq!(rejected_draft("steer", &directed), Some(directed));
    assert_eq!(rejected_draft("stopSessionWork", &json!(null)), None);
    assert_eq!(rejected_draft("askSideConversation", &json!({"question": "why?"})), Some(json!({"text": "/btw why?"})));
}

#[test]
fn busy_submission_queues_messages_and_attachments() {
    let busy = ComposerSnapshot { busy: true, ..ready() };
    assert!(queues_draft(&busy, "oi", &[]));
    assert!(queues_draft(&busy, "", &[json!({"id": "file"})]));
    assert!(!queues_draft(&busy, "/btw why?", &[]));
    assert!(!queues_draft(&busy, "/compact", &[]));
    assert!(!queues_draft(&ready(), "oi", &[]));
}

#[test]
fn a_returned_draft_keeps_the_newer_whiteboard_image_on_submit() {
    let latest = json!({"id":"b","kind":"file","source":"whiteboard","path":"/b.png"});
    let returned = json!({"id":"a","kind":"file","source":"whiteboard","path":"/a.png"});
    let document = json!({"id":"c","kind":"file","path":"/notes.pdf"});
    let mut attachments = vec![latest.clone()];
    let draft = append_draft("", &mut attachments, &json!({"text":"veja","attachments":[returned,document]}));
    let (command, payload) = outgoing_command(&ready(), &draft, &attachments).unwrap();
    assert_eq!(command, "submit");
    assert_eq!(payload, json!({"text":"veja","attachments":[latest,document]}));
}

#[test]
fn returned_message_joins_the_typed_one() {
    let mut held = vec![json!({"id": "a"})];
    let text = append_draft("typed", &mut held, &json!({"text": "back", "attachments": [{"id": "a"}, {"id": "b"}]}));
    assert_eq!(text, "typed\n\nback");
    assert_eq!(held.len(), 2);
    assert_eq!(append_draft("", &mut held, &json!({"text": "back"})), "back");
}

#[test]
fn picker_shows_the_switch_target_and_scopes_the_catalogue_to_the_engine() {
    let mut store = Store::default();
    store
        .ready(json!({"snapshot": {
            "version": "1",
            "conversation": {"id": "c", "engine": "claude", "model": "opus", "mode": "code", "workspace": {"id": "w"}},
            "model": {"id": "opus", "name": "Opus", "efforts": ["low", "high"], "defaultEffort": "high"},
            "plugins": [{"id": "claude", "name": "Claude Code", "connected": true}, {"id": "codex", "name": "Codex", "connected": true}],
            "modelCatalogue": {"engine": "claude", "models": [{"id": "opus", "name": "Opus", "efforts": ["low", "high"]}]}
        }}))
        .unwrap();
    let now = read_snapshot(&store, None);
    assert_eq!((now.model_name.as_deref(), now.effort.as_deref(), now.mode.as_str()), (Some("Opus"), Some("high"), "auto"));
    assert!(now.connected && now.is_principal_connected && now.ultracode_offered);
    assert_eq!(models_scope(&now), Some(("c".into(), "claude".into())));
    store.event("snapshot", json!({"switching": true, "switchTarget": {"engine": "codex", "mode": "plan"}})).unwrap();
    let going = read_snapshot(&store, None);
    assert_eq!((going.engine.as_str(), going.model_name, going.models.len(), going.efforts.len()), ("codex", None, 0, 0));
    assert_eq!(models_scope(&read_snapshot(&store, None)), None);
    store
        .event("snapshot", json!({"switching": false, "conversation": {"id": "c", "engine": "codex", "workspace": {"id": "w"}}}))
        .unwrap();
    assert_eq!(models_scope(&read_snapshot(&store, None)), Some(("c".into(), "codex".into())));
}

#[test]
fn the_toolkit_counts_skills_commands_and_agents() {
    assert_eq!(toolkit_count(&json!(null)), 0);
    assert_eq!(
        toolkit_count(&json!({"skills": [1, 2], "commands": [3], "agents": [4, 5, 6],
            "mcp": [7], "instructions": [8], "particularities": [9]})),
        6
    );
}
