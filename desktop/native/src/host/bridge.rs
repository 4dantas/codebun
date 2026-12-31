mod transport;
use transport::{spawn_host_writer, spawn_host_reader};
#[cfg(test)]
use transport::{close_connection, receive_host_message};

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
mod tests;
