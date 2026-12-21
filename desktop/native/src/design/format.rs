use super::i18n::pick;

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
        let name = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"][month];
        format!("{day} de {name}. de {year}, {hour:02}:{minute:02}")
    } else {
        let name = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month];
        let meridiem = if hour < 12 { "AM" } else { "PM" };
        format!("{name} {day}, {year}, {}:{minute:02} {meridiem}", (hour + 11) % 12 + 1)
    }
}

pub fn separators(locale: &str) -> (char, char) {
    match locale {
        "pt" | "es" | "de" => ('.', ','),
        "fr" => ('\u{202f}', ','),
        _ => (',', '.'),
    }
}

pub fn number(value: f64, locale: &str, min_fraction_digits: usize, max_fraction_digits: usize) -> String {
    let (group_separator, decimal_separator) = separators(locale);
    let fixed = format!("{:.*}", max_fraction_digits, value.abs());
    let (integer_digits, fraction_digits) = fixed.split_once('.').unwrap_or((&fixed, ""));
    let mut fraction_digits = fraction_digits.to_owned();
    while fraction_digits.len() > min_fraction_digits && fraction_digits.ends_with('0') {
        fraction_digits.pop();
    }
    let mut formatted_number = String::new();
    if value < 0. && fixed.bytes().any(|digit| (b'1'..=b'9').contains(&digit)) {
        formatted_number.push('-');
    }
    for (index, digit) in integer_digits.chars().enumerate() {
        if index > 0 && (integer_digits.len() - index) % 3 == 0 {
            formatted_number.push(group_separator);
        }
        formatted_number.push(digit);
    }
    if !fraction_digits.is_empty() {
        formatted_number.push(decimal_separator);
        formatted_number.push_str(&fraction_digits);
    }
    formatted_number
}

pub fn usd(value: f64, locale: &str, max_fraction_digits: usize) -> String {
    let amount = number(value, locale, 2, max_fraction_digits);
    match locale {
        "pt" => format!("US$\u{a0}{amount}"),
        "es" | "de" => format!("{amount}\u{a0}US$"),
        "fr" => format!("{amount}\u{a0}$US"),
        _ => format!("${amount}"),
    }
}

const COMPACT_UNITS: [(f64, &str, &str); 4] = [
    (1e12, "T", "tri"),
    (1e9, "B", "bi"),
    (1e6, "M", "mi"),
    (1e3, "K", "mil"),
];
pub const COMPACT_UNIT_PROMOTION_THRESHOLD: f64 = 0.999_95;

pub fn compact(value: f64, locale: &str) -> String {
    match compact_unit(value.abs(), 1., false) {
        Some((scale, english, portuguese)) => {
            let scaled = number(value / scale, locale, 0, 1);
            format_compact_suffix(&scaled, locale, english, portuguese, '\u{a0}')
        }
        None => number(value, locale, 0, 1),
    }
}

pub fn compact_unit(magnitude: f64, promotion_threshold: f64, includes_trillions: bool) -> Option<(f64, &'static str, &'static str)> {
    let units = if includes_trillions { &COMPACT_UNITS[..] } else { &COMPACT_UNITS[1..] };
    units.iter().copied().find(|(scale, ..)| magnitude >= scale * promotion_threshold)
}

pub fn format_compact_suffix(scaled: &str, locale: &str, english: &str, portuguese: &str, portuguese_space: char) -> String {
    let suffix = match (locale, english) {
        ("pt", _) => portuguese,
        ("es", "K") => "mil",
        ("es", "B") => "mil M",
        ("es", "T") => "B",
        ("de", "K") => "Tsd.",
        ("de", "M") => "Mio.",
        ("de", "B") => "Mrd.",
        ("de", "T") => "Bio.",
        ("fr", "K") => "k",
        ("fr", "B") => "Md",
        ("fr", "T") => "Bn",
        ("es" | "fr", _) => english,
        _ => return format!("{scaled}{english}"),
    };
    format!("{scaled}{portuguese_space}{suffix}")
}

pub fn compact_through_millions(value: u64, locale: &str) -> String {
    let value = value as f64;
    if value < 1000. {
        format!("{value}")
    } else if value < 999_950. {
        format_compact_suffix(&decimal_tenth(value / 1e3, locale), locale, "K", "mil", ' ')
    } else {
        format_compact_suffix(&decimal_tenth(value / 1e6, locale), locale, "M", "mi", ' ')
    }
}

pub fn usd_without_grouping(value: f64, locale: &str) -> String {
    let amount = format!("{value:.2}").replace('.', ",");
    match locale {
        "pt" => format!("US$ {amount}"),
        "es" | "de" => format!("{amount} US$"),
        "fr" => format!("{amount} $US"),
        _ => format!("${value:.2}"),
    }
}

