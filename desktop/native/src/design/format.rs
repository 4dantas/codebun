mod timestamps;
pub use timestamps::{parse_iso_ms, format_iso_utc};

mod amounts;
pub use amounts::{separators, number, usd, compact, compact_unit, format_compact_suffix, compact_through_millions, usd_without_grouping, bytes, bytes_from_integer, decimal_tenth};

use super::i18n::pick;

const PORTUGUESE_MONTHS: [&str; 12] = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
const ENGLISH_MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

pub(crate) fn now_in_milliseconds() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |since_epoch| since_epoch.as_millis() as u64)
}

pub(crate) fn seed_hash(seed: &str) -> u32 {
    seed.encode_utf16().fold(2166136261, |hash: u32, unit| (hash ^ u32::from(unit)).wrapping_mul(16777619))
}

pub(crate) fn day_and_month(date: chrono::NaiveDate, locale: &str) -> String {
    use chrono::Datelike as _;
    let (month, day) = (date.month0() as usize, date.day());
    match locale {
        "pt" => format!("{day} {}", PORTUGUESE_MONTHS[month]),
        "de" => format!("{day:02}.{:02}.", month + 1),
        "es" | "fr" => format!("{day:02}/{:02}", month + 1),
        _ => format!("{} {day}", ENGLISH_MONTHS[month]),
    }
}

pub fn date_time(iso: &str, locale: &str) -> String {
    match chrono::DateTime::parse_from_rfc3339(iso) {
        Ok(date) => date_time_in(&date.with_timezone(&chrono::Local).naive_local(), locale),
        Err(_) => String::new(),
    }
}

pub(crate) fn date_time_in(date: &chrono::NaiveDateTime, locale: &str) -> String {
    use chrono::{Datelike as _, Timelike as _};
    let (year, month, day) = (date.year(), date.month0() as usize, date.day());
    let (hour, minute) = (date.hour(), date.minute());
    if locale == "de" {
        return format!("{day:02}.{:02}.{year}, {hour:02}:{minute:02}", month + 1);
    }
    if matches!(locale, "es" | "fr") {
        return format!("{day:02}/{:02}/{year} {hour:02}:{minute:02}", month + 1);
    }
    if locale == "pt" {
        let name = PORTUGUESE_MONTHS[month];
        format!("{day} de {name}. de {year}, {hour:02}:{minute:02}")
    } else {
        let name = ENGLISH_MONTHS[month];
        let meridiem = if hour < 12 { "AM" } else { "PM" };
        format!("{name} {day}, {year}, {}:{minute:02} {meridiem}", (hour + 11) % 12 + 1)
    }
}

const COMPACT_UNITS: [(f64, &str, &str); 4] = [
    (1e12, "T", "tri"),
    (1e9, "B", "bi"),
    (1e6, "M", "mi"),
    (1e3, "K", "mil"),
];
pub const COMPACT_UNIT_PROMOTION_THRESHOLD: f64 = 0.999_95;

pub(crate) struct CompactSuffix<'a> {
    pub(crate) english: &'a str,
    pub(crate) portuguese: &'a str,
    pub(crate) portuguese_space: char,
}

const DECIMAL_BYTE_UNIT_DIGITS: u32 = 3;
const BYTE_UNITS: [&str; 4] = ["byte", "kB", "MB", "GB"];

const MILLIS_PER_SECOND: i64 = 1_000;
const MILLIS_PER_MINUTE: i64 = MILLIS_PER_SECOND * 60;
const MILLIS_PER_HOUR: i64 = MILLIS_PER_MINUTE * 60;
const MILLIS_PER_DAY: i64 = MILLIS_PER_HOUR * 24;
const SECONDS_PER_MINUTE: i64 = 60;
const MINUTES_PER_HOUR: i64 = 60;
const MINUTES_PER_DAY: i64 = MINUTES_PER_HOUR * 24;
const MINUTES_PER_MONTH: i64 = MINUTES_PER_DAY * 30;
const MINUTES_PER_YEAR: i64 = MINUTES_PER_DAY * 365;
const YEARS_PER_GREGORIAN_CYCLE: i64 = 400;
const DAYS_PER_GREGORIAN_CYCLE: i64 = 146_097;
const CIVIL_DAY_AT_UNIX_EPOCH: i64 = 719_468;

pub fn format_duration(milliseconds: i64, coarse: bool) -> String {
    format_duration_with_precision((milliseconds.max(0) / MILLIS_PER_SECOND) as u64, coarse)
}

pub fn format_duration_seconds(seconds: u64) -> String {
    format_duration_with_precision(seconds, false)
}

fn format_duration_with_precision(seconds: u64, coarse: bool) -> String {
    let minutes = seconds / SECONDS_PER_MINUTE as u64;
    let hours = minutes / MINUTES_PER_HOUR as u64;
    let remaining_minutes = minutes % MINUTES_PER_HOUR as u64;
    let remaining_seconds = seconds % SECONDS_PER_MINUTE as u64;
    match (hours, remaining_minutes, remaining_seconds) {
        (0, 0, seconds) => format!("{seconds}s"),
        (0, minutes, seconds) if !coarse && seconds != 0 => format!("{minutes}min {seconds}s"),
        (0, minutes, _) => format!("{minutes}min"),
        (hours, 0, _) => format!("{hours}h"),
        (hours, minutes, _) => format!("{hours}h {minutes}min"),
    }
}

