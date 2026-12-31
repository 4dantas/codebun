use std::collections::VecDeque;

use gpui_kit::{Bounds, Keystroke, MouseButton, Pixels, Point, Size, px, size};
use serde_json::{Value, json};

pub(super) const SCREEN_WIDTH: f32 = 1280.;
pub(super) const SCREEN_HEIGHT: f32 = 800.;
const DRAG_THRESHOLD: f32 = 4.;
const MAX_SCROLL_PER_INPUT: f32 = 5000.;
const MAX_TYPED_LENGTH: usize = 1000;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct ScreenPoint {
    pub x: f32,
    pub y: f32,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct ScreenMapping {
    pub bounds: Bounds<Pixels>,
    pub screen: Size<f32>,
}

impl ScreenMapping {
    pub(super) fn to_screen(self, position: Point<Pixels>) -> Option<ScreenPoint> {
        let (width, height) = (f32::from(self.bounds.size.width), f32::from(self.bounds.size.height));
        if width <= 0. || height <= 0. {
            return None;
        }
        let offset = position - self.bounds.origin;
        let along = |distance: Pixels, length: f32, pixels: f32| (f32::from(distance) / length * pixels).floor().clamp(0., pixels - 1.);
        Some(ScreenPoint { x: along(offset.x, width, self.screen.width), y: along(offset.y, height, self.screen.height) })
    }
}

pub(super) fn fit_screen(available: Size<Pixels>, screen: Size<f32>) -> Size<Pixels> {
    let ratio = screen.width / screen.height;
    let width = f32::from(available.width).max(0.);
    let height = f32::from(available.height).max(0.);
    let width = width.min(height * ratio).floor();
    size(px(width), px((width / ratio).floor()))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) struct PointerPress {
    pub position: Point<Pixels>,
    pub button: MouseButton,
}

fn button_name(button: MouseButton) -> Option<&'static str> {
    match button {
        MouseButton::Left => Some("left"),
        MouseButton::Right => Some("right"),
        MouseButton::Middle => Some("middle"),
        _ => None,
    }
}

pub(super) fn release_input(press: PointerPress, released_at: Point<Pixels>, mapping: ScreenMapping) -> Option<Value> {
    let button = button_name(press.button)?;
    let from = mapping.to_screen(press.position)?;
    let moved = released_at - press.position;
    let has_dragged = f32::from(moved.x).hypot(f32::from(moved.y)) > DRAG_THRESHOLD;
    if has_dragged && press.button == MouseButton::Left {
        let to = mapping.to_screen(released_at)?;
        return Some(json!({"type": "drag", "x": from.x, "y": from.y, "toX": to.x, "toY": to.y}));
    }
    Some(json!({"type": "click", "x": from.x, "y": from.y, "button": button, "count": 1}))
}

pub(super) fn scroll_input(position: Point<Pixels>, delta: Point<Pixels>, mapping: ScreenMapping) -> Option<Value> {
    let at = mapping.to_screen(position)?;
    let (horizontal, vertical) = (-f32::from(delta.x), -f32::from(delta.y));
    if horizontal == 0. && vertical == 0. {
        return None;
    }
    Some(json!({"type": "scroll", "x": at.x, "y": at.y, "deltaX": horizontal, "deltaY": vertical}))
}

fn chord_key_name(key: &str) -> Option<String> {
    let named = match key {
        "enter" | "escape" | "tab" | "space" | "backspace" | "delete" | "up" | "down" | "left" | "right" | "home" | "end" | "pageup" | "pagedown" => true,
        _ => key.strip_prefix('f').is_some_and(|number| number.parse::<u8>().is_ok_and(|number| (1..=12).contains(&number))),
    };
    let single_character = key.chars().count() == 1 && key != "+";
    (named || single_character).then(|| key.to_owned())
}

#[derive(Debug, PartialEq)]
pub(super) enum KeyAction {
    Send(Value),
    Paste,
}