const DECIMAL_BYTE_UNIT_DIGITS: u32 = 3;
const BYTE_UNITS: [&str; 4] = ["byte", "kB", "MB", "GB"];

pub fn bytes(value: f64, locale: &str) -> String {
    let index = ((value.max(1.).log10() / DECIMAL_BYTE_UNIT_DIGITS as f64).floor() as usize).min(BYTE_UNITS.len() - 1);
    let unit = BYTE_UNITS[index];
    format!("{} {unit}", number(value / 1000f64.powi(index as i32), locale, 0, 1))
}

pub fn bytes_from_integer(value: u64, locale: &str) -> String {
    let index = ((value.max(1).ilog10() / DECIMAL_BYTE_UNIT_DIGITS) as usize).min(BYTE_UNITS.len() - 1);
    let unit = BYTE_UNITS[index];
    format!("{} {unit}", decimal_tenth(value as f64 / 1000f64.powi(index as i32), locale))
}

pub fn decimal_tenth(value: f64, locale: &str) -> String {
    let text = format!("{value:.1}");
    let text = text.strip_suffix(".0").unwrap_or(&text);
    if separators(locale).1 == ',' { text.replace('.', ",") } else { text.to_owned() }
}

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
        ("day", -1) => return pick(locale, "ontem", "yesterday").into(),
        ("day", -2) if locale != "en" => return pick(locale, "anteontem", "the day before yesterday").into(),
        ("day", 1) => return pick(locale, "amanhã", "tomorrow").into(),
        ("month", -1) => return pick(locale, "mês passado", "last month").into(),
        ("month", 1) => return pick(locale, "próximo mês", "next month").into(),
        ("year", -1) => return pick(locale, "ano passado", "last year").into(),
        ("year", 1) => return pick(locale, "próximo ano", "next year").into(),
        _ => (),
    }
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

pub fn parse_iso_ms(input: &str) -> Option<i64> {
    let trimmed = input.trim();
    if trimmed.len() < 16 {
        return None;
    }
    let bytes = trimmed.as_bytes();
    if bytes.get(4) != Some(&b'-') || bytes.get(7) != Some(&b'-') {
        return None;
    }
    let sep = *bytes.get(10)?;
    if sep != b'T' && sep != b't' && sep != b' ' {
        return None;
    }
    let year: i64 = trimmed.get(0..4)?.parse().ok()?;
    let month: u32 = trimmed.get(5..7)?.parse().ok()?;
    let day: u32 = trimmed.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let (time_ms, zone) = parse_iso_clock(trimmed.get(11..)?)?;
    let offset_ms = parse_iso_offset(zone)?;

    let days = days_from_civil(year, month, day);
    let total_ms = days * MILLIS_PER_DAY + time_ms;
    Some(total_ms - offset_ms)
}

fn parse_iso_clock(rest: &str) -> Option<(i64, &str)> {
    if rest.len() < 5 || rest.as_bytes().get(2) != Some(&b':') {
        return None;
    }
    let hour: i64 = rest.get(0..2)?.parse().ok()?;
    let minute: i64 = rest.get(3..5)?.parse().ok()?;
    if !(0..=23).contains(&hour) || !(0..=59).contains(&minute) {
        return None;
    }

    let mut cursor = 5;
    let mut second: i64 = 0;
    let mut millis: i64 = 0;

    if rest.as_bytes().get(cursor) == Some(&b':') {
        second = rest.get(cursor + 1..cursor + 3)?.parse().ok()?;
        if !(0..=60).contains(&second) {
            return None;
        }
        cursor += 3;
        if rest.as_bytes().get(cursor) == Some(&b'.') {
            cursor += 1;
            let fraction_start = cursor;
            while rest.as_bytes().get(cursor).is_some_and(u8::is_ascii_digit) {
                cursor += 1;
            }
            let fraction = &rest[fraction_start..cursor];
            if fraction.is_empty() {
                return None;
            }
            let mut fraction_millis: i64 = 0;
            for decimal_place in 0..3 {
                fraction_millis *= 10;
                if let Some(&digit) = fraction.as_bytes().get(decimal_place) {
                    fraction_millis += i64::from(digit - b'0');
                }
            }
            millis = fraction_millis;
        }
    }

    let clock_ms = hour * MILLIS_PER_HOUR + minute * MILLIS_PER_MINUTE + second * MILLIS_PER_SECOND + millis;
    Some((clock_ms, rest.get(cursor..)?.trim()))
}

