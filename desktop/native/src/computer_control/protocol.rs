use serde::Serialize;
use serde_json::{Number, Value};
use std::io::{self, Write};

#[derive(Debug)]
pub(super) struct Request {
    pub(super) response_id: ResponseId,
    #[cfg(target_os = "linux")]
    pub(super) command: Result<Command, serde_json::Error>,
}

pub(super) fn read_request(line: &str) -> Option<Request> {
    let mut payload: Value = serde_json::from_str(line).ok()?;
    let Value::Number(id) = payload.get_mut("id")?.take() else {
        return None;
    };
    Some(Request {
        response_id: ResponseId(id),
        #[cfg(target_os = "linux")]
        command: serde_json::from_value(payload),
    })
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ScreenPart {
    Nothing,
    Target,
    Screen,
}

#[cfg(target_os = "linux")]
#[derive(Debug, serde::Deserialize)]
#[serde(
    tag = "command",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(super) enum Command {
    Start {
        agent: Option<String>,
        avatar_seed: Option<String>,
        #[serde(default)]
        shares_desktop: bool,
    },
    Screenshot {
        screen: usize,
    },
    Click {
        x: f64,
        y: f64,
        button: PointerButton,
        count: f64,
        #[serde(default)]
        touch: bool,
        must_stay_unchanged: ScreenPart,
    },
    Drag {
        x: f64,
        y: f64,
        to_x: f64,
        to_y: f64,
        must_stay_unchanged: ScreenPart,
    },
    Scroll {
        x: f64,
        y: f64,
        delta_x: f64,
        delta_y: f64,
        #[serde(default)]
        touch: bool,
        must_stay_unchanged: ScreenPart,
    },
    Text {
        text: String,
        x: Option<f64>,
        y: Option<f64>,
        #[serde(default)]
        touch: bool,
        must_stay_unchanged: ScreenPart,
    },
    Key {
        keys: String,
        x: Option<f64>,
        y: Option<f64>,
        #[serde(default)]
        touch: bool,
        must_stay_unchanged: ScreenPart,
    },
    Point {
        x: f64,
        y: f64,
    },
    Pause,
    WaitForGap,
    Resume {
        after_idle_ms: Option<u64>,
    },
}

#[cfg(target_os = "linux")]
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum PointerButton {
    Left,
    Right,
    Middle,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ErrorCode {
    Unavailable,
    #[cfg(target_os = "linux")]
    Takeover,
    #[cfg(target_os = "linux")]
    PersonActive,
    #[cfg(target_os = "linux")]
    ScreenChanged,
    #[cfg(target_os = "linux")]
    InvalidInput,
    #[cfg(target_os = "linux")]
    Closed,
    #[cfg(target_os = "linux")]
    Failed,
}

#[derive(Debug)]
pub(super) struct Failure {
    pub(super) code: ErrorCode,
    pub(super) detail: Option<String>,
}

impl Failure {
    #[cfg(target_os = "linux")]
    pub(super) fn with_detail(code: ErrorCode, detail: impl ToString) -> Self {
        Self {
            code,
            detail: Some(detail.to_string()),
        }
    }
}

impl From<ErrorCode> for Failure {
    fn from(code: ErrorCode) -> Self {
        Self { code, detail: None }
    }
}

#[cfg(target_os = "linux")]
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Event {
    Takeover,
    Closed,
    Returning,
    Busy,
}

#[derive(Serialize)]
#[serde(untagged)]
pub(super) enum Message {
    Success {
        id: Number,
        result: Value,
    },
    Error {
        id: Number,
        error: ErrorCode,
        #[serde(skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    #[cfg(target_os = "linux")]
    #[serde(rename_all = "camelCase")]
    Event {
        event: Event,
        #[serde(skip_serializing_if = "Option::is_none")]
        remaining_ms: Option<u64>,
    },
}

#[cfg(target_os = "linux")]
impl From<Event> for Message {
    fn from(event: Event) -> Self {
        Self::Event {
            event,
            remaining_ms: None,
        }
    }
}

#[derive(Debug)]
pub(super) struct ResponseId(Number);

impl ResponseId {
    pub(super) fn reply(self, response: Result<Value, Failure>) -> Message {
        match response {
            Ok(result) => Message::Success { id: self.0, result },
            Err(failure) => Message::Error {
                id: self.0,
                error: failure.code,
                detail: failure.detail,
            },
        }
    }
}

pub(super) fn write_message(mut writer: impl Write, message: &Message) -> io::Result<()> {
    serde_json::to_writer(&mut writer, message)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn the_pointer_accepts_a_session_avatar_and_older_start_requests() {
        let read = |line| read_request(line).unwrap().command.unwrap();
        assert!(matches!(read(r#"{"id":1,"command":"start","agent":"Ana","avatarSeed":"sample"}"#),
            Command::Start { avatar_seed: Some(seed), .. } if seed == "sample"));
        assert!(matches!(read(r#"{"id":2,"command":"start","agent":"Ana"}"#),
            Command::Start { avatar_seed: None, agent: Some(name), .. } if name == "Ana"));
    }

    #[test]
    fn reads_camel_case_requests_and_preserves_ids() {
        let request = read_request(
            r#"{"id":17,"command":"drag","x":1,"y":2,"toX":3,"toY":4,"mustStayUnchanged":"target"}"#,
        ).unwrap();
        assert!(matches!(
            request.command.unwrap(),
            Command::Drag {
                to_x: 3.0,
                to_y: 4.0,
                must_stay_unchanged: ScreenPart::Target,
                ..
            }
        ));
        let mut output = Vec::new();
        write_message(&mut output, &request.response_id.reply(Ok(Value::Null))).unwrap();
        assert_eq!(output, b"{\"id\":17,\"result\":null}\n");
    }

    #[test]
    fn a_return_carries_its_idle_time_and_its_countdown() {
        let read = |line| read_request(line).unwrap().command.unwrap();
        assert!(matches!(
            read(r#"{"id":1,"command":"resume"}"#),
            Command::Resume { after_idle_ms: None }
        ));
        assert!(matches!(
            read(r#"{"id":2,"command":"resume","afterIdleMs":5000}"#),
            Command::Resume { after_idle_ms: Some(5000) }
        ));
        let mut output = Vec::new();
        let countdown = Message::Event {
            event: Event::Returning,
            remaining_ms: Some(4600),
        };
        write_message(&mut output, &countdown).unwrap();
        write_message(&mut output, &Event::Busy.into()).unwrap();
        assert_eq!(
            output,
            b"{\"event\":\"returning\",\"remainingMs\":4600}\n{\"event\":\"busy\"}\n"
        );
    }

    #[test]
    fn rejects_malformed_and_incomplete_requests() {
        assert!(read_request("broken json").is_none());
        assert!(read_request(r#"{"command":"pause","id":"17"}"#).is_none());
        let request = read_request(r#"{"command":"text","id":2,"text":"Ol\u00e1"}"#).unwrap();
        assert!(request.command.is_err());
    }
}
