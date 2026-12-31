use super::*;

#[test]
fn answers_resolve_calls_and_events_pass_through() {
    let pending_replies: PendingReplies = Mutex::new(Some(HashMap::new()));
    let (success_sender, success_reply) = oneshot::channel();
    let (failure_sender, failure_reply) = oneshot::channel();
    pending_replies.lock().unwrap().as_mut().unwrap().insert(1, success_sender);
    pending_replies.lock().unwrap().as_mut().unwrap().insert(2, failure_sender);
    assert_eq!(receive_host_message(&pending_replies, r#"{"id":1,"result":{"a":1}}"#), None);
    assert_eq!(receive_host_message(&pending_replies, r#"{"id":2,"error":"Arquivo indisponível","errorCode":"ENOENT"}"#), None);
    assert_eq!(futures::executor::block_on(success_reply).unwrap(), Ok(json!({"a": 1})));
    assert_eq!(
        futures::executor::block_on(failure_reply).unwrap(),
        Err(RequestError { message: "Arquivo indisponível".into(), code: Some("ENOENT".into()) })
    );
    assert_eq!(
        receive_host_message(&pending_replies, r#"{"event":"snapshot","payload":{"revision":2}}"#),
        Some(Inbound::Event("snapshot".into(), json!({"revision": 2})))
    );
    assert_eq!(receive_host_message(&pending_replies, "not json"), None);
    assert_eq!(
        receive_host_message(&pending_replies, r#"{"id":0,"result":{"snapshot":{}}}"#),
        Some(Inbound::Ready(Ok(json!({"snapshot": {}}))))
    );
}

#[test]
fn a_second_ready_keeps_its_place_among_the_events() {
    let (requests, lines) = std::sync::mpsc::channel();
    let bridge = Bridge {
        next_request_id: Arc::new(AtomicU64::new(1)),
        pending_replies: Arc::new(Mutex::new(Some(HashMap::new()))),
        requests: Some(requests),
        recorded_replies: Arc::default(),
    };
    let answer = bridge.call("ready", Value::Null);
    let sent: Value = serde_json::from_str(&lines.try_recv().unwrap()).unwrap();
    assert_eq!(sent, json!({"id": READY_CALL_ID, "command": "ready", "input": null}));
    assert_eq!(
        receive_host_message(&bridge.pending_replies, r#"{"id":0,"result":{"snapshot":{}}}"#),
        Some(Inbound::Ready(Ok(json!({"snapshot": {}}))))
    );
    assert_eq!(futures::executor::block_on(answer), Ok(json!({"snapshot": {}})));
}

#[test]
fn closing_from_either_side_fails_calls_and_tells_once() {
    let (events, mut inbound) = mpsc::unbounded();
    let pending_replies: PendingReplies = Mutex::new(Some(HashMap::new()));
    let (waiting, answer) = oneshot::channel();
    pending_replies.lock().unwrap().as_mut().unwrap().insert(1, waiting);
    close_connection(&pending_replies, &events);
    close_connection(&pending_replies, &events);
    assert!(futures::executor::block_on(answer).is_err(), "a waiting call was left pending");
    assert_eq!(inbound.try_recv().ok(), Some(Inbound::Closed));
    assert!(inbound.try_recv().is_err(), "Closed was sent twice");
}

#[test]
fn calls_fail_once_the_host_closed() {
    let (requests, _lines) = std::sync::mpsc::channel();
    let bridge = Bridge {
        next_request_id: Arc::new(AtomicU64::new(1)),
        pending_replies: Arc::new(Mutex::new(Some(HashMap::new()))),
        requests: Some(requests),
        recorded_replies: Arc::default(),
    };
    let before = bridge.call("submit", Value::Null);
    bridge.pending_replies.lock().unwrap().take();
    let after = bridge.call("submit", Value::Null);
    assert_eq!(futures::executor::block_on(before), Err("CodeBun host closed".into()));
    assert_eq!(futures::executor::block_on(after), Err("CodeBun host closed".into()));
}

#[test]
fn replay_answers_calls_with_what_the_state_recorded() {
    let state = json!({"answers": {"agentResources": {"skills": [1]}, "plugin:hello.count": 0}});
    let (bridge, _inbound) = Bridge::replay(state, Vec::new(), Duration::ZERO);
    let ask = |name, input| futures::executor::block_on(bridge.call(name, input));
    assert_eq!(ask("agentResources", json!({"engine": "claude"})), Ok(json!({"skills": [1]})));
    assert_eq!(ask("plugin", json!({"id": "hello", "name": "count"})), Ok(json!(0)));
    assert_eq!(ask("plugin", json!({"id": "git", "name": "branch"})), Ok(Value::Null));
}

#[test]
fn replay_answers_ready_and_pushes_in_order() {
    let scenario = read_scenario("{\"offsetMs\":0,\"event\":\"snapshot\",\"payload\":{\"revision\":2}}\n\n{\"offsetMs\":5,\"event\":\"transcript\",\"payload\":1}\n").unwrap();
    let (bridge, inbound) = Bridge::replay(json!({"snapshot": {"version": "x"}}), scenario, Duration::ZERO);
    assert_eq!(futures::executor::block_on(bridge.call("submit", json!({"text": "oi"}))), Ok(Value::Null));
    let events: Vec<Inbound> = futures::executor::block_on_stream(inbound).collect();
    assert_eq!(
        events,
        vec![
            Inbound::Ready(Ok(json!({"snapshot": {"version": "x"}}))),
            Inbound::Event("snapshot".into(), json!({"revision": 2})),
            Inbound::Event("transcript".into(), json!(1)),
            Inbound::Event("$replayDone".into(), Value::Null),
        ]
    );
}

#[test]
fn replay_normalizes_snapshots_and_deltas_from_existing_recordings() {
    let scenario = read_scenario(
        r#"{"t":8,"event":"transcript","payload":{"firstId":3}}
{"offsetMs":10,"event":"snapshot","payload":{"main":{},"btw":{"id":"side"}}}"#,
    )
    .unwrap();
    assert_eq!(scenario[0].offset_ms, 8);
    let state = json!({
        "snapshot": {"main": {"busy": false}, "principal": {"busy": true}},
        "sessions": {"rows": [{"held": false}]},
    });
    let (bridge, inbound) = Bridge::replay(state, scenario, Duration::ZERO);
    drop(bridge);
    let events: Vec<Inbound> = futures::executor::block_on_stream(inbound).collect();
    assert_eq!(
        events[..3],
        [
            Inbound::Ready(Ok(
                json!({"snapshot": {"principal": {"busy": true}}, "sessions": {"rows": [{"heldElsewhere": false}]}})
            )),
            Inbound::Event("transcript".into(), json!({"firstVisibleMessageId": 3})),
            Inbound::Event("snapshot".into(), json!({"principal": {}, "sideConversation": {"id": "side"}})),
        ]
    );
}
