use super::*;

pub use crate::design::format::{format_duration, format_iso_utc, format_relative, parse_iso_ms};

pub fn elapsed_label(started_at_iso: Option<&str>, now_ms: i64) -> String {
    let Some(start_ms) = started_at_iso.and_then(parse_iso_ms) else {
        return String::new();
    };
    format_duration(now_ms - start_ms, true)
}

pub(crate) fn snooze_tooltip(is_snoozed: bool, until: Option<&str>, locale: &str) -> Option<String> {
    if !is_snoozed {
        return None;
    }
    let Some(until) = until.filter(|until| parse_iso_ms(until).is_some()) else {
        return Some(pick(locale, "Adiada sem prazo", "Snoozed indefinitely").to_owned());
    };
    let date = crate::design::format::date_time(until, locale);
    Some(pick(locale, "Adiada até {date}", "Snoozed until {date}").replace("{date}", &date))
}

pub(super) fn current_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or(0)
}