pub(super) fn key_action(keystroke: &Keystroke) -> Option<KeyAction> {
    let modifiers = keystroke.modifiers;
    let key = keystroke.key.as_str();
    let is_command = modifiers.control || modifiers.alt || modifiers.platform;
    if modifiers.control && !modifiers.alt && !modifiers.platform && key == "v" {
        return Some(KeyAction::Paste);
    }
    if !is_command
        && let Some(text) = keystroke.key_char.as_deref().filter(|text| !text.is_empty() && !text.chars().any(char::is_control))
    {
        return Some(KeyAction::Send(json!({"type": "text", "text": text})));
    }
    let name = chord_key_name(key)?;
    let chord = [(modifiers.control, "ctrl"), (modifiers.alt, "alt"), (modifiers.shift, "shift"), (modifiers.platform, "super")]
        .into_iter()
        .filter_map(|(is_held, modifier)| is_held.then_some(modifier))
        .chain([name.as_str()])
        .collect::<Vec<_>>()
        .join("+");
    Some(KeyAction::Send(json!({"type": "key", "keys": chord})))
}

pub(super) fn is_leave_screen_key(keystroke: &Keystroke) -> bool {
    keystroke.modifiers.control && keystroke.modifiers.number_of_modifiers() == 1 && keystroke.key == "escape"
}

pub(super) fn text_inputs(text: &str) -> Vec<Value> {
    let characters: Vec<char> = text.chars().collect();
    characters.chunks(MAX_TYPED_LENGTH).map(|chunk| json!({"type": "text", "text": chunk.iter().collect::<String>()})).collect()
}

#[derive(Default)]
pub(super) struct InputQueue {
    pending: VecDeque<Value>,
    is_sending: bool,
}

fn merged(previous: &Value, next: &Value) -> Option<Value> {
    if previous["type"] != next["type"] {
        return None;
    }
    let mut combined = previous.clone();
    match next["type"].as_str()? {
        "scroll" => {
            for axis in ["deltaX", "deltaY"] {
                let total = previous[axis].as_f64()? + next[axis].as_f64()?;
                combined[axis] = total.clamp(f64::from(-MAX_SCROLL_PER_INPUT), f64::from(MAX_SCROLL_PER_INPUT)).into();
            }
        }
        "text" => {
            let text = format!("{}{}", previous["text"].as_str()?, next["text"].as_str()?);
            if text.chars().count() > MAX_TYPED_LENGTH {
                return None;
            }
            combined["text"] = text.into();
        }
        _ => return None,
    }
    Some(combined)
}

impl InputQueue {
    pub(super) fn push(&mut self, input: Value) {
        if let Some(last) = self.pending.back_mut()
            && let Some(combined) = merged(last, &input)
        {
            *last = combined;
            return;
        }
        self.pending.push_back(input);
    }

    pub(super) fn take_next(&mut self) -> Option<Value> {
        if self.is_sending {
            return None;
        }
        let next = self.pending.pop_front()?;
        self.is_sending = true;
        Some(next)
    }

    pub(super) fn finish_sending(&mut self) {
        self.is_sending = false;
    }

