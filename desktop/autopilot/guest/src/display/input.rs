use super::pixels::{Comparison, Position};
use super::{Desktop, HEIGHT, WIDTH, XResult};
use crate::protocol::{Command, FieldPoint, INVALID_INPUT, Point, PointerButton, ScreenPart};
use std::thread;
use std::time::{Duration, Instant};
use x11rb::CURRENT_TIME;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{self, ConnectionExt as _};
use x11rb::protocol::xtest::ConnectionExt as _;
use x11rb::rust_connection::RustConnection;

const MAX_CLICK_COUNT: u32 = 3;
const CLICK_INTERVAL: Duration = Duration::from_millis(65);
const BUTTON_HOLD: Duration = Duration::from_millis(28);
const DRAG_INTERVAL: Duration = Duration::from_millis(12);
const DRAG_STEPS: u16 = 12;
const PASTE_TIMEOUT: Duration = Duration::from_secs(2);
const PASTE_RETRY: Duration = Duration::from_millis(5);
const PIXELS_PER_SCROLL_NOTCH: f64 = 53.0;
const MAX_SCROLL_NOTCHES: f64 = 120.0;
const LEFT: u8 = 1;
const MIDDLE: u8 = 2;
const RIGHT: u8 = 3;
const WHEEL_UP: u8 = 4;
const WHEEL_DOWN: u8 = 5;
const WHEEL_LEFT: u8 = 6;
const WHEEL_RIGHT: u8 = 7;
const SHIFT: u32 = 0xffe1;
const CONTROL: u32 = 0xffe3;
const ALT: u32 = 0xffe9;
const SUPER: u32 = 0xffeb;
const INSERT: u32 = 0xff63;

enum Action {
    Click(Position, u8, u32),
    Drag(Position, Position),
    Scroll(Position, f64, f64),
    Paste(Option<Position>, String),
    Chord(Option<Position>, Vec<u32>),
}

pub(super) struct Input {
    action: Action,
    pub(super) comparison: Option<Comparison>,
}

impl Input {
    pub(super) fn validate(command: Command) -> Result<Self, &'static str> {
        let (action, required) = match command {
            Command::Click {
                point,
                button,
                count,
                must_stay_unchanged,
                ..
            } => {
                let button = match button {
                    PointerButton::Left => LEFT,
                    PointerButton::Middle => MIDDLE,
                    PointerButton::Right => RIGHT,
                };
                let point = validate_point(point)?;
                if count.fract() != 0.0 || !(1.0..=f64::from(MAX_CLICK_COUNT)).contains(&count) {
                    return Err(INVALID_INPUT);
                }
                (
                    Action::Click(point, button, count as u32),
                    must_stay_unchanged,
                )
            }
            Command::Drag {
                point,
                to_x,
                to_y,
                must_stay_unchanged,
            } => (
                Action::Drag(
                    validate_point(point)?,
                    validate_point(Point { x: to_x, y: to_y })?,
                ),
                must_stay_unchanged,
            ),
            Command::Scroll {
                point,
                delta_x,
                delta_y,
                must_stay_unchanged,
                ..
            } => (
                Action::Scroll(validate_point(point)?, delta_x, delta_y),
                must_stay_unchanged,
            ),
            Command::Text {
                point,
                text,
                must_stay_unchanged,
                ..
            } => (
                Action::Paste(validate_field(point)?, text),
                must_stay_unchanged,
            ),
            Command::Key {
                point,
                keys,
                must_stay_unchanged,
                ..
            } => (
                read_key_action(validate_field(point)?, keys)?,
                must_stay_unchanged,
            ),
            _ => return Err(INVALID_INPUT),
        };
        let comparison = action.compare(required);
        Ok(Self { action, comparison })
    }

    pub(super) fn apply(self, desktop: &mut Desktop) -> XResult<()> {
        match self.action {
            Action::Click(point, button, count) => desktop.click(point, button, count),
            Action::Drag(from, to) => desktop.drag(from, to),
            Action::Scroll(point, horizontal, vertical) => {
                desktop.scroll(point, horizontal, vertical)
            }
            Action::Paste(point, text) => {
                desktop.focus(point)?;
                desktop.paste(text)
            }
            Action::Chord(point, keys) => {
                desktop.focus(point)?;
                desktop.press_chord(&keys)
            }
        }
    }
}

