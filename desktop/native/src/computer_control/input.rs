use super::activity::{Control, Focus};
use super::desktop_session::{InputEvent, Press, Stream};
use super::frame::Comparison;
use super::geometry::{Point, ScreenGeometry};
use super::keys::read_chord;
use super::layout::KeyboardLayout;
use super::protocol::{Command, ErrorCode, Failure, PointerButton, ScreenPart};
use crate::design::agent_cursor::Eyes;
use async_io::Timer;
use std::time::Duration;
use xkeysym::Keysym;

const POINTER_SETTLE: Duration = Duration::from_millis(35);
const BUTTON_HOLD: Duration = Duration::from_millis(35);
const CLICK_INTERVAL: Duration = Duration::from_millis(85);
const KEY_HOLD: Duration = Duration::from_millis(24);
const KEY_INTERVAL: Duration = Duration::from_millis(55);
const DRAG_INTERVAL: Duration = Duration::from_millis(40);
const DRAG_STEPS: u32 = 12;
const MIN_CLICK_COUNT: u32 = 1;
const MAX_CLICK_COUNT: u32 = 3;
const BUTTON_LEFT: i32 = 272;
const BUTTON_RIGHT: i32 = 273;
const BUTTON_MIDDLE: i32 = 274;
const TOUCH_HOLD: Duration = Duration::from_millis(50);
const TAP_INTERVAL: Duration = Duration::from_millis(120);
const FOCUS_SETTLE: Duration = Duration::from_millis(120);
const MAX_STROKE: f64 = 300.0;
const MIN_STROKE: f64 = 64.0;
const STROKE_MARGIN: f64 = 4.0;
const STROKE_STEPS: u32 = 16;
const STROKE_INTERVAL: Duration = Duration::from_millis(16);
const STROKE_REST: Duration = Duration::from_millis(150);
const FOCUS_MOVING_KEYS: [Keysym; 2] = [Keysym::Return, Keysym::Tab];
const EDITING_CHORD_KEYS: [Keysym; 16] = [
    Keysym::Control_L,
    Keysym::Shift_L,
    Keysym::a,
    Keysym::c,
    Keysym::v,
    Keysym::x,
    Keysym::y,
    Keysym::z,
    Keysym::BackSpace,
    Keysym::Delete,
    Keysym::Left,
    Keysym::Right,
    Keysym::Up,
    Keysym::Down,
    Keysym::Home,
    Keysym::End,
];

enum Action {
    Click {
        point: Point,
        button: PointerButton,
        count: u32,
    },
    Drag {
        from: Point,
        to: Point,
    },
    Scroll {
        point: Point,
        horizontal: f64,
        vertical: f64,
    },
    Text(Vec<Keysym>),
    Chord(Vec<Keysym>),
}

pub(super) struct Input {
    action: Action,
    field: Option<Point>,
    uses_touch: bool,
    pub(super) comparison: Option<Comparison>,
}

impl Input {
    fn acting(action: Action, field: Option<Point>, uses_touch: bool) -> Self {
        Self {
            action,
            field,
            uses_touch,
            comparison: None,
        }
    }

    pub(super) fn uses_keyboard(&self) -> bool {
        matches!(self.action, Action::Text(_) | Action::Chord(_))
    }

    fn is_touch_gesture(&self) -> bool {
        let is_left_click = matches!(
            self.action,
            Action::Click {
                button: PointerButton::Left,
                ..
            }
        );
        self.uses_touch && (is_left_click || matches!(self.action, Action::Scroll { .. }))
    }

    pub(super) fn pointer_targets(&self) -> Vec<Point> {
        match self.action {
            Action::Click { point, .. } | Action::Scroll { point, .. } => vec![point],
            Action::Drag { from, to } => vec![from, to],
            Action::Text(_) | Action::Chord(_) => self.field.into_iter().collect(),
        }
    }

    pub(super) async fn tap_once(control: &Control, stream: &Stream, point: Point) -> Result<(), Failure> {
        tap(control, stream, point, MIN_CLICK_COUNT).await
    }

    pub(super) async fn prepare_keyboard(control: &Control) -> Result<(), Failure> {
        send_chord(control, &[Keysym::Shift_L]).await?;
        Timer::after(KEY_INTERVAL).await;
        control.check_active().await
    }