    pub(super) fn discard(&mut self) {
        self.pending.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gpui_kit::point;

    fn mapping() -> ScreenMapping {
        ScreenMapping { bounds: Bounds::new(point(px(100.), px(50.)), size(px(640.), px(400.))), screen: size(SCREEN_WIDTH, SCREEN_HEIGHT) }
    }

    #[test]
    fn positions_become_screen_coordinates_and_stay_inside_the_screen() {
        let at = |x, y| mapping().to_screen(point(px(x), px(y))).unwrap();
        assert_eq!(at(100., 50.), ScreenPoint { x: 0., y: 0. });
        assert_eq!(at(420., 250.), ScreenPoint { x: 640., y: 400. });
        assert_eq!(at(2000., 900.), ScreenPoint { x: 1279., y: 799. });
        assert_eq!(at(0., 0.), ScreenPoint { x: 0., y: 0. });
        let empty = ScreenMapping { bounds: Bounds::default(), ..mapping() };
        assert_eq!(empty.to_screen(point(px(1.), px(1.))), None);
    }

    #[test]
    fn the_screen_keeps_its_proportion_inside_the_space() {
        let screen = size(SCREEN_WIDTH, SCREEN_HEIGHT);
        assert_eq!(fit_screen(size(px(640.), px(900.)), screen), size(px(640.), px(400.)));
        assert_eq!(fit_screen(size(px(1000.), px(200.)), screen), size(px(320.), px(200.)));
        assert_eq!(fit_screen(size(px(-10.), px(200.)), screen), size(px(0.), px(0.)));
    }

    #[test]
    fn a_release_is_a_click_or_a_drag() {
        let press = PointerPress { position: point(px(100.), px(50.)), button: MouseButton::Left };
        let click = release_input(press, point(px(102.), px(51.)), mapping()).unwrap();
        assert_eq!(click, json!({"type": "click", "x": 0.0, "y": 0.0, "button": "left", "count": 1}));
        let drag = release_input(press, point(px(420.), px(250.)), mapping()).unwrap();
        assert_eq!(drag, json!({"type": "drag", "x": 0.0, "y": 0.0, "toX": 640.0, "toY": 400.0}));
        let right = PointerPress { button: MouseButton::Right, ..press };
        assert_eq!(release_input(right, point(px(400.), px(200.)), mapping()).unwrap()["type"], "click");
    }

    #[test]
    fn scrolling_down_sends_a_positive_delta() {
        let input = scroll_input(point(px(420.), px(250.)), point(px(0.), px(-40.)), mapping()).unwrap();
        assert_eq!(input["deltaY"], 40.0);
        assert_eq!(scroll_input(point(px(420.), px(250.)), point(px(0.), px(0.)), mapping()), None);
    }

    #[test]
    fn keys_become_text_chords_or_paste() {
        let action = |keys: &'static str| key_action(&Keystroke::parse(keys).unwrap());
        let chord = |keys: &'static str| Some(KeyAction::Send(json!({"type": "key", "keys": keys})));
        assert_eq!(action("ctrl-c"), chord("ctrl+c"));
        assert_eq!(action("ctrl-shift-t"), chord("ctrl+shift+t"));
        assert_eq!(action("enter"), chord("enter"));
        assert_eq!(action("shift-tab"), chord("shift+tab"));
        assert_eq!(action("escape"), chord("escape"));
        assert_eq!(action("alt-f4"), chord("alt+f4"));
        assert_eq!(action("ctrl-v"), Some(KeyAction::Paste));
        assert_eq!(action("f13"), None);
        let letter = Keystroke { key: "a".into(), key_char: Some("á".into()), ..Default::default() };
        assert_eq!(key_action(&letter), Some(KeyAction::Send(json!({"type": "text", "text": "á"}))));
        assert!(is_leave_screen_key(&Keystroke::parse("ctrl-escape").unwrap()));
        assert!(!is_leave_screen_key(&Keystroke::parse("escape").unwrap()));
        assert!(!is_leave_screen_key(&Keystroke::parse("ctrl-shift-escape").unwrap()));
    }

    #[test]
    fn one_input_is_in_flight_and_waiting_scrolls_and_text_are_merged() {
        let mut queue = InputQueue::default();
        queue.push(json!({"type": "text", "text": "a"}));
        assert!(queue.take_next().is_some());
        assert!(queue.take_next().is_none());
        queue.push(json!({"type": "text", "text": "b"}));
        queue.push(json!({"type": "text", "text": "c"}));
        queue.push(json!({"type": "scroll", "x": 1, "y": 1, "deltaX": 0.0, "deltaY": 10.0}));
        queue.push(json!({"type": "scroll", "x": 1, "y": 1, "deltaX": 0.0, "deltaY": 5.0}));
        queue.finish_sending();
        assert_eq!(queue.take_next().unwrap()["text"], "bc");
        queue.finish_sending();
        assert_eq!(queue.take_next().unwrap()["deltaY"], 15.0);
        queue.finish_sending();
        assert_eq!(queue.take_next(), None);
    }

    #[test]
    fn long_pasted_text_is_sent_in_pieces() {
        let pieces = text_inputs(&"x".repeat(MAX_TYPED_LENGTH + 1));
        assert_eq!(pieces.len(), 2);
        assert_eq!(pieces[1]["text"], "x");
        assert!(text_inputs("").is_empty());
    }
}
