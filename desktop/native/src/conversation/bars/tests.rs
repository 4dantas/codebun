use super::btw::side_quote;
use super::{BarsView, escape_command, read_cards};
use crate::design::theme::Theme;
use crate::host::bridge::Bridge;
use crate::host::model::Model;
use crate::host::store::Store;
use crate::shell::dialogs::questions;
use gpui_kit::component::Root;
use gpui_kit::{AppContext as _, Empty, WindowOptions, platform};
use serde_json::{Value, json};
use std::time::Duration;

fn store(snapshot: Value) -> Store {
    Store {
        snapshot,
        ..Store::default()
    }
}

#[test]
fn the_floating_panel_owns_only_its_computer_permission() {
    let mut state_store = store(json!({
        "permissions": [{"id":"ordinary"}, {"id":"control"}],
        "computerControl": {"phase":"asking", "permission":{"id":"control"}}
    }));
    assert_eq!(read_cards(&state_store).permissions, json!([{"id":"ordinary"}]));
    state_store.snapshot["computerControl"] = Value::Null;
    assert_eq!(read_cards(&state_store).permissions, state_store.snapshot["permissions"]);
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

#[test]
fn a_card_answer_survives_until_the_host_accepts_it() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, requests) = Bridge::record_requests();
        let host = bridge.clone();
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let empty = cx.new(|_| Empty);
            cx.new(|cx| Root::new(empty, window, cx))
        })
        .unwrap();
        let bars = window.update(cx, |_, window, cx| cx.new(|cx| BarsView::new(model.clone(), window, cx))).unwrap();
        let draft_of = |cx: &mut gpui_kit::App| questions::saved("req", cx).map(|draft| draft.typed().to_owned());
        let send = {
            let bars = bars.clone();
            move |cx: &mut gpui_kit::App| {
                window
                    .update(cx, |_, window, cx| {
                        bars.update(cx, |bars, cx| bars.send_answer("req", json!({"allow":true}), window, cx));
                    })
                    .unwrap();
            }
        };
        questions::edit("req", &json!([{"question":"Why?"}]), cx, |draft| draft.type_answer("because".into()));
        send(cx);
        assert_eq!(draft_of(cx).as_deref(), Some("because"));
        cx.spawn(async move |cx| {
            let pause = Duration::from_millis(50);
            host.reply_to_test_request(&requests, "answerPermission", json!({"error":"refused"}));
            cx.background_executor().timer(pause).await;
            cx.update(|cx| {
                assert_eq!(draft_of(cx).as_deref(), Some("because"));
                send(cx);
            });
            host.reply_to_test_request(&requests, "answerPermission", json!({"result":true}));
            cx.background_executor().timer(pause).await;
            cx.update(|cx| {
                assert_eq!(draft_of(cx), None);
                cx.quit();
            });
        })
        .detach();
    });
}