    pub(super) fn validate(
        command: Command,
        screen: ScreenGeometry,
        layout: &KeyboardLayout,
    ) -> Result<Self, Failure> {
        let (mut input, must_stay_unchanged) = Self::read(command, screen, layout)?;
        input.comparison = input.compare(must_stay_unchanged);
        Ok(input)
    }

    fn read(
        command: Command,
        screen: ScreenGeometry,
        layout: &KeyboardLayout,
    ) -> Result<(Self, ScreenPart), Failure> {
        Ok(match command {
            Command::Click { x, y, button, count, touch, must_stay_unchanged } => {
                let point = screen.validate_point(x, y)?;
                let count = validate_count(count)?;
                let click = Action::Click { point, button, count };
                (Self::acting(click, None, touch), must_stay_unchanged)
            }
            Command::Drag { x, y, to_x, to_y, must_stay_unchanged } => {
                let from = screen.validate_point(x, y)?;
                let to = screen.validate_point(to_x, to_y)?;
                (Self::acting(Action::Drag { from, to }, None, false), must_stay_unchanged)
            }
            Command::Scroll { x, y, delta_x, delta_y, touch, must_stay_unchanged } => {
                let point = screen.validate_point(x, y)?;
                let (horizontal, vertical) = (validate_delta(delta_x)?, validate_delta(delta_y)?);
                let scroll = Action::Scroll { point, horizontal, vertical };
                (Self::acting(scroll, None, touch), must_stay_unchanged)
            }
            Command::Text { text, x, y, touch, must_stay_unchanged } => {
                let field = validate_field(screen, x, y)?;
                let typing = Action::Text(layout.spell(&text)?);
                (Self::acting(typing, field, touch), must_stay_unchanged)
            }
            Command::Key { keys, x, y, touch, must_stay_unchanged } => {
                let field = validate_field(screen, x, y)?;
                let pressing = read_key_action(&keys, layout)?;
                (Self::acting(pressing, field, touch), must_stay_unchanged)
            }
            _ => return Err(ErrorCode::InvalidInput.into()),
        })
    }

    fn compare(&self, must_stay_unchanged: ScreenPart) -> Option<Comparison> {
        match (must_stay_unchanged, &self.action) {
            (ScreenPart::Nothing, _) => None,
            (ScreenPart::Screen, _) => Some(Comparison::Screen),
            (ScreenPart::Target, Action::Click { point, .. } | Action::Scroll { point, .. }) => {
                Some(Comparison::Target(*point))
            }
            (ScreenPart::Target, Action::Drag { from, to }) => Some(Comparison::Drag {
                from: *from,
                to: *to,
            }),
            (ScreenPart::Target, Action::Text(_) | Action::Chord(_)) => {
                self.field.map(Comparison::Target)
            }
        }
    }

    pub(super) async fn take_focus(&self, control: &Control, stream: &Stream) -> Result<(), Failure> {
        let Some(field) = self.field else {
            return Ok(());
        };
        let wanted = self.focus_at(stream, field);
        if let Some(wanted) = wanted
            && control.holds_focus(wanted).await
        {
            return Ok(());
        }
        focus_field(control, stream, field, self.uses_touch).await?;
        control.remember_focus(wanted).await;
        Ok(())
    }

    pub(super) async fn send(self, control: &Control, stream: &Stream) -> Result<(), Failure> {
        let focus = self.focus_afterwards(stream);
        let reaction = self.reaction();
        self.send_events(control, stream).await?;
        if let (Some(cursor), Some(eyes)) = (&stream.cursor, reaction) {
            cursor.react(eyes);
        }
        control.remember_focus(focus).await;
        Ok(())
    }

    fn reaction(&self) -> Option<Eyes> {
        match self.action {
            Action::Click { .. } | Action::Drag { .. } => Some(Eyes::Happy),
            Action::Scroll { vertical, .. } if vertical < 0. => Some(Eyes::LookingUp),
            Action::Scroll { vertical, .. } if vertical > 0. => Some(Eyes::LookingDown),
            Action::Scroll { .. } => Some(Eyes::Glancing),
            Action::Text(_) | Action::Chord(_) => self.field.map(|_| Eyes::Focused),
        }
    }

    fn focus_at(&self, stream: &Stream, point: Point) -> Option<Focus> {
        Some(Focus {
            desktop_spot: stream.locate_on_desktop(point)?,
            is_by_mouse: !self.uses_touch,
        })
    }

