use futures::channel::{mpsc, oneshot};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::future::Future;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[derive(Debug, PartialEq)]
pub enum Inbound {
    Ready(Result<Value, String>),
    Event(String, Value),
    Closed,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RequestError {
    pub message: String,
    pub code: Option<String>,
}

impl RequestError {
    pub fn has_code(&self, code: &str) -> bool {
        self.code.as_deref() == Some(code)
    }
}

type PendingReplies = Mutex<Option<HashMap<u64, oneshot::Sender<Result<Value, RequestError>>>>>;

const READY_CALL_ID: u64 = 0;

#[derive(Clone)]
pub struct Bridge {
    next_request_id: Arc<AtomicU64>,
    pending_replies: Arc<PendingReplies>,
    requests: Option<std::sync::mpsc::Sender<String>>,
    recorded_replies: Arc<Value>,
}

pub struct ReplayEvent {
    pub(crate) offset_ms: u64,
    pub(crate) event: String,
    pub(crate) payload: Value,
}

impl Bridge {
    #[cfg(test)]
    pub(crate) fn record_requests() -> (Self, std::sync::mpsc::Receiver<String>) {
        let (requests, lines) = std::sync::mpsc::channel();
        let bridge = Self {
            next_request_id: Arc::new(AtomicU64::new(READY_CALL_ID + 1)),
            pending_replies: Arc::new(Mutex::new(Some(HashMap::new()))),
            requests: Some(requests),
            recorded_replies: Arc::default(),
        };
        (bridge, lines)
    }

    #[cfg(test)]
    pub(crate) fn reply_to_test_request(&self, requests: &std::sync::mpsc::Receiver<String>, command: &str, mut response: Value) -> Value {
        loop {
            let line = requests.recv_timeout(Duration::from_secs(1)).unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            if request["command"] == command {
                response["id"] = request["id"].clone();
                receive_host_message(&self.pending_replies, &response.to_string());
                return request["input"].clone();
            }
        }
    }

    pub fn stdio() -> (Self, mpsc::UnboundedReceiver<Inbound>) {
        let (events, inbound) = mpsc::unbounded();
        let (requests, lines) = std::sync::mpsc::channel::<String>();
        let pending_replies: Arc<PendingReplies> = Arc::new(Mutex::new(Some(HashMap::new())));
        let (writer_pending_replies, writer_events) = (pending_replies.clone(), events.clone());
        spawn_host_writer(lines, writer_pending_replies, writer_events);
        let _ = requests.send(json!({ "id": READY_CALL_ID, "command": "ready", "input": null }).to_string());
        let bridge = Self {
            next_request_id: Arc::new(AtomicU64::new(READY_CALL_ID + 1)),
            pending_replies: pending_replies.clone(),
            requests: Some(requests),
            recorded_replies: Arc::default(),
        };
        spawn_host_reader(pending_replies, events);
        (bridge, inbound)
    }

    pub fn replay(mut recorded_state: Value, scenario: Vec<ReplayEvent>, initial_delay: Duration) -> (Self, mpsc::UnboundedReceiver<Inbound>) {
        normalize_recorded_state(&mut recorded_state);
        let (events, inbound) = mpsc::unbounded();
        let recorded_replies = Arc::new(recorded_state.get("answers").cloned().unwrap_or_default());
        let recorded_slash_commands = recorded_state.get_mut("slashCommands").map(Value::take);
        std::thread::Builder::new()
            .name("replay".into())
            .spawn(move || {
                if let Some(catalog) = recorded_slash_commands {
                    let _ = events.unbounded_send(Inbound::Event("slashCommands".into(), catalog));
                }
                if events.unbounded_send(Inbound::Ready(Ok(recorded_state))).is_err() {
                    return;
                }
                let start_time = Instant::now() + initial_delay;
                for scheduled_event in scenario {
                    let scheduled_time = start_time + Duration::from_millis(scheduled_event.offset_ms);
                    if let Some(remaining_delay) = scheduled_time.checked_duration_since(Instant::now()) {
                        std::thread::sleep(remaining_delay);
                    }
                    if events.unbounded_send(Inbound::Event(scheduled_event.event, scheduled_event.payload)).is_err() {
                        return;
                    }
                }
                let _ = events.unbounded_send(Inbound::Event("$replayDone".into(), Value::Null));
            })
            .expect("replay thread");
        let bridge = Self { next_request_id: Arc::default(), pending_replies: Arc::default(), requests: None, recorded_replies };
        (bridge, inbound)
    }

