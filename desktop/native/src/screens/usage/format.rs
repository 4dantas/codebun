use serde_json::Value;

use crate::design::format::number;

pub fn date_time(iso: &str, locale: &str) -> String {
    match chrono::DateTime::parse_from_rfc3339(iso) {
        Ok(date) => date_time_in(&date.with_timezone(&chrono::Local).naive_local(), locale),
        Err(_) => String::new(),
    }
}

fn date_time_in(date: &chrono::NaiveDateTime, locale: &str) -> String {
    use chrono::{Datelike as _, Timelike as _};
    let (year, month, day) = (date.year(), date.month0() as usize, date.day());
    let (hour, minute) = (date.hour(), date.minute());
    if locale == "pt" {
        let name = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"][month];
        format!("{day} de {name}. de {year}, {hour:02}:{minute:02}")
    } else {
        let name = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month];
        let meridiem = if hour < 12 { "AM" } else { "PM" };
        format!("{name} {day}, {year}, {}:{minute:02} {meridiem}", (hour + 11) % 12 + 1)
    }
}

fn finite(value: &Value) -> Option<f64> {
    value.as_f64().filter(|value| value.is_finite())
}

pub fn used_percent(window: &Value) -> Option<f64> {
    if let Some(used) = finite(&window["usedPercent"]) {
        return (0. ..=FULL_PERCENT).contains(&used).then_some(used);
    }
    let (remaining, limit) = (finite(&window["remaining"])?, finite(&window["limit"])?);
    (limit > 0. && remaining >= 0. && remaining <= limit).then(|| FULL_PERCENT - remaining / limit * FULL_PERCENT)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Pressure {
    Ok,
    Warning,
    Error,
}

const WARNING_USAGE_PERCENT: f64 = 70.;
const CRITICAL_USAGE_PERCENT: f64 = 90.;
const MIN_DISPLAYED_PERCENT: f64 = 0.1;
const MAX_DISPLAYED_BELOW_FULL_PERCENT: f64 = 99.9;
const FULL_PERCENT: f64 = 100.;

pub fn pressure(used: f64) -> Pressure {
    if used >= CRITICAL_USAGE_PERCENT {
        Pressure::Error
    } else if used >= WARNING_USAGE_PERCENT {
        Pressure::Warning
    } else {
        Pressure::Ok
    }
}

pub fn percent(value: f64, locale: &str) -> String {
    if value > 0. && value < MIN_DISPLAYED_PERCENT {
        format!("<{}", number(MIN_DISPLAYED_PERCENT, locale, 0, 1))
    } else if value > MAX_DISPLAYED_BELOW_FULL_PERCENT && value < FULL_PERCENT {
        format!(">{}", number(MAX_DISPLAYED_BELOW_FULL_PERCENT, locale, 0, 1))
    } else {
        number(value, locale, 0, 1)
    }
}

pub struct UsageRow<'a> {
    pub id: &'a str,
    pub engine: Option<&'a str>,
    pub usage: &'a Value,
}

pub fn sum_usage(rows: &[UsageRow], key: &str) -> (Option<f64>, bool) {
    let mut sessions = std::collections::HashMap::<String, Option<f64>>::new();
    for row in rows {
        let id = match row.usage["nativeId"].as_str() {
            Some(native_id) => format!("{:?}\0{native_id}", row.usage["engine"].as_str().or(row.engine)),
            None => row.id.to_owned(),
        };
        let session_maximum = sessions.entry(id).or_default();
        if let Some(value) = finite(&row.usage[key]) {
            *session_maximum = Some(session_maximum.map_or(value, |previous| previous.max(value)));
        }
    }
    let values: Vec<f64> = sessions.values().filter_map(|value| *value).collect();
    let total = (!values.is_empty()).then(|| values.iter().sum());
    (total, values.len() < sessions.len())
}

#[cfg(test)]
mod tests {
    use super::{Pressure, UsageRow, date_time_in, percent, pressure, sum_usage, used_percent};
    use serde_json::json;

    #[test]
    fn date_and_time_follow_the_locale() {
        let date = chrono::NaiveDate::from_ymd_opt(2026, 11, 10).unwrap().and_hms_opt(14, 2, 0).unwrap();
        assert_eq!(date_time_in(&date, "pt"), "10 de nov. de 2026, 14:02");
        assert_eq!(date_time_in(&date, "en"), "Nov 10, 2026, 2:02 PM");
    }

    #[test]
    fn windows_stay_unknown_rather_than_invented() {
        assert_eq!(used_percent(&json!({"usedPercent": 38})), Some(38.));
        assert_eq!(used_percent(&json!({"usedPercent": 130})), None);
        assert_eq!(used_percent(&json!({"remaining": 25, "limit": 100})), Some(75.));
        assert_eq!(used_percent(&json!({"remaining": 25})), None);
        assert_eq!(percent(0.04, "en"), "<0.1");
        assert_eq!(percent(99.95, "pt"), ">99,9");
        assert_eq!(percent(61., "en"), "61");
        assert_eq!((pressure(69.), pressure(70.), pressure(90.)), (Pressure::Ok, Pressure::Warning, Pressure::Error));
    }

    #[test]
    fn a_replayed_native_session_counts_once_and_gaps_are_flagged() {
        let (first_recording, later_recording, missing_cost) = (json!({"nativeId": "n", "costUsd": 1.0}), json!({"nativeId": "n", "costUsd": 3.0}), json!({}));
        let rows = [
            UsageRow { id: "a", engine: Some("codex"), usage: &first_recording },
            UsageRow { id: "b", engine: Some("codex"), usage: &later_recording },
            UsageRow { id: "c", engine: None, usage: &missing_cost },
        ];
        assert_eq!(sum_usage(&rows, "costUsd"), (Some(3.0), true));
        assert_eq!(sum_usage(&rows[2..], "costUsd"), (None, true));
    }
}
