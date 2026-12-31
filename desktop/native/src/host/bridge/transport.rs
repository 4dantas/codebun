use super::*;

pub(super) fn spawn_host_writer(
    request_lines: std::sync::mpsc::Receiver<String>,
    pending_replies: Arc<PendingReplies>,
    events: mpsc::UnboundedSender<Inbound>,
) {
    std::thread::Builder::new()
        .name("host-writer".into())
        .spawn(move || {
            let mut stdout = std::io::stdout().lock();
            for request in request_lines {
                let written =
                    stdout.write_all(request.as_bytes()).and_then(|_| stdout.write_all(b"\n")).and_then(|_| stdout.flush());
                if written.is_err() {
                    break;
                }
            }
            close_connection(&pending_replies, &events);
        })
        .expect("writer thread");
}

pub(super) fn spawn_host_reader(pending_replies: Arc<PendingReplies>, events: mpsc::UnboundedSender<Inbound>) {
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

pub(super) fn close_connection(pending_replies: &PendingReplies, events: &mpsc::UnboundedSender<Inbound>) {
    if pending_replies.lock().unwrap().take().is_some() {
        let _ = events.unbounded_send(Inbound::Closed);
    }
}

pub(super) fn receive_host_message(pending_replies: &PendingReplies, line: &str) -> Option<Inbound> {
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
            if let Some(answer) =
                pending_replies.lock().unwrap().as_mut().and_then(|pending_replies| pending_replies.remove(&READY_CALL_ID))
            {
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
