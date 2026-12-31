use serde::Deserialize;
use serde_json::{Number, Value};

pub(crate) const INVALID_INPUT: &str = "invalidInput";
pub(crate) const FAILED: &str = "failed";
pub(crate) const SCREEN_CHANGED: &str = "screenChanged";

pub(crate) type Reply = Result<Value, &'static str>;

#[derive(Deserialize)]
pub(crate) struct Request {
    pub(crate) id: Number,
    #[serde(flatten)]
    pub(crate) command: Command,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ScreenPart {
    Nothing,
    Target,
    Screen,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum PointerButton {
    Left,
    Middle,
    Right,
}

#[derive(Deserialize)]
pub(crate) struct Point {
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[derive(Deserialize)]
pub(crate) struct FieldPoint {
    pub(crate) x: Option<f64>,
    pub(crate) y: Option<f64>,
}

#[derive(Deserialize)]
#[serde(
    tag = "command",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum Command {
    Start {
        #[serde(rename = "agent")]
        _agent: Option<String>,
        #[serde(rename = "avatarSeed")]
        _avatar_seed: Option<String>,
        #[serde(rename = "sharesDesktop")]
        _shares_desktop: Option<bool>,
    },
    Screenshot {
        screen: usize,
    },
    Click {
        #[serde(flatten)]
        point: Point,
        button: PointerButton,
        count: f64,
        #[serde(rename = "touch")]
        _touch: Option<bool>,
        must_stay_unchanged: ScreenPart,
    },
    Drag {
        #[serde(flatten)]
        point: Point,
        to_x: f64,
        to_y: f64,
        must_stay_unchanged: ScreenPart,
    },
    Scroll {
        #[serde(flatten)]
        point: Point,
        delta_x: f64,
        delta_y: f64,
        #[serde(rename = "touch")]
        _touch: Option<bool>,
        must_stay_unchanged: ScreenPart,
    },
    Text {
        text: String,
        #[serde(flatten)]
        point: FieldPoint,
        #[serde(rename = "touch")]
        _touch: Option<bool>,
        must_stay_unchanged: ScreenPart,
    },
    Key {
        keys: String,
        #[serde(flatten)]
        point: FieldPoint,
        #[serde(rename = "touch")]
        _touch: Option<bool>,
        must_stay_unchanged: ScreenPart,
    },
    Point {
        #[serde(rename = "x")]
        _x: f64,
        #[serde(rename = "y")]
        _y: f64,
    },
    WaitForGap,
    Pause,
    Resume {
        #[serde(rename = "afterIdleMs")]
        _after_idle_ms: Option<u64>,
    },
    Watch {
        is_enabled: bool,
        frames_per_second: f64,
    },
    Open {
        url: String,
    },
    Page,
    Run {
        script: String,
        is_background: bool,
        timeout_ms: u64,
    },
    InspectField {
        origin: String,
        selector: String,
    },
    FillSecret {
        origin: String,
        selector: String,
        secret: String,
        submits: bool,
    },
    Shutdown,
}

#[derive(Deserialize)]
#[serde(tag = "target", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum HostTarget {
    Import,
    Export { path: String },
}