fn parse_iso_offset(zone: &str) -> Option<i64> {
    if zone.is_empty() || zone.eq_ignore_ascii_case("Z") {
        return Some(0);
    }
    let sign: i64 = match zone.as_bytes().first()? {
        b'+' => 1,
        b'-' => -1,
        _ => return None,
    };
    let zone_digits = zone.get(1..)?;
    let (zone_hours, zone_minutes): (i64, i64) = if let Some((hours, minutes)) = zone_digits.split_once(':') {
        (hours.parse().ok()?, minutes.parse().ok()?)
    } else if zone_digits.len() == 4 {
        (zone_digits.get(0..2)?.parse().ok()?, zone_digits.get(2..4)?.parse().ok()?)
    } else if zone_digits.len() == 2 {
        (zone_digits.parse().ok()?, 0)
    } else {
        return None;
    };
    Some(sign * (zone_hours * MILLIS_PER_HOUR + zone_minutes * MILLIS_PER_MINUTE))
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let month_number = i64::from(month);
    let day_of_month = i64::from(day);
    let shifted_year = year - i64::from(month_number <= 2);
    let era = if shifted_year >= 0 { shifted_year } else { shifted_year - (YEARS_PER_GREGORIAN_CYCLE - 1) } / YEARS_PER_GREGORIAN_CYCLE;
    let year_of_cycle = shifted_year - era * YEARS_PER_GREGORIAN_CYCLE;
    let day_of_year = (153 * (month_number + if month_number > 2 { -3 } else { 9 }) + 2) / 5 + day_of_month - 1;
    let day_of_cycle = year_of_cycle * 365 + year_of_cycle / 4 - year_of_cycle / 100 + day_of_year;
    era * DAYS_PER_GREGORIAN_CYCLE + day_of_cycle - CIVIL_DAY_AT_UNIX_EPOCH
}