impl Action {
    fn compare(&self, required: ScreenPart) -> Option<Comparison> {
        match (required, self) {
            (ScreenPart::Nothing, _) => None,
            (ScreenPart::Screen, _) => Some(Comparison::Screen),
            (ScreenPart::Target, Self::Click(point, ..) | Self::Scroll(point, ..)) => {
                Some(Comparison::Target(*point))
            }
            (ScreenPart::Target, Self::Drag(from, to)) => Some(Comparison::Drag(*from, *to)),
            (ScreenPart::Target, Self::Paste(point, _) | Self::Chord(point, _)) => {
                point.map(Comparison::Target)
            }
        }
    }
}

fn validate_point(point: Point) -> Result<Position, &'static str> {
    if (0.0..f64::from(WIDTH)).contains(&point.x) && (0.0..f64::from(HEIGHT)).contains(&point.y) {
        Ok(Position {
            x: point.x as i16,
            y: point.y as i16,
        })
    } else {
        Err(INVALID_INPUT)
    }
}

fn validate_field(point: FieldPoint) -> Result<Option<Position>, &'static str> {
    match (point.x, point.y) {
        (Some(x), Some(y)) => validate_point(Point { x, y }).map(Some),
        (None, None) => Ok(None),
        _ => Err(INVALID_INPUT),
    }
}

fn read_key_action(point: Option<Position>, keys: String) -> Result<Action, &'static str> {
    if let Some(character) = single_character(&keys) {
        if !character.is_ascii() {
            return Ok(Action::Paste(point, keys));
        }
        return Ok(Action::Chord(point, vec![character as u32]));
    }
    read_chord(&keys).map(|symbols| Action::Chord(point, symbols))
}

fn single_character(keys: &str) -> Option<char> {
    let mut characters = keys.chars();
    let character = characters.next()?;
    (characters.next().is_none() && !character.is_control()).then_some(character)
}

fn read_chord(keys: &str) -> Result<Vec<u32>, &'static str> {
    let mut parts = keys.split('+').map(str::trim).peekable();
    let mut symbols = Vec::new();
    while let Some(part) = parts.next() {
        let name = part.to_ascii_lowercase();
        let symbol = if parts.peek().is_some() {
            modifier(&name)
        } else {
            named_key(&name).or_else(|| {
                single_character(&name)
                    .filter(char::is_ascii)
                    .map(u32::from)
            })
        };
        symbols.push(
            symbol
                .filter(|symbol| !symbols.contains(symbol))
                .ok_or(INVALID_INPUT)?,
        );
    }
    Ok(symbols)
}

fn modifier(name: &str) -> Option<u32> {
    Some(match name {
        "ctrl" | "control" => CONTROL,
        "shift" => SHIFT,
        "alt" => ALT,
        "super" | "meta" | "win" => SUPER,
        _ => return None,
    })
}

fn named_key(name: &str) -> Option<u32> {
    Some(match name {
        "enter" | "return" => 0xff0d,
        "escape" | "esc" => 0xff1b,
        "tab" => 0xff09,
        "space" => u32::from(b' '),
        "backspace" => 0xff08,
        "delete" | "del" => 0xffff,
        "up" | "arrowup" => 0xff52,
        "down" | "arrowdown" => 0xff54,
        "left" | "arrowleft" => 0xff51,
        "right" | "arrowright" => 0xff53,
        "home" => 0xff50,
        "end" => 0xff57,
        "pageup" => 0xff55,
        "pagedown" => 0xff56,
        "f1" => 0xffbe,
        "f2" => 0xffbf,
        "f3" => 0xffc0,
        "f4" => 0xffc1,
        "f5" => 0xffc2,
        "f6" => 0xffc3,
        "f7" => 0xffc4,
        "f8" => 0xffc5,
        "f9" => 0xffc6,
        "f10" => 0xffc7,
        "f11" => 0xffc8,
        "f12" => 0xffc9,
        _ => return modifier(name),
    })
}

pub(super) struct Keyboard {
    first_keycode: u8,
    symbols_per_keycode: usize,
    symbols: Vec<u32>,
}

impl Keyboard {
    pub(super) fn read(connection: &RustConnection) -> XResult<Self> {
        let setup = connection.setup();
        let first_keycode = setup.min_keycode;
        let mapping = connection
            .get_keyboard_mapping(first_keycode, setup.max_keycode - first_keycode + 1)?
            .reply()?;
        Ok(Self {
            first_keycode,
            symbols_per_keycode: mapping.keysyms_per_keycode as usize,
            symbols: mapping.keysyms,
        })
    }

    fn find_keycode(&self, symbol: u32) -> Option<(u8, bool)> {
        for (index, symbols) in self
            .symbols
            .chunks_exact(self.symbols_per_keycode)
            .enumerate()
        {
            if let Some(level) = symbols
                .iter()
                .take(2)
                .position(|candidate| *candidate == symbol)
            {
                return Some((self.first_keycode + index as u8, level == 1));
            }
        }
        None
    }
}

