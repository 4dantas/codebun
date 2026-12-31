use crate::design::format::CompactSuffix;
fn format_grouped_number(value: f64, locale: &str, min_decimals: usize, max_decimals: usize) -> String {
    let (group_separator, decimal_separator) = crate::design::format::separators(locale);
    let scale = 10f64.powi(max_decimals as i32);
    let rounded_magnitude = (value.abs() * scale).round() / scale;
    let text = format!("{rounded_magnitude:.max_decimals$}");
    let (whole, fraction) = text.split_once('.').unwrap_or((&text, ""));
    let mut grouped = String::from(if value < 0. { "-" } else { "" });
    for (index, digit) in whole.chars().enumerate() {
        if index > 0 && (whole.len() - index) % 3 == 0 {
            grouped.push(group_separator);
        }
        grouped.push(digit);
    }
    let decimal_count = fraction.trim_end_matches('0').len().max(min_decimals);
    if decimal_count > 0 {
        grouped.push(decimal_separator);
        grouped.push_str(&fraction[..decimal_count]);
    }
    grouped
}

pub fn compact_through_trillions(value: f64, locale: &str) -> String {
    use crate::design::format::{COMPACT_UNIT_PROMOTION_THRESHOLD, compact_unit, format_compact_suffix};

    if !value.is_finite() || value == 0. {
        return "0".into();
    }
    if value.abs() < 1000. {
        return format_grouped_number(value, locale, 0, 0);
    }
    let (scale, english, portuguese) = compact_unit(value.abs(), COMPACT_UNIT_PROMOTION_THRESHOLD, true)
        .unwrap_or((1000., "K", "mil"));
    let scaled = format_grouped_number(value / scale, locale, 0, 1);
    format_compact_suffix(&scaled, locale, CompactSuffix { english, portuguese, portuguese_space: '\u{a0}' })
}

pub fn format_integer(value: f64, locale: &str) -> String {
    if value.is_finite() { format_grouped_number(value, locale, 0, 0) } else { "0".into() }
}

pub fn usd_with_adaptive_precision(value: f64, locale: &str) -> String {
    let value = if value.is_finite() && value > 0. { value } else { 0. };
    let digits = if value > 0. && value < 0.01 { 4 } else { 2 };
    if matches!(locale, "es" | "fr" | "de") {
        return crate::design::format::usd(value, locale, digits);
    }
    let amount = format_grouped_number(value, locale, digits, digits);
    if locale == "pt" { format!("US$\u{a0}{amount}").replace('\u{a0}', " ") } else { format!("${amount}") }
}

pub fn format_percent(percentage_0_to_100: f64) -> String {
    if !percentage_0_to_100.is_finite() || percentage_0_to_100 <= 0. {
        "0%".into()
    } else if percentage_0_to_100 < 1. {
        "<1%".into()
    } else {
        format!("{}%", percentage_0_to_100.round())
    }
}

pub fn format_rounded_duration(milliseconds: f64) -> String {
    if !milliseconds.is_finite() || milliseconds <= 0. {
        return "—".into();
    }
    let seconds = (milliseconds / 1000.).round() as u64;
    if seconds < 60 {
        return format!("{}s", seconds.max(1));
    }
    let (minutes, remaining_seconds) = (seconds / 60, seconds % 60);
    if minutes < 60 {
        return if remaining_seconds > 0 { format!("{minutes}m {remaining_seconds}s") } else { format!("{minutes}m") };
    }
    let (hours, minutes) = (minutes / 60, minutes % 60);
    if minutes > 0 { format!("{hours}h {minutes}m") } else { format!("{hours}h") }
}

pub fn format_short_day(day: &str, locale: &str) -> String {
    let mut month_and_day = day.get(..10).unwrap_or_default().split('-').skip(1);
    match (month_and_day.next(), month_and_day.next()) {
        (Some(month), Some(date)) if locale == "de" => format!("{date}.{month}."),
        (Some(month), Some(date)) if locale != "en" => format!("{date}/{month}"),
        (Some(month), Some(date)) => format!("{month}/{date}"),
        _ => String::new(),
    }
}