    pub fn call(&self, command: &str, input: Value) -> impl Future<Output = Result<Value, String>> + use<> {
        let reply = self.call_with_error_code(command, input);
        async move { reply.await.map_err(|error| error.message) }
    }

    pub fn call_with_error_code(&self, command: &str, input: Value) -> impl Future<Output = Result<Value, RequestError>> + use<> {
        let (reply_sender, reply_receiver) = oneshot::channel();
        match &self.requests {
            None => {
                let reply_key = match (command, input["id"].as_str(), input["name"].as_str()) {
                    ("plugin", Some(id), Some(method_name)) => format!("plugin:{id}.{method_name}"),
                    _ => command.to_owned(),
                };
                let _ = reply_sender.send(Ok(self.recorded_replies[&reply_key].clone()));
            }
            Some(requests) => {
                let request_id = if command == "ready" { READY_CALL_ID } else { self.next_request_id.fetch_add(1, Ordering::Relaxed) };
                if let Some(pending_replies) = self.pending_replies.lock().unwrap().as_mut() {
                    pending_replies.insert(request_id, reply_sender);
                    let request_line = json!({ "id": request_id, "command": command, "input": input }).to_string();
                    if requests.send(request_line).is_err() {
                        pending_replies.remove(&request_id);
                    }
                }
            }
        }
        async move { reply_receiver.await.unwrap_or_else(|_| Err(RequestError { message: "CodeBun host closed".into(), code: None })) }
    }
}

fn spawn_host_writer(
    request_lines: std::sync::mpsc::Receiver<String>,
    pending_replies: Arc<PendingReplies>,
    events: mpsc::UnboundedSender<Inbound>,
) {
    std::thread::Builder::new()
        .name("host-writer".into())
        .spawn(move || {
            let mut stdout = std::io::stdout().lock();
            for request in request_lines {
                let written = stdout.write_all(request.as_bytes())
                    .and_then(|_| stdout.write_all(b"\n"))
                    .and_then(|_| stdout.flush());
                if written.is_err() {
                    break;
                }
            }
            close_connection(&pending_replies, &events);
        })
        .expect("writer thread");
}

fn spawn_host_reader(pending_replies: Arc<PendingReplies>, events: mpsc::UnboundedSender<Inbound>) {
    std::thread::Builder::new()
        .name("host-reader".into())
        .spawn(move || {
            for line in std::io::stdin().lock().lines() {
                let Ok(line) = line else { break };
                if let Some(event) = receive_host_message(&pending_replies, &line) {
                    if events.unbounded_send(event).is_err() {
                        return;
                    }
                }
            }
            close_connection(&pending_replies, &events);
        })
        .expect("reader thread");
}

fn close_connection(pending_replies: &PendingReplies, events: &mpsc::UnboundedSender<Inbound>) {
    if pending_replies.lock().unwrap().take().is_some() {
        let _ = events.unbounded_send(Inbound::Closed);
    }
}

fn receive_host_message(pending_replies: &PendingReplies, line: &str) -> Option<Inbound> {
    let message: Value = match serde_json::from_str(line) {
        Ok(message) => message,
        Err(error) => {
            eprintln!("[bridge] unreadable line from host: {error}");
            return None;
        }
    };
    if let Some(id) = message.get("id").and_then(Value::as_u64) {
        let result = match message.get("error").and_then(Value::as_str) {
            Some(error) => Err(RequestError { message: error.to_owned(), code: message["errorCode"].as_str().map(str::to_owned) }),
            None => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        if id == READY_CALL_ID {
            if let Some(answer) = pending_replies.lock().unwrap().as_mut().and_then(|pending_replies| pending_replies.remove(&READY_CALL_ID)) {
                let _ = answer.send(result.clone());
            }
            return Some(Inbound::Ready(result.map_err(|error| error.message)));
        }
        if let Some(answer) = pending_replies.lock().unwrap().as_mut().and_then(|pending_replies| pending_replies.remove(&id)) {
            let _ = answer.send(result);
        }
        return None;
    }
    let mut message = message;
    let name = message.get("event")?.as_str()?.to_owned();
    let payload = message.get_mut("payload").map(Value::take).unwrap_or(Value::Null);
    Some(Inbound::Event(name, payload))
}

pub fn read_scenario(text: &str) -> Result<Vec<ReplayEvent>, serde_json::Error> {
    text.lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let mut recorded_event: Value = serde_json::from_str(line)?;
            let event = recorded_event.get("event").and_then(Value::as_str).unwrap_or_default().to_owned();
            let mut payload = recorded_event.get_mut("payload").map(Value::take).unwrap_or(Value::Null);
            normalize_recorded_payload(&event, &mut payload);
            Ok(ReplayEvent {
                offset_ms: recorded_event.get("offsetMs").or_else(|| recorded_event.get("t")).and_then(Value::as_f64).unwrap_or(0.0).max(0.0) as u64,
                event,
                payload,
            })
        })
        .collect()
}