    fn focus_afterwards(&self, stream: &Stream) -> Option<Focus> {
        match self.action {
            Action::Click { point, button: PointerButton::Left, .. } => self.focus_at(stream, point),
            _ if self.keeps_keyboard_on_field() => self.focus_at(stream, self.field?),
            _ => None,
        }
    }

    fn keeps_keyboard_on_field(&self) -> bool {
        match &self.action {
            Action::Text(symbols) => !symbols.iter().any(|symbol| FOCUS_MOVING_KEYS.contains(symbol)),
            Action::Chord(symbols) => symbols.iter().all(|symbol| EDITING_CHORD_KEYS.contains(symbol)),
            _ => false,
        }
    }

    async fn send_events(self, control: &Control, stream: &Stream) -> Result<(), Failure> {
        if self.is_touch_gesture() {
            return self.send_by_touch(control, stream).await;
        }
        match self.action {
            Action::Click {
                point,
                button,
                count,
            } => {
                move_pointer(control, stream, point).await?;
                click_button(control, button, count).await
            }
            Action::Drag { from, to } => drag_pointer(control, stream, from, to).await,
            Action::Scroll {
                point,
                horizontal,
                vertical,
            } => {
                move_pointer(control, stream, point).await?;
                scroll_pointer(control, horizontal, vertical).await
            }
            Action::Chord(symbols) => send_chord(control, &symbols).await,
            Action::Text(symbols) => send_text(control, symbols).await,
        }
    }

    async fn send_by_touch(self, control: &Control, stream: &Stream) -> Result<(), Failure> {
        match self.action {
            Action::Click { point, count, .. } => tap(control, stream, point, count).await,
            Action::Scroll {
                point,
                horizontal,
                vertical,
            } => swipe(control, stream, point, (horizontal, vertical)).await,
            _ => Ok(()),
        }
    }
}

async fn focus_field(
    control: &Control,
    stream: &Stream,
    field: Point,
    uses_touch: bool,
) -> Result<(), Failure> {
    if uses_touch {
        tap(control, stream, field, MIN_CLICK_COUNT).await?;
    } else {
        move_pointer(control, stream, field).await?;
        click_button(control, PointerButton::Left, MIN_CLICK_COUNT).await?;
    }
    Timer::after(FOCUS_SETTLE).await;
    Ok(())
}

async fn tap(control: &Control, stream: &Stream, point: Point, count: u32) -> Result<(), Failure> {
    let finger = stream.geometry.to_monitor_pixels(point);
    for tap in 0..count {
        if tap > 0 {
            Timer::after(TAP_INTERVAL).await;
        }
        let down = InputEvent::TouchDown {
            stream: &stream.path,
            point: finger,
        };
        control.send_touch(down).await?;
        Timer::after(TOUCH_HOLD).await;
        control.send_touch(InputEvent::TouchUp).await?;
    }
    Ok(())
}

async fn swipe(
    control: &Control,
    stream: &Stream,
    point: Point,
    distance: (f64, f64),
) -> Result<(), Failure> {
    let mut remaining = distance;
    while remaining.0.abs() >= 1.0 || remaining.1.abs() >= 1.0 {
        let stroke = next_stroke(stream.geometry, point, remaining);
        stroke_finger(control, stream, point, stroke).await?;
        remaining = (remaining.0 - stroke.0, remaining.1 - stroke.1);
        Timer::after(TAP_INTERVAL).await;
    }
    Ok(())
}

async fn stroke_finger(
    control: &Control,
    stream: &Stream,
    from: Point,
    stroke: (f64, f64),
) -> Result<(), Failure> {
    let place = |progress: f64| stream.geometry.to_monitor_pixels(place_finger(stream.geometry, from, stroke, progress));
    let down = InputEvent::TouchDown {
        stream: &stream.path,
        point: place(0.0),
    };
    control.send_touch(down).await?;
    for step in 1..=STROKE_STEPS {
        Timer::after(STROKE_INTERVAL).await;
        let motion = InputEvent::TouchMotion {
            stream: &stream.path,
            point: place(f64::from(step) / f64::from(STROKE_STEPS)),
        };
        control.send_touch(motion).await?;
    }
    Timer::after(STROKE_REST).await;
    control.send_touch(InputEvent::TouchUp).await
}