pub fn format_relative(iso: &str, locale: &str, now_ms: i64) -> String {
    let Some(target_ms) = parse_iso_ms(iso) else {
        return String::new();
    };
    let mut relative_count = (target_ms - now_ms) as f64 / MILLIS_PER_MINUTE as f64;
    if relative_count.abs() < 1.0 {
        return pick(locale, "agora", "now").into();
    }
    let units: [(&str, f64); 5] = [
        ("minute", 60.0),
        ("hour", 24.0),
        ("day", 30.0),
        ("month", 12.0),
        ("year", f64::INFINITY),
    ];
    for (unit, limit) in units {
        let rounded = relative_count.round();
        if rounded.abs() < limit {
            return format_relative_unit(rounded as i64, unit, locale);
        }
        relative_count /= limit;
    }
    String::new()
}

fn format_relative_unit(count: i64, unit: &str, locale: &str) -> String {
    match (unit, count) {
        ("day", -1) => pick(locale, "ontem", "yesterday").into(),
        ("day", -2) if locale != "en" => pick(locale, "anteontem", "the day before yesterday").into(),
        ("day", 1) => pick(locale, "amanhã", "tomorrow").into(),
        ("month", -1) => pick(locale, "mês passado", "last month").into(),
        ("month", 1) => pick(locale, "próximo mês", "next month").into(),
        ("year", -1) => pick(locale, "ano passado", "last year").into(),
        ("year", 1) => pick(locale, "próximo ano", "next year").into(),
        _ => format_relative_quantity(count, unit, locale),
    }
}

fn format_relative_quantity(count: i64, unit: &str, locale: &str) -> String {
    let magnitude = count.unsigned_abs();
    let label = match (unit, magnitude) {
        ("minute", 1) => pick(locale, "minuto", "minute"),
        ("minute", _) => pick(locale, "minutos", "minutes"),
        ("hour", 1) => pick(locale, "hora", "hour"),
        ("hour", _) => pick(locale, "horas", "hours"),
        ("day", 1) => pick(locale, "dia", "day"),
        ("day", _) => pick(locale, "dias", "days"),
        ("month", 1) => pick(locale, "mês", "month"),
        ("month", _) => pick(locale, "meses", "months"),
        ("year", 1) => pick(locale, "ano", "year"),
        ("year", _) => pick(locale, "anos", "years"),
        _ => return String::new(),
    };
    match (locale, count < 0) {
        ("pt", true) => format!("há {magnitude} {label}"),
        ("pt", false) => format!("em {magnitude} {label}"),
        ("es", true) => format!("hace {magnitude} {label}"),
        ("es", false) => format!("dentro de {magnitude} {label}"),
        ("de", true) => format!("vor {magnitude} {label}"),
        ("de", false) => format!("in {magnitude} {label}"),
        ("fr", true) => format!("il y a {magnitude} {label}"),
        ("fr", false) => format!("dans {magnitude} {label}"),
        (_, true) => format!("{magnitude} {label} ago"),
        (_, false) => format!("in {magnitude} {label}"),
    }
}

pub fn format_past_age(seconds: i64, locale: &str) -> String {
    let minutes = seconds.max(0) / SECONDS_PER_MINUTE;
    if minutes < 1 {
        return pick(locale, "agora", "now").into();
    }
    let (count, unit) = match minutes {
        minutes if minutes < MINUTES_PER_HOUR => (minutes, ("minuto", "minutos", "minute", "minutes")),
        minutes if minutes < MINUTES_PER_DAY => (minutes / MINUTES_PER_HOUR, ("hora", "horas", "hour", "hours")),
        minutes if minutes < MINUTES_PER_MONTH => (minutes / MINUTES_PER_DAY, ("dia", "dias", "day", "days")),
        minutes if minutes < MINUTES_PER_YEAR => (minutes / MINUTES_PER_MONTH, ("mês", "meses", "month", "months")),
        minutes => (minutes / MINUTES_PER_YEAR, ("ano", "anos", "year", "years")),
    };
    if count == 1 && unit.2 == "day" {
        return pick(locale, "ontem", "yesterday").into();
    }
    if matches!(locale, "es" | "fr" | "de") {
        return format_relative_unit(-count, unit.2, locale);
    }
    match (locale, count == 1) {
        ("pt", one) => format!("há {count} {}", if one { unit.0 } else { unit.1 }),
        (_, one) => format!("{count} {} ago", if one { unit.2 } else { unit.3 }),
    }
}

pub(crate) fn abbreviate_home(path: &str) -> String {
    abbreviate_home_under(path, &std::env::var("HOME").unwrap_or_default())
}

pub(crate) fn abbreviate_home_under(path: &str, home: &str) -> String {
    abbreviate_home_suffix(path, home, |suffix| suffix.is_empty() || suffix.starts_with('/'))
}

fn abbreviate_home_suffix(path: &str, home: &str, accepts_suffix: impl FnOnce(&str) -> bool) -> String {
    match path.strip_prefix(home) {
        Some(suffix) if !home.is_empty() && accepts_suffix(suffix) => format!("~{suffix}"),
        _ => path.to_owned(),
    }
}

pub fn abbreviate_home_descendant(path: &str) -> String {
    abbreviate_home_suffix(path, &std::env::var("HOME").unwrap_or_default(), |suffix| suffix.starts_with(['/', '\\']))
}

pub fn basename(path: &str) -> &str {
    path.trim_end_matches('/').rsplit('/').next().unwrap_or(path)
}

pub fn dirname(path: &str) -> &str {
    path.trim_end_matches('/').rsplit_once('/').map_or("", |(folder, _)| folder)
}

#[cfg(test)]
mod tests;
