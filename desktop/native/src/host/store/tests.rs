use super::*;
use serde_json::{Value, json};

fn row(id: i64, text: &str) -> Value {
    json!({"id": id, "conversationId": "c1", "actorId": "main", "role": "assistant", "text": text, "recordedAt": "2026-12-02T00:00:00Z"})
}

#[test]
fn agent_display_follows_plugin_updates_and_reuses_the_cache_for_other_deltas() {
    let mut store = Store::default();
    store
        .ready(json!({"snapshot": {"plugins": [
            {"id": "first", "name": "First"},
            {"id": "new-agent", "name": "New Agent", "display": {
                "brandColor": {"light": 0x123456, "dark": 0xabcdef},
                "icon": "new.svg", "preservesIconColors": true, "dashboardOrder": 0,
            }},
        ]}}))
        .unwrap();
    let initial = store.agents.clone();
    assert_eq!(initial.ids(), ["first", "new-agent"]);
    assert_eq!(initial.dashboard_ids(), ["new-agent", "first"]);
    assert_eq!(initial.name("new-agent"), "New Agent");
    assert_eq!(initial.name("unknown"), "unknown");
    assert!(initial.icon("first").is_none());
    let icon = initial.icon("new-agent").unwrap();
    assert_eq!(icon.path, "providers/new.svg");
    assert!(icon.preserves_colors);
    assert_eq!(initial.color("new-agent", false), Some(gpui_kit::rgb(0x123456).into()));
    assert_eq!(initial.color("new-agent", true), Some(gpui_kit::rgb(0xabcdef).into()));

    store.event("snapshot", json!({"principal": {"busy": true}})).unwrap();
    assert!(Arc::ptr_eq(&store.agents, &initial));
    store.event("snapshot", json!({"plugins": [{"id": "new-agent", "name": "Renamed"}]})).unwrap();
    assert_eq!(store.agents.name("new-agent"), "Renamed");
    assert_eq!(store.agents.name("first"), "first");
    store.event("snapshot", json!({"plugins": null})).unwrap();
    assert!(store.agents.ids().is_empty());
}

#[test]
fn feature_catalog_revision_moves_only_when_manifests_flags_or_locale_change() {
    let mut store = Store::default();
    store.ready(json!({"snapshot": {"locale": "pt", "features": {"git": true}, "featureManifests": [{"id": "git"}]}})).unwrap();
    let after_ready = store.feature_catalog_revision;
    store.event("snapshot", json!({"principal": {"busy": true}, "features": {"git": true}, "locale": "pt"})).unwrap();
    assert_eq!(store.feature_catalog_revision, after_ready);
    store.event("snapshot", json!({"features": {"git": false}})).unwrap();
    assert_eq!(store.feature_catalog_revision, after_ready + 1);
    store.event("snapshot", json!({"locale": "en"})).unwrap();
    assert_eq!(store.feature_catalog_revision, after_ready + 2);
    store.event("snapshot", json!({"featureManifests": [{"id": "git"}, {"id": "lsp"}]})).unwrap();
    assert_eq!(store.feature_catalog_revision, after_ready + 3);
}

#[test]
fn snapshot_merges_like_the_webview() {
    let mut store = Store::default();
    assert_eq!(store.apply_snapshot(json!({"notice": "x"}).as_object().unwrap().clone(), false), Changed::default());
    store
        .ready(json!({
            "snapshot": {"version": "1", "conversation": {"id": "c1", "workspace": {"id": "w1"}}, "principal": {"busy": false},
                         "tasks": [{"id": "a", "v": 1}, {"id": "b", "v": 1}], "usage": {"main": 1, "a": 2}, "notice": "old"},
            "transcript": {"conversationId": "c1", "reset": true, "rows": [row(1, "hi")]}
        }))
        .unwrap();
    assert_eq!(store.rows.len(), 1);
    store.event("snapshot", json!({"principal": {"busy": true}, "notice": null, "taskUpdates": [{"id": "a", "v": 2}], "usageUpdates": {"a": null, "b": 3}})).unwrap();
    assert!(store.busy());
    assert_eq!(store.snapshot.get("notice"), None);
    assert_eq!(store.snapshot["tasks"], json!([{"id": "b", "v": 1}, {"id": "a", "v": 2}]));
    assert_eq!(store.snapshot["usage"], json!({"main": 1, "b": 3}));
    store.event("snapshot", json!({"tasks": [{"id": "c"}], "conversation": {"id": "c2", "workspace": {"id": "w2"}}})).unwrap();
    assert_eq!(store.snapshot["tasks"], json!([{"id": "c"}]));
    assert!(store.rows.is_empty());
}