fn next_stroke(screen: ScreenGeometry, from: Point, remaining: (f64, f64)) -> (f64, f64) {
    let within_the_screen = |position: f64, travel: f64, side: u32| {
        let room = if travel > 0.0 { position } else { f64::from(side) - position } - STROKE_MARGIN;
        let longest = room.clamp(MIN_STROKE, MAX_STROKE);
        travel.clamp(-longest, longest)
    };
    (
        within_the_screen(from.x, remaining.0, screen.image.width),
        within_the_screen(from.y, remaining.1, screen.image.height),
    )
}

fn place_finger(screen: ScreenGeometry, from: Point, stroke: (f64, f64), progress: f64) -> Point {
    let along = |position: f64, travel: f64, side: u32| {
        let last = f64::from(side) - STROKE_MARGIN;
        let end = (position - travel).clamp(STROKE_MARGIN, last);
        let start = (end + travel).clamp(STROKE_MARGIN, last);
        start + (end - start) * progress
    };
    Point {
        x: along(from.x, stroke.0, screen.image.width),
        y: along(from.y, stroke.1, screen.image.height),
    }
}

async fn move_pointer(control: &Control, stream: &Stream, point: Point) -> Result<(), Failure> {
    control
        .send(InputEvent::Motion {
            stream: &stream.path,
            point: stream.geometry.to_monitor_pixels(point),
        })
        .await
}

async fn click_button(control: &Control, button: PointerButton, count: u32) -> Result<(), Failure> {
    let button = Press::Button(match button {
        PointerButton::Left => BUTTON_LEFT,
        PointerButton::Right => BUTTON_RIGHT,
        PointerButton::Middle => BUTTON_MIDDLE,
    });
    Timer::after(POINTER_SETTLE).await;
    for click in 0..count {
        if click > 0 {
            Timer::after(CLICK_INTERVAL).await;
        }
        control.send(InputEvent::Press(button)).await?;
        Timer::after(BUTTON_HOLD).await;
        control.send(InputEvent::Release(button)).await?;
    }
    Timer::after(POINTER_SETTLE).await;
    control.check_active().await
}

async fn drag_pointer(
    control: &Control,
    stream: &Stream,
    from: Point,
    to: Point,
) -> Result<(), Failure> {
    let button = Press::Button(BUTTON_LEFT);
    move_pointer(control, stream, from).await?;
    Timer::after(POINTER_SETTLE).await;
    control.send(InputEvent::Press(button)).await?;
    if let Some(cursor) = &stream.cursor {
        cursor.react(Eyes::Tracking);
    }
    for step in 1..=DRAG_STEPS {
        let progress = f64::from(step) / f64::from(DRAG_STEPS);
        let point = Point {
            x: from.x + (to.x - from.x) * progress,
            y: from.y + (to.y - from.y) * progress,
        };
        let previous = f64::from(step - 1) / f64::from(DRAG_STEPS);
        stream.follow_drag(from..to, previous..progress, DRAG_INTERVAL).await;
        move_pointer(control, stream, point).await?;
    }
    Timer::after(BUTTON_HOLD).await;
    control.send(InputEvent::Release(button)).await
}

async fn scroll_pointer(control: &Control, horizontal: f64, vertical: f64) -> Result<(), Failure> {
    Timer::after(POINTER_SETTLE).await;
    control
        .send(InputEvent::Scroll {
            horizontal,
            vertical,
            finished: false,
        })
        .await?;
    Timer::after(POINTER_SETTLE).await;
    control
        .send(InputEvent::Scroll {
            horizontal: 0.0,
            vertical: 0.0,
            finished: true,
        })
        .await
}

async fn send_chord(control: &Control, symbols: &[Keysym]) -> Result<(), Failure> {
    for symbol in symbols.iter().copied() {
        control.send(InputEvent::Press(Press::Key(symbol))).await?;
        Timer::after(KEY_HOLD).await;
    }
    for symbol in symbols.iter().rev().copied() {
        control
            .send(InputEvent::Release(Press::Key(symbol)))
            .await?;
    }
    Ok(())
}

async fn send_text(control: &Control, symbols: Vec<Keysym>) -> Result<(), Failure> {
    for symbol in symbols {
        send_chord(control, &[symbol]).await?;
        Timer::after(KEY_INTERVAL).await;
    }
    control.check_active().await
}