pub(crate) fn normalize_recorded_state(state: &mut Value) {
    for event in ["snapshot", "transcript", "sessions"] {
        if let Some(payload) = state.get_mut(event) {
            normalize_recorded_payload(event, payload);
        }
    }
}

pub(crate) fn normalize_recorded_payload(event: &str, payload: &mut Value) {
    match event {
        "snapshot" => {
            rename_recorded_field(payload, "main", "principal");
            rename_recorded_field(payload, "btw", "sideConversation");
        }
        "transcript" => rename_recorded_field(payload, "firstId", "firstVisibleMessageId"),
        "sessions" => {
            if let Some(rows) = payload.get_mut("rows").and_then(Value::as_array_mut) {
                for row in rows {
                    rename_recorded_field(row, "held", "heldElsewhere");
                }
            }
        }
        _ => {}
    }
}

fn rename_recorded_field(payload: &mut Value, previous_name: &str, current_name: &str) {
    if let Some(fields) = payload.as_object_mut()
        && let Some(previous_value) = fields.remove(previous_name)
    {
        fields.entry(current_name).or_insert(previous_value);
    }
}

#[cfg(test)]
mod tests {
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
        assert_eq!(futures::executor::block_on(failure_reply).unwrap(), Err(RequestError { message: "Arquivo indisponível".into(), code: Some("ENOENT".into()) }));
        assert_eq!(
            receive_host_message(&pending_replies, r#"{"event":"snapshot","payload":{"revision":2}}"#),
            Some(Inbound::Event("snapshot".into(), json!({"revision": 2})))
        );
        assert_eq!(receive_host_message(&pending_replies, "not json"), None);
        assert_eq!(receive_host_message(&pending_replies, r#"{"id":0,"result":{"snapshot":{}}}"#), Some(Inbound::Ready(Ok(json!({"snapshot": {}})))));
    }

    #[test]
    fn a_second_ready_keeps_its_place_among_the_events() {
        let (requests, lines) = std::sync::mpsc::channel();
        let bridge = Bridge { next_request_id: Arc::new(AtomicU64::new(1)), pending_replies: Arc::new(Mutex::new(Some(HashMap::new()))), requests: Some(requests), recorded_replies: Arc::default() };
        let answer = bridge.call("ready", Value::Null);
        let sent: Value = serde_json::from_str(&lines.try_recv().unwrap()).unwrap();
        assert_eq!(sent, json!({"id": READY_CALL_ID, "command": "ready", "input": null}));
        assert_eq!(receive_host_message(&bridge.pending_replies, r#"{"id":0,"result":{"snapshot":{}}}"#), Some(Inbound::Ready(Ok(json!({"snapshot": {}})))));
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
        let bridge = Bridge { next_request_id: Arc::new(AtomicU64::new(1)), pending_replies: Arc::new(Mutex::new(Some(HashMap::new()))), requests: Some(requests), recorded_replies: Arc::default() };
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
        let scenario = read_scenario(r#"{"t":8,"event":"transcript","payload":{"firstId":3}}
{"offsetMs":10,"event":"snapshot","payload":{"main":{},"btw":{"id":"side"}}}"#).unwrap();
        assert_eq!(scenario[0].offset_ms, 8);
        let state = json!({
            "snapshot": {"main": {"busy": false}, "principal": {"busy": true}},
            "sessions": {"rows": [{"held": false}]},
        });
        let (bridge, inbound) = Bridge::replay(state, scenario, Duration::ZERO);
        drop(bridge);
        let events: Vec<Inbound> = futures::executor::block_on_stream(inbound).collect();
        assert_eq!(events[..3], [
            Inbound::Ready(Ok(json!({"snapshot": {"principal": {"busy": true}}, "sessions": {"rows": [{"heldElsewhere": false}]}}))),
            Inbound::Event("transcript".into(), json!({"firstVisibleMessageId": 3})),
            Inbound::Event("snapshot".into(), json!({"principal": {}, "sideConversation": {"id": "side"}})),
        ]);
    }
}