#[test]
fn a_failed_reload_keeps_the_previous_conversation_and_transcript() {
    let mut store = Store::default();
    store
        .ready(json!({
            "snapshot": {"conversation": {"id": "c1"}},
            "transcript": {"conversationId": "c1", "reset": true, "rows": [row(1, "original")]}
        }))
        .unwrap();
    for invalid_reply in [
        json!({"snapshot": {"conversation": {"id": "c2"}}, "sessions": false}),
        json!({"snapshot": {"conversation": {"id": "c2"}}, "transcript": false}),
        json!({"snapshot": {"conversation": {"id": "c2"}},
            "transcript": {"conversationId": "c1", "reset": true, "rows": []}}),
        json!({"snapshot": {"conversation": {"id": "c2"}},
            "transcript": {"conversationId": "c2", "reset": true, "rows": [],
                "sequence": 3, "appends": [{"id": 1, "text": "partial"}]}}),
        json!({"snapshot": null}),
    ] {
        assert!(store.ready(invalid_reply).is_err());
        assert_eq!(store.conversation_id(), Some("c1"));
        assert_eq!(store.rows[0].text, "original");
    }
}

#[test]
fn sequenced_appends_keep_unicode_and_preserve_shared_rows() {
    let mut store = Store::default();
    let mut reasoning = row(2, "cafe");
    reasoning["role"] = json!("reasoning");
    store
        .ready(json!({"snapshot": {"conversation": {"id": "c1"}},
        "transcript": {"conversationId": "c1", "reset": true, "sequence": 1,
            "rows": [row(1, "Olá 🧑"), reasoning, row(3, "unchanged")]}}))
        .unwrap();
    let previous_reply = store.rows[0].clone();
    let unchanged = store.rows[2].clone();
    let delta = json!({"conversationId": "c1", "reset": false, "sequence": 2, "rows": [],
        "appends": [{"id": 1, "text": "‍💻 世界"}, {"id": 2, "text": "\u{301}"}]});
    assert!(store.event("transcript", delta.clone()).unwrap().transcript);
    assert_eq!(store.rows[0].text, "Olá 🧑‍💻 世界");
    assert_eq!(store.rows[1].text, "cafe\u{301}");
    assert_eq!(previous_reply.text, "Olá 🧑");
    assert!(Arc::ptr_eq(&unchanged, &store.rows[2]));
    assert_eq!(store.event("transcript", delta).unwrap(), Changed::default());
}

#[test]
fn a_gap_keeps_the_previous_transcript_until_a_full_reset() {
    let mut store = Store::default();
    store
        .ready(json!({"snapshot": {"conversation": {"id": "c1"}},
        "transcript": {"conversationId": "c1", "reset": true, "sequence": 1,
            "rows": [row(1, "old"), row(2, "trim me")]}}))
        .unwrap();
    let gap = json!({"conversationId": "c1", "reset": false, "sequence": 3, "firstVisibleMessageId": 2,
        "rows": [row(4, "new")], "appends": [{"id": 2, "text": " suffix"}]});
    let change = store.event("transcript", gap.clone()).unwrap();
    assert!(change.transcript_resync);
    assert!(!change.transcript);
    assert_eq!(store.event("transcript", gap).unwrap(), Changed::default());
    assert_eq!(store.rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(), ["old", "trim me"]);
    store
        .event(
            "transcript",
            json!({"conversationId": "c1", "reset": true, "sequence": 4,
        "rows": [row(2, "edited in the missing event suffix"), row(3, "also missed"), row(4, "new")]}),
        )
        .unwrap();
    assert_eq!(store.rows.iter().map(|row| row.id).collect::<Vec<_>>(), [2, 3, 4]);
    assert!(!store.is_transcript_resync_pending);
    let change = store
        .event(
            "transcript",
            json!({"conversationId": "c1", "reset": false, "sequence": 5,
        "firstVisibleMessageId": 3, "rows": [row(3, "shorter")], "appends": [{"id": 4, "text": " ✅"}]}),
        )
        .unwrap();
    assert!(change.transcript);
    assert_eq!(store.rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(), ["shorter", "new ✅"]);
}

