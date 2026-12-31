use base64::Engine as _;
use serde_json::Value;

#[derive(Debug, PartialEq)]
pub(super) enum FrameUpdate {
    New { jpeg: Vec<u8>, width: f32, height: f32 },
    Unchanged,
    Unavailable,
}

#[derive(Default)]
pub(super) struct FrameCycle {
    last_sequence: Option<u64>,
    is_requesting: bool,
}

impl FrameCycle {
    pub(super) fn begin_request(&mut self, is_visible: bool) -> Option<Option<u64>> {
        if !is_visible || self.is_requesting {
            return None;
        }
        self.is_requesting = true;
        Some(self.last_sequence)
    }

    pub(super) fn receive(&mut self, answer: &Value) -> FrameUpdate {
        self.is_requesting = false;
        if answer["state"] != "live" {
            return FrameUpdate::Unavailable;
        }
        let decoded = answer["jpeg"].as_str().and_then(|jpeg| base64::engine::general_purpose::STANDARD.decode(jpeg).ok());
        let (Some(jpeg), Some(sequence)) = (decoded, answer["sequence"].as_u64()) else { return FrameUpdate::Unchanged };
        self.last_sequence = Some(sequence);
        let dimension = |key: &str| answer[key].as_f64().map(|length| length as f32).filter(|length| *length > 0.);
        FrameUpdate::New {
            jpeg,
            width: dimension("width").unwrap_or(super::input::SCREEN_WIDTH),
            height: dimension("height").unwrap_or(super::input::SCREEN_HEIGHT),
        }
    }

    pub(super) fn abandon_request(&mut self) {
        self.is_requesting = false;
    }

    pub(super) fn forget_frames(&mut self) {
        *self = Self::default();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn asks_one_frame_at_a_time_and_only_while_visible() {
        let mut cycle = FrameCycle::default();
        assert_eq!(cycle.begin_request(false), None);
        assert_eq!(cycle.begin_request(true), Some(None));
        assert_eq!(cycle.begin_request(true), None);
        let answer = json!({"state": "live", "sequence": 4, "width": 1280, "height": 800, "jpeg": "aGk="});
        assert_eq!(cycle.receive(&answer), FrameUpdate::New { jpeg: b"hi".to_vec(), width: 1280., height: 800. });
        assert_eq!(cycle.begin_request(true), Some(Some(4)));
        assert_eq!(cycle.receive(&json!({"state": "live", "sequence": 4, "width": 1280, "height": 800})), FrameUpdate::Unchanged);
        assert_eq!(cycle.begin_request(true), Some(Some(4)));
        assert_eq!(cycle.receive(&json!({"state": "waiting"})), FrameUpdate::Unavailable);
    }

    #[test]
    fn a_dropped_request_can_be_replaced_and_a_new_screen_starts_from_nothing() {
        let mut cycle = FrameCycle::default();
        cycle.begin_request(true);
        cycle.abandon_request();
        assert_eq!(cycle.begin_request(true), Some(None));
        cycle.receive(&json!({"state": "live", "sequence": 2, "jpeg": "aGk="}));
        cycle.forget_frames();
        assert_eq!(cycle.begin_request(true), Some(None));
    }
}