fn read_key_action(keys: &str, layout: &KeyboardLayout) -> Result<Action, Failure> {
    if keys.chars().count() == 1 {
        return layout.spell(keys).map(Action::Text);
    }
    layout.locate(read_chord(keys)?).map(Action::Chord)
}

fn validate_field(
    screen: ScreenGeometry,
    x: Option<f64>,
    y: Option<f64>,
) -> Result<Option<Point>, Failure> {
    match (x, y) {
        (Some(x), Some(y)) => screen.validate_point(x, y).map(Some),
        (None, None) => Ok(None),
        _ => Err(Failure::with_detail(
            ErrorCode::InvalidInput,
            "x and y of the field come together",
        )),
    }
}

fn validate_count(count: f64) -> Result<u32, Failure> {
    if count.fract() == 0.0
        && (f64::from(MIN_CLICK_COUNT)..=f64::from(MAX_CLICK_COUNT)).contains(&count)
    {
        return Ok(count as u32);
    }
    Err(Failure::with_detail(
        ErrorCode::InvalidInput,
        "Click count must be 1, 2 or 3",
    ))
}

fn validate_delta(delta: f64) -> Result<f64, Failure> {
    if delta.is_finite() {
        return Ok(delta);
    }
    Err(Failure::with_detail(
        ErrorCode::InvalidInput,
        "Scroll delta must be finite",
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reactions_follow_the_same_target_for_mouse_and_touch() {
        let point = Point { x: 640., y: 400. };
        for uses_touch in [false, true] {
            let click = Action::Click { point, button: PointerButton::Left, count: 1 };
            let input = Input::acting(click, None, uses_touch);
            assert_eq!(input.pointer_targets(), vec![point]);
            assert_eq!(input.reaction(), Some(Eyes::Happy));
            for (vertical, eyes) in [(-1., Eyes::LookingUp), (1., Eyes::LookingDown)] {
                let scroll = Action::Scroll { point, horizontal: 0., vertical };
                let input = Input::acting(scroll, None, uses_touch);
                assert_eq!(input.pointer_targets(), vec![point]);
                assert_eq!(input.reaction(), Some(eyes));
            }
        }
        let to = Point { x: 22., y: 33. };
        let drag = Input::acting(Action::Drag { from: point, to }, None, false);
        assert_eq!(drag.pointer_targets(), vec![point, to]);
        assert_eq!(drag.reaction(), Some(Eyes::Happy));
    }

    #[test]
    fn only_typing_and_shortcuts_prepare_the_keyboard() {
        let scroll = || Action::Scroll {
            point: Point { x: 1.0, y: 1.0 },
            horizontal: 0.0,
            vertical: 1.0,
        };
        let pointer = Input::acting(scroll(), None, false);
        assert!(!pointer.uses_keyboard());
        assert_eq!(pointer.pointer_targets().len(), 1);
        for action in [Action::Text(vec![Keysym::a]), Action::Chord(vec![Keysym::Tab])] {
            let input = Input::acting(action, None, false);
            assert!(input.uses_keyboard());
            assert!(input.pointer_targets().is_empty());
        }
    }

    #[test]
    fn only_left_clicks_and_scrolls_by_touch_leave_the_mouse_and_keyboard_alone() {
        let click = |button| Action::Click {
            point: Point { x: 5.0, y: 5.0 },
            button,
            count: 1,
        };
        assert!(Input::acting(click(PointerButton::Left), None, true).is_touch_gesture());
        assert!(!Input::acting(click(PointerButton::Left), None, false).is_touch_gesture());
        assert!(!Input::acting(click(PointerButton::Right), None, true).is_touch_gesture());
        let field = Point { x: 9.0, y: 9.0 };
        let typing = Input::acting(Action::Text(vec![Keysym::a]), Some(field), true);
        assert!(!typing.is_touch_gesture());
        assert_eq!(typing.pointer_targets(), vec![field]);
    }

    #[test]
    fn a_swipe_starts_at_the_given_point_moves_against_the_scroll_and_stays_on_the_screen() {
        let screen = ScreenGeometry::new(1280, 800, 1.0).unwrap();
        let field = Point { x: 640.0, y: 400.0 };
        assert_eq!(place_finger(screen, field, (0.0, 200.0), 0.0), field);
        assert_eq!(place_finger(screen, field, (0.0, 200.0), 1.0), Point { x: 640.0, y: 200.0 });
        let near_the_top = Point { x: 640.0, y: 20.0 };
        assert_eq!(place_finger(screen, near_the_top, (0.0, 200.0), 0.0).y, STROKE_MARGIN + 200.0);
        assert_eq!(place_finger(screen, near_the_top, (0.0, 200.0), 1.0).y, STROKE_MARGIN);
        let near_the_bottom = Point { x: 640.0, y: 790.0 };
        assert_eq!(place_finger(screen, near_the_bottom, (0.0, -200.0), 1.0).y, 800.0 - STROKE_MARGIN);
    }

    #[test]
    fn a_stroke_is_as_long_as_the_room_the_finger_has_so_it_starts_where_the_agent_pointed() {
        let screen = ScreenGeometry::new(1280, 800, 1.0).unwrap();
        let at = |y| Point { x: 640.0, y };
        assert_eq!(next_stroke(screen, at(400.0), (0.0, 500.0)), (0.0, MAX_STROKE));
        let stroke = next_stroke(screen, at(200.0), (0.0, 500.0));
        assert_eq!(stroke, (0.0, 200.0 - STROKE_MARGIN));
        assert_eq!(place_finger(screen, at(200.0), stroke, 0.0), at(200.0));
        assert_eq!(next_stroke(screen, at(20.0), (0.0, 500.0)), (0.0, MIN_STROKE));
        assert_eq!(next_stroke(screen, at(700.0), (0.0, -500.0)), (0.0, -(100.0 - STROKE_MARGIN)));
        assert_eq!(next_stroke(screen, at(400.0), (0.0, 40.0)), (0.0, 40.0));
    }

    #[test]
    fn only_typing_and_editing_shortcuts_keep_the_keyboard_on_the_field() {
        let field = Some(Point { x: 9.0, y: 9.0 });
        let keeps = |action| Input::acting(action, field, true).keeps_keyboard_on_field();
        let click = Action::Click {
            point: Point { x: 9.0, y: 9.0 },
            button: PointerButton::Left,
            count: 1,
        };
        assert!(!keeps(click));
        assert!(keeps(Action::Text(vec![Keysym::a, Keysym::b])));
        assert!(!keeps(Action::Text(vec![Keysym::a, Keysym::Return])));
        assert!(keeps(Action::Chord(vec![Keysym::Control_L, Keysym::a])));
        assert!(!keeps(Action::Chord(vec![Keysym::Tab])));
        assert!(!keeps(Action::Chord(vec![Keysym::Alt_L, Keysym::Tab])));
        assert!(!keeps(Action::Chord(vec![Keysym::Control_L, Keysym::w])));
    }

    #[test]
    fn typing_into_a_given_field_compares_that_field_and_needs_both_coordinates() {
        let screen = ScreenGeometry::new(1280, 800, 1.0).unwrap();
        let layout = KeyboardLayout::compile("us").unwrap();
        let text = |x, y| Command::Text {
            text: "a".into(),
            x,
            y,
            touch: true,
            must_stay_unchanged: ScreenPart::Target,
        };
        assert!(Input::validate(text(Some(10.0), Some(20.0)), screen, &layout).unwrap().comparison.is_some());
        assert!(Input::validate(text(None, None), screen, &layout).unwrap().comparison.is_none());
        assert!(Input::validate(text(Some(10.0), None), screen, &layout).is_err());
    }

    #[test]
    fn rejects_bad_counts_destinations_and_scroll_deltas() {
        for count in [0.0, 1.5, 4.0, f64::NAN] {
            assert!(validate_count(count).is_err());
        }
        assert_eq!(validate_count(3.0).unwrap(), 3);
        assert!(validate_delta(f64::INFINITY).is_err());
        let screen = ScreenGeometry::new(1280, 800, 1.0).unwrap();
        assert!(
            Input::validate(
                Command::Drag {
                    x: 200.0,
                    y: 300.0,
                    to_x: 1280.0,
                    to_y: 0.0,
                    must_stay_unchanged: ScreenPart::Nothing,
                },
                screen,
                &KeyboardLayout::compile("us").unwrap(),
            )
            .is_err()
        );
    }
}