#[test]
fn a_session_change_rejects_old_rows_and_unavailable_append_bases() {
    let mut store = Store::default();
    store
        .ready(json!({"snapshot": {"conversation": {"id": "c1", "workspace": {"id": "w"}}},
        "transcript": {"conversationId": "c1", "reset": true, "sequence": 1, "rows": [row(1, "before")]}}))
        .unwrap();
    store.event("snapshot", json!({"conversation": {"id": "c2", "workspace": {"id": "w"}}})).unwrap();
    assert!(store.rows.is_empty());
    let stale = json!({"conversationId": "c1", "reset": false, "sequence": 2,
        "rows": [], "appends": [{"id": 1, "text": " stale"}]});
    assert_eq!(store.event("transcript", stale).unwrap(), Changed::default());
    let unavailable = json!({"conversationId": "c2", "reset": false, "sequence": 2,
        "rows": [], "appends": [{"id": 1, "text": " without a base"}]});
    assert!(store.event("transcript", unavailable).unwrap().transcript_resync);
    let mut new_row = row(1, "other");
    new_row["conversationId"] = json!("c2");
    store.event("transcript", json!({"conversationId": "c2", "reset": true, "sequence": 3, "rows": [new_row]})).unwrap();
    assert_eq!(store.rows[0].text, "other");
}

#[test]
fn transcript_patches_rows_in_place() {
    let mut store = Store::default();
    store
        .ready(json!({"snapshot": {"version": "1", "conversation": {"id": "c1", "workspace": {"id": "w"}}},
                       "transcript": {"conversationId": "c1", "reset": true, "rows": [row(1, "a"), row(3, "c")]}}))
        .unwrap();
    let kept = store.rows[0].clone();
    assert!(
        store
            .event(
                "transcript",
                json!({"conversationId": "c1", "reset": false, "rows": [row(1, "a"), row(3, "cd"), row(2, "b")]})
            )
            .unwrap()
            .transcript
    );
    assert!(std::sync::Arc::ptr_eq(&kept, &store.rows[0]));
    assert_eq!(store.rows.iter().map(|row| (row.id, row.text.as_str())).collect::<Vec<_>>(), [(1, "a"), (2, "b"), (3, "cd")]);
    assert!(
        !store.event("transcript", json!({"conversationId": "c1", "reset": false, "rows": [row(3, "cd")]})).unwrap().transcript
    );
    assert!(
        !store.event("transcript", json!({"conversationId": "other", "reset": false, "rows": [row(9, "x")]})).unwrap().transcript
    );
    store
        .event("transcript", json!({"conversationId": "c1", "reset": false, "firstVisibleMessageId": 2, "rows": [row(4, "d")]}))
        .unwrap();
    assert_eq!(store.rows.iter().map(|row| row.id).collect::<Vec<_>>(), [2, 3, 4]);
}

#[test]
fn sessions_follow_ids_and_reset() {
    let row = |id: &str, title: &str| json!({"id": id, "title": title, "engine": "codex", "createdAt": "t", "current": false, "heldElsewhere": false});
    let mut store = Store::default();
    store
        .event("sessions", json!({"workspaceId": "w", "reset": true, "ids": ["a", "b"], "rows": [row("a", "A"), row("b", "B")]}))
        .unwrap();
    let untouched = store.sessions.as_ref().unwrap().list[1].clone();
    store.event("sessions", json!({"workspaceId": "w", "reset": false, "ids": ["b", "a"], "rows": [row("a", "A2")]})).unwrap();
    let list = &store.sessions.as_ref().unwrap().list;
    assert_eq!(list.iter().map(|row| row.title.as_str()).collect::<Vec<_>>(), ["B", "A2"]);
    assert!(std::sync::Arc::ptr_eq(&untouched, &list[0]));
    store.event("sessions", json!({"workspaceId": "w", "reset": false, "ids": ["a"], "rows": []})).unwrap();
    assert_eq!(store.sessions.as_ref().unwrap().list.len(), 1);
    assert_eq!(store.sessions.as_ref().unwrap().rows_by_id.len(), 1);
    store.ready(json!({"snapshot": {"version": 1, "conversation": {"id": "c", "workspace": {"id": "w"}}}})).unwrap();
    assert_eq!(store.sessions_here().map(|sessions| sessions.list.len()), Some(1));
    store.event("snapshot", json!({"conversation": {"id": "d", "workspace": {"id": "v"}}})).unwrap();
    assert!(store.sessions_here().is_none());
}
