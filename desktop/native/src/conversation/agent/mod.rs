pub(crate) mod excerpts;
pub mod actions;
pub mod call;
pub mod comments;
pub mod context;
pub mod review;
pub mod search;
pub mod voice;

use gpui_kit::*;
use serde_json::Value;

use crate::host::model::{Model, ModelEvent};

pub(crate) fn event_name(name: &str) -> String {
    format!("agent:{name}")
}

pub(crate) fn signal(model: &Entity<Model>, name: &str, payload: Value, cx: &mut App) {
    model.update(cx, |_, cx| cx.emit(ModelEvent::Other(event_name(name), payload)));
}

pub(crate) use crate::shell::run_command as run;
pub(crate) use crate::shell::toast_error as toast;

pub(crate) fn navigate(model: &Entity<Model>, view: &str, cx: &mut App) {
    model.update(cx, |model, cx| model.navigate(view, cx));
}
