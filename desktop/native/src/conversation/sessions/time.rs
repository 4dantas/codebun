use super::*;

pub use crate::design::format::{format_duration, format_iso_utc, format_relative, parse_iso_ms};

pub fn elapsed_label(started_at_iso: Option<&str>, now_ms: i64) -> String {
    let Some(start_ms) = started_at_iso.and_then(parse_iso_ms) else {
        return String::new();
    };
    format_duration(now_ms - start_ms, true)
}

pub(super) fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}
