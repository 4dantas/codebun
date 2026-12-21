use gpui_kit::{Bounds, Keystroke, Pixels, Point, Size, point, px, size};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::conversation::chat::browser::dom_key_name;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FrameAnswer {
    pub state: String,
    pub stream_id: Option<String>,
    pub sequence: Option<u64>,
    pub jpeg: Option<String>,
    pub width: Option<f32>,
    pub height: Option<f32>,
    pub controlled: Option<bool>,
    pub remote: bool,
    pub desktop: bool,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum StreamPhase {
    Connecting,
    Waiting,
    Live,
    Closed,
}

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum ControlState {
    Watching,
    Requesting,
    Granted,
}

#[derive(Default, Debug)]
pub struct FrameOutcome {
    pub release: Option<Value>,
    pub should_clear_frame: bool,
}

pub struct Session {
    pub conversation_id: String,
    pub task_id: String,
    stream_id: Option<String>,
    sequence: Option<u64>,
    pub phase: StreamPhase,
    pub control: ControlState,
    pub control_epoch: u64,
}

impl Session {
    pub fn new(conversation_id: String, task_id: String) -> Self {
        Self {
            conversation_id,
            task_id,
            stream_id: None,
            sequence: None,
            phase: StreamPhase::Connecting,
            control: ControlState::Watching,
            control_epoch: 0,
        }
    }

    pub fn frame_request(&self) -> Value {
        let mut request = json!({ "conversationId": self.conversation_id, "taskId": self.task_id });
        if let Some(stream_id) = &self.stream_id {
            request["streamId"] = json!(stream_id);
        }
        if let Some(sequence) = self.sequence {
            request["after"] = json!(sequence);
        }
        request
    }

    fn control_request(&self, is_enabled: bool) -> Option<Value> {
        let stream_id = self.stream_id.as_ref()?;
        Some(json!({ "conversationId": self.conversation_id, "taskId": self.task_id, "streamId": stream_id, "enabled": is_enabled }))
    }

    fn set_control(&mut self, control: ControlState) {
        self.control = control;
        self.control_epoch += 1;
    }

    pub fn take_control(&mut self) -> Option<(u64, Value)> {
        if self.control != ControlState::Watching || self.phase != StreamPhase::Live {
            return None;
        }
        let request = self.control_request(true)?;
        self.set_control(ControlState::Requesting);
        Some((self.control_epoch, request))
    }

    pub fn control_answered(&mut self, epoch: u64, is_granted: bool) {
        if epoch == self.control_epoch && self.control == ControlState::Requesting {
            self.control = if is_granted { ControlState::Granted } else { ControlState::Watching };
        }
    }

    pub fn release(&mut self) -> Option<Value> {
        if self.control == ControlState::Watching {
            return None;
        }
        self.set_control(ControlState::Watching);
        self.control_request(false)
    }

    pub fn reject_input(&mut self, epoch: u64) -> Option<Value> {
        if epoch != self.control_epoch || self.control != ControlState::Granted {
            return None;
        }
        self.release()
    }

    pub fn input_request(&self, input: &PageInput) -> Option<Value> {
        if matches!(input, PageInput::Scroll { delta_x, delta_y, .. } if *delta_x == 0. && *delta_y == 0.) {
            return None;
        }
        if self.control != ControlState::Granted {
            return None;
        }
        Some(json!({ "conversationId": self.conversation_id, "taskId": self.task_id, "streamId": self.stream_id, "input": input.to_json() }))
    }

    pub fn apply(&mut self, answer: &FrameAnswer, epoch_at_request: u64) -> FrameOutcome {
        let mut applied = FrameOutcome::default();
        if answer.stream_id.is_some() && answer.stream_id != self.stream_id {
            applied = FrameOutcome { release: self.release(), should_clear_frame: true };
            self.stream_id = answer.stream_id.clone();
            self.sequence = None;
        }
        self.phase = match answer.state.as_str() {
            "live" => StreamPhase::Live,
            "closed" => StreamPhase::Closed,
            _ => StreamPhase::Waiting,
        };
        if self.phase != StreamPhase::Live {
            applied.release = applied.release.or_else(|| self.release());
            applied.should_clear_frame = true;
            self.sequence = None;
            return applied;
        }
        self.sequence = answer.sequence.or(self.sequence);
        let was_revoked = answer.controlled == Some(false) && epoch_at_request == self.control_epoch;
        if was_revoked && self.control == ControlState::Granted {
            self.set_control(ControlState::Watching);
        }
        applied
    }

    pub fn reset(&mut self) -> Option<Value> {
        let release = self.release();
        self.stream_id = None;
        self.sequence = None;
        self.phase = StreamPhase::Connecting;
        release
    }
}

#[derive(Clone, PartialEq, Debug)]
pub enum PageInput {
    Click { x: f32, y: f32 },
    Scroll { x: f32, y: f32, delta_x: f32, delta_y: f32 },
    Key(&'static str),
    Text(String),
}

impl PageInput {
    pub fn to_json(&self) -> Value {
        match self {
            Self::Click { x, y } => json!({ "type": "click", "x": x, "y": y }),
            Self::Scroll { x, y, delta_x, delta_y } => json!({ "type": "scroll", "x": x, "y": y, "deltaX": delta_x, "deltaY": delta_y }),
            Self::Key(key) => json!({ "type": "key", "key": key }),
            Self::Text(text) => json!({ "type": "text", "text": text }),
        }
    }
}

pub fn keyboard_input(keystroke: &Keystroke) -> Option<PageInput> {
    let modifiers = &keystroke.modifiers;
    if modifiers.control || modifiers.platform {
        return None;
    }
    if let Some(key) = dom_key_name(&keystroke.key) {
        return Some(PageInput::Key(key));
    }
    keystroke.key_char.clone().filter(|text| !text.is_empty()).map(PageInput::Text)
}

fn frame_bounds(panel: Bounds<Pixels>, frame: Size<f32>) -> Bounds<Pixels> {
    if frame.width < 1. || frame.height < 1. {
        return Bounds::new(panel.origin, size(px(0.), px(0.)));
    }
    let scale = (f32::from(panel.size.width) / frame.width).min(f32::from(panel.size.height) / frame.height);
    let shown = size(px(frame.width * scale), px(frame.height * scale));
    let margin = point((panel.size.width - shown.width) / 2., (panel.size.height - shown.height) / 2.);
    Bounds::new(panel.origin + margin, shown)
}

pub fn viewport_point(panel: Bounds<Pixels>, frame: Size<f32>, position: Point<Pixels>) -> Option<(f32, f32)> {
    let shown = frame_bounds(panel, frame);
    if shown.size.width <= px(0.) || !shown.contains(&position) {
        return None;
    }
    let scale = frame.width / f32::from(shown.size.width);
    let offset = position - shown.origin;
    let pixel = |distance: Pixels, limit: f32| (f32::from(distance) * scale).floor().clamp(0., limit - 1.);
    Some((pixel(offset.x, frame.width), pixel(offset.y, frame.height)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    fn answer(state: &str, stream_id: &str, controlled: bool) -> FrameAnswer {
        FrameAnswer {
            state: state.into(),
            stream_id: Some(stream_id.into()),
            sequence: Some(7),
            controlled: Some(controlled),
            ..FrameAnswer::default()
        }
    }

    fn controlling_session() -> Session {
        let mut session = Session::new("c1".into(), "t1".into());
        session.apply(&answer("live", "s1", false), 0);
        let (epoch, _) = session.take_control().unwrap();
        session.control_answered(epoch, true);
        session
    }

    #[test]
    fn pointer_positions_map_to_viewport_pixels_inside_the_scaled_frame() {
        let panel = Bounds::new(point(px(10.), px(20.)), size(px(400.), px(400.)));
        let frame = size(800., 400.);
        assert_eq!(frame_bounds(panel, frame), Bounds::new(point(px(10.), px(120.)), size(px(400.), px(200.))));
        assert_eq!(viewport_point(panel, frame, point(px(110.), px(170.))), Some((200., 100.)));
        assert_eq!(viewport_point(panel, frame, point(px(409.99), px(319.99))), Some((799., 399.)));
        assert_eq!(viewport_point(panel, frame, point(px(110.), px(50.))), None);
        assert_eq!(viewport_point(panel, size(0., 0.), point(px(10.), px(20.))), None);
    }

    #[test]
    fn keystrokes_become_dom_keys_or_text() {
        let typed = |key: &str, key_char: Option<&str>, control: bool| {
            let mut keystroke = Keystroke::default();
            keystroke.key = key.into();
            keystroke.key_char = key_char.map(Into::into);
            keystroke.modifiers.control = control;
            keyboard_input(&keystroke)
        };
        assert_eq!(typed("enter", Some("\n"), false), Some(PageInput::Key("Enter")));
        assert_eq!(typed("backspace", None, false), Some(PageInput::Key("Backspace")));
        assert_eq!(typed("left", None, false), Some(PageInput::Key("ArrowLeft")));
        assert_eq!(typed("a", Some("A"), false), Some(PageInput::Text("A".into())));
        assert_eq!(typed("space", Some(" "), false), Some(PageInput::Text(" ".into())));
        assert_eq!(typed("v", None, true), None);
        assert_eq!(typed("k", None, true), None);
    }

    #[test]
    fn input_is_sent_only_after_the_host_grants_control() {
        let mut session = Session::new("c1".into(), "t1".into());
        let click = PageInput::Click { x: 1., y: 2. };
        assert!(session.take_control().is_none());
        session.apply(&answer("live", "s1", false), 0);
        assert_eq!(session.frame_request(), json!({ "conversationId": "c1", "taskId": "t1", "streamId": "s1", "after": 7 }));
        let (epoch, request) = session.take_control().unwrap();
        assert_eq!((request["enabled"].as_bool(), session.input_request(&click)), (Some(true), None));
        session.control_answered(epoch, true);
        assert_eq!(session.input_request(&click).unwrap()["input"], json!({ "type": "click", "x": 1.0, "y": 2.0 }));
        assert_eq!(session.release().unwrap()["enabled"], false);
        assert!(session.release().is_none() && session.input_request(&click).is_none());
    }

    #[test]
    fn a_late_grant_after_leaving_does_not_restore_control() {
        let mut session = Session::new("c1".into(), "t1".into());
        session.apply(&answer("live", "s1", false), 0);
        let (epoch, _) = session.take_control().unwrap();
        assert_eq!(session.reset().unwrap()["enabled"], false);
        session.control_answered(epoch, true);
        assert_eq!((session.control, session.phase), (ControlState::Watching, StreamPhase::Connecting));
        assert!(session.frame_request().get("streamId").is_none());
    }

    #[test]
    fn closing_or_replacing_the_stream_returns_control_and_drops_the_frame() {
        for (state, stream_id) in [("closed", "s1"), ("live", "s2"), ("waiting", "s1")] {
            let mut session = controlling_session();
            let applied = session.apply(&answer(state, stream_id, true), session.control_epoch);
            let release = applied.release.unwrap();
            assert_eq!((release["streamId"].as_str(), release["enabled"].as_bool()), (Some("s1"), Some(false)));
            assert!(applied.should_clear_frame && session.control == ControlState::Watching);
        }
    }

    #[test]
    fn an_empty_scroll_or_late_input_error_does_not_revoke_control() {
        let mut session = controlling_session();
        let gesture_end = PageInput::Scroll { x: 2., y: 4., delta_x: 0., delta_y: -0. };
        assert!(session.input_request(&gesture_end).is_none());
        let first_epoch = session.control_epoch;
        session.release();
        let (next_epoch, _) = session.take_control().unwrap();
        session.control_answered(next_epoch, true);
        assert!(session.reject_input(first_epoch).is_none());
        assert_eq!(session.control, ControlState::Granted);
        assert_eq!(session.reject_input(next_epoch).unwrap()["enabled"], false);
        assert_eq!(session.control, ControlState::Watching);
    }

    #[test]
    fn a_waiting_frame_clears_the_frame_sequence_and_control() {
        let mut session = controlling_session();
        let applied = session.apply(&answer("waiting", "s1", true), session.control_epoch);
        assert_eq!(session.phase, StreamPhase::Waiting);
        assert!(applied.should_clear_frame);
        assert_eq!(session.control, ControlState::Watching);
        assert_eq!(session.frame_request()["streamId"], "s1");
        assert!(session.frame_request().get("after").is_none());
    }

    #[test]
    fn only_a_frame_read_after_the_grant_can_revoke_control() {
        let mut session = controlling_session();
        session.apply(&answer("live", "s1", false), session.control_epoch - 1);
        assert_eq!(session.control, ControlState::Granted);
        session.apply(&answer("live", "s1", false), session.control_epoch);
        assert_eq!(session.control, ControlState::Watching);
    }
}