impl Desktop {
    fn fake_input(&self, kind: u8, detail: u8, point: Position) -> XResult<()> {
        self.connection
            .xtest_fake_input(kind, detail, CURRENT_TIME, self.root, point.x, point.y, 0)?
            .check()?;
        Ok(())
    }

    fn send_button(&self, kind: u8, detail: u8) -> XResult<()> {
        self.fake_input(kind, detail, Position { x: 0, y: 0 })
    }

    fn move_pointer(&self, point: Position) -> XResult<()> {
        self.fake_input(xproto::MOTION_NOTIFY_EVENT, 0, point)
    }

    fn click(&self, point: Position, button: u8, count: u32) -> XResult<()> {
        self.move_pointer(point)?;
        for index in 0..count {
            if index > 0 {
                thread::sleep(CLICK_INTERVAL);
            }
            self.send_button(xproto::BUTTON_PRESS_EVENT, button)?;
            thread::sleep(BUTTON_HOLD);
            self.send_button(xproto::BUTTON_RELEASE_EVENT, button)?;
        }
        Ok(())
    }

    fn focus(&self, point: Option<Position>) -> XResult<()> {
        if let Some(point) = point {
            self.click(point, LEFT, 1)?;
        }
        Ok(())
    }

    fn drag(&self, from: Position, to: Position) -> XResult<()> {
        self.move_pointer(from)?;
        self.send_button(xproto::BUTTON_PRESS_EVENT, LEFT)?;
        for step in 1..=DRAG_STEPS {
            thread::sleep(DRAG_INTERVAL);
            let advance = |from, to| {
                (f64::from(from) + f64::from(to - from) * f64::from(step) / f64::from(DRAG_STEPS))
                    as i16
            };
            self.move_pointer(Position {
                x: advance(from.x, to.x),
                y: advance(from.y, to.y),
            })?;
        }
        self.send_button(xproto::BUTTON_RELEASE_EVENT, LEFT)
    }

    fn scroll(&self, point: Position, horizontal: f64, vertical: f64) -> XResult<()> {
        self.move_pointer(point)?;
        self.scroll_axis(horizontal, WHEEL_LEFT, WHEEL_RIGHT)?;
        self.scroll_axis(vertical, WHEEL_UP, WHEEL_DOWN)
    }

    fn scroll_axis(&self, delta: f64, negative: u8, positive: u8) -> XResult<()> {
        let button = if delta < 0.0 { negative } else { positive };
        let notches = (delta.abs() / PIXELS_PER_SCROLL_NOTCH)
            .ceil()
            .min(MAX_SCROLL_NOTCHES) as usize;
        for _ in 0..notches {
            self.send_button(xproto::BUTTON_PRESS_EVENT, button)?;
            self.send_button(xproto::BUTTON_RELEASE_EVENT, button)?;
        }
        Ok(())
    }

    fn press_chord(&self, symbols: &[u32]) -> XResult<()> {
        let mut keycodes = Vec::new();
        for symbol in symbols {
            let (keycode, needs_shift) = self
                .keyboard
                .find_keycode(*symbol)
                .ok_or("Key unavailable")?;
            if needs_shift && !symbols.contains(&SHIFT) {
                keycodes.push(
                    self.keyboard
                        .find_keycode(SHIFT)
                        .ok_or("Shift unavailable")?
                        .0,
                );
            }
            keycodes.push(keycode);
        }
        for keycode in &keycodes {
            self.send_button(xproto::KEY_PRESS_EVENT, *keycode)?;
        }
        for keycode in keycodes.into_iter().rev() {
            self.send_button(xproto::KEY_RELEASE_EVENT, keycode)?;
        }
        Ok(())
    }

    fn paste(&mut self, text: String) -> XResult<()> {
        if text.is_empty() {
            return Ok(());
        }
        let recipient = self
            .active_program()
            .ok_or("No window can receive the text")?;
        self.clipboard
            .offer(&self.connection, &self.atoms, text, recipient)?;
        if self.is_xterm_focused() {
            self.press_chord(&[SHIFT, INSERT])?;
        } else {
            self.press_chord(&[CONTROL, u32::from(b'v')])?;
        }
        let deadline = Instant::now() + PASTE_TIMEOUT;
        while !self.clipboard.has_delivered() && Instant::now() < deadline {
            self.read_events()?;
            thread::sleep(PASTE_RETRY);
        }
        self.clipboard
            .has_delivered()
            .then_some(())
            .ok_or_else(|| "Paste was not accepted".into())
    }
}
