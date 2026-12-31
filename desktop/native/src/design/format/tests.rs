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
    for (path, name, directory) in
        [("", "", ""), ("/", "", ""), ("/x", "x", ""), ("src/x/", "x", "src"), (r"src\x", r"src\x", "")]
    {
        assert_eq!((basename(path), dirname(path)), (name, directory));
    }
}