pub fn format_iso_utc(epoch_ms: i64) -> String {
    let days = epoch_ms.div_euclid(MILLIS_PER_DAY);
    let millis_since_midnight = epoch_ms.rem_euclid(MILLIS_PER_DAY);
    let hour = millis_since_midnight / MILLIS_PER_HOUR;
    let minute = (millis_since_midnight % MILLIS_PER_HOUR) / MILLIS_PER_MINUTE;
    let second = (millis_since_midnight % MILLIS_PER_MINUTE) / MILLIS_PER_SECOND;
    let millis = millis_since_midnight % MILLIS_PER_SECOND;

    let shifted_days = days + CIVIL_DAY_AT_UNIX_EPOCH;
    let era = if shifted_days >= 0 { shifted_days } else { shifted_days - 146_096 } / DAYS_PER_GREGORIAN_CYCLE;
    let day_of_cycle = shifted_days - era * DAYS_PER_GREGORIAN_CYCLE;
    let year_of_cycle = (day_of_cycle - day_of_cycle / 1_460 + day_of_cycle / 36_524 - day_of_cycle / 146_096) / 365;
    let shifted_year = year_of_cycle + era * YEARS_PER_GREGORIAN_CYCLE;
    let day_of_year = day_of_cycle - (365 * year_of_cycle + year_of_cycle / 4 - year_of_cycle / 100);
    let month_from_march = (5 * day_of_year + 2) / 153;
    let day_of_month = day_of_year - (153 * month_from_march + 2) / 5 + 1;
    let month_number = if month_from_march < 10 { month_from_march + 3 } else { month_from_march - 9 };
    let year = shifted_year + i64::from(month_number <= 2);

    format!("{year:04}-{month_number:02}-{day_of_month:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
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
mod tests {
    #[test]
    fn formats_german_dates_numbers_and_elapsed_time() {
        let date = chrono::NaiveDate::from_ymd_opt(2026, 3, 9).unwrap().and_hms_opt(15, 4, 0).unwrap();
        assert_eq!(date_time_in(&date, "de"), "09.03.2026, 15:04");
        assert_eq!(usd(1234.5, "de", 2), "1.234,50\u{a0}US$");
        assert_eq!(compact(1_500_000_000., "de"), "1,5\u{a0}Mrd.");
        assert_eq!(format_past_age(120, "de"), "vor 2 Minuten");
        assert_eq!(format_relative_unit(-3, "day", "de"), "vor 3 Tagen");
        assert_eq!(format_relative_unit(2, "year", "de"), "in 2 Jahren");
    }

    #[test]
    fn formats_spanish_and_french_amounts_and_elapsed_time() {
        assert_eq!(super::number(12345.6, "es", 0, 1), "12.345,6");
        assert_eq!(super::number(12345.6, "fr", 0, 1), "12\u{202f}345,6");
        assert_eq!(super::format_past_age(120, "es"), "hace 2 minutos");
        assert_eq!(super::format_past_age(3600, "fr"), "il y a 1 heure");
        assert_eq!(super::format_relative_unit(-1, "day", "es"), "ayer");
        assert_eq!(super::format_relative_unit(1, "month", "fr"), "le mois prochain");
    }

    use super::*;

    #[test]
    fn localized_numbers_keep_their_thresholds_and_spaces() {
        for (tokens, locale, expected) in [
            (950., "en", "950"),
            (999.95, "en", "1,000"),
            (1_000., "en", "1K"),
            (48_210., "en", "48.2K"),
            (48_210., "pt", "48,2\u{a0}mil"),
            (999_999., "en", "1,000K"),
            (1_000_000., "pt", "1\u{a0}mi"),
            (-1_000_000_000., "en", "-1B"),
        ] {
            assert_eq!(compact(tokens, locale), expected);
        }
        for (amount, locale, expected) in [
            (0.94, "en", "$0.94"),
            (-0.00001, "en", "$0.00"),
            (1.23456, "pt", "US$\u{a0}1,2346"),
            (-1234.5, "pt", "US$\u{a0}-1.234,50"),
        ] {
            assert_eq!(usd(amount, locale, 4), expected);
        }
        assert_eq!(number(1234567.5, "pt", 0, 1), "1.234.567,5");
        assert_eq!(decimal_tenth(-0.01, "pt"), "-0");
        assert_eq!(decimal_tenth(1.25, "pt"), "1,2");
    }

    #[test]
    fn byte_units_and_grouping_keep_their_input_conventions() {
        for (size, locale, expected) in [
            (0, "en", "0 byte"),
            (999, "en", "999 byte"),
            (1000, "en", "1 kB"),
            (999_999, "en", "1,000 kB"),
            (1_500_000, "pt", "1,5 MB"),
            (1_000_000_000, "en", "1 GB"),
        ] {
            assert_eq!(bytes(size as f64, locale), expected);
            let ungrouped = if size == 999_999 { "1000 kB" } else { expected };
            assert_eq!(bytes_from_integer(size, locale), ungrouped);
        }
        assert_eq!(bytes(1.25, "en"), "1.2 byte");
        assert_eq!(bytes_from_integer(u64::MAX, "en"), "18446744073.7 GB");
    }

    #[test]
    fn durations_truncate_and_keep_each_precision() {
        for (milliseconds, precise, coarse) in [
            (-1, "0s", "0s"),
            (999, "0s", "0s"),
            (59_999, "59s", "59s"),
            (60_000, "1min", "1min"),
            (65_999, "1min 5s", "1min"),
            (3_599_999, "59min 59s", "59min"),
            (3_600_000, "1h", "1h"),
            (3_720_999, "1h 2min", "1h 2min"),
        ] {
            assert_eq!(format_duration(milliseconds, false), precise);
            assert_eq!(format_duration(milliseconds, true), coarse);
            assert_eq!(format_duration_seconds((milliseconds.max(0) / 1000) as u64), precise);
        }
        assert_eq!(format_duration_seconds(u64::MAX), "5124095576030431h");
    }

    #[test]
    fn past_age_truncates_and_relative_dates_round() {
        let epoch = "1970-01-01T00:00:00Z";
        for (seconds, locale, age, relative) in [
            (-60, "en", "now", "in 1 minute"),
            (59, "en", "now", "now"),
            (60, "pt", "há 1 minuto", "há 1 minuto"),
            (3570, "en", "59 minutes ago", "1 hour ago"),
            (86400, "pt", "ontem", "ontem"),
            (172800, "pt", "há 2 dias", "anteontem"),
            (2592000, "en", "1 month ago", "last month"),
        ] {
            assert_eq!(format_past_age(seconds, locale), age);
            assert_eq!(format_relative(epoch, locale, seconds * 1000), relative);
        }
        assert_eq!(format_relative("invalid", "en", 0), "");
        assert_eq!(format_iso_utc(parse_iso_ms("2026-01-01T01:00:00.125+01:00").unwrap()), "2026-01-01T00:00:00.125Z");
    }

    #[test]
    fn paths_preserve_root_and_separator_conventions() {
        for (path, home, abbreviated) in [
            ("/home/ana", "/home/ana", "~"),
            ("/home/ana/work", "/home/ana", "~/work"),
            ("/home/ana2", "/home/ana", "/home/ana2"),
            ("/home/ana", "", "/home/ana"),
        ] {
            assert_eq!(abbreviate_home_under(path, home), abbreviated);
        }
        for (path, name, directory) in [("", "", ""), ("/", "", ""), ("/x", "x", ""), ("src/x/", "x", "src"), (r"src\x", r"src\x", "")] {
            assert_eq!((basename(path), dirname(path)), (name, directory));
        }
    }
}
