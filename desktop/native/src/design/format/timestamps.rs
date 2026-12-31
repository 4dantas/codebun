use super::*;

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

pub(super) fn parse_iso_clock(rest: &str) -> Option<(i64, &str)> {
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
            (millis, cursor) = parse_milliseconds(rest, cursor + 1)?;
        }
    }

    let clock_ms = hour * MILLIS_PER_HOUR + minute * MILLIS_PER_MINUTE + second * MILLIS_PER_SECOND + millis;
    Some((clock_ms, rest.get(cursor..)?.trim()))
}

fn parse_milliseconds(rest: &str, mut cursor: usize) -> Option<(i64, usize)> {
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
    Some((fraction_millis, cursor))
}

pub(super) fn parse_iso_offset(zone: &str) -> Option<i64> {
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

pub(super) fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let month_number = i64::from(month);
    let day_of_month = i64::from(day);
    let shifted_year = year - i64::from(month_number <= 2);
    let era =
        if shifted_year >= 0 { shifted_year } else { shifted_year - (YEARS_PER_GREGORIAN_CYCLE - 1) } / YEARS_PER_GREGORIAN_CYCLE;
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
