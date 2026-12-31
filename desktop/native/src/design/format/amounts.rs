use super::*;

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

pub fn compact(value: f64, locale: &str) -> String {
    match compact_unit(value.abs(), 1., false) {
        Some((scale, english, portuguese)) => {
            let scaled = number(value / scale, locale, 0, 1);
            format_compact_suffix(&scaled, locale, CompactSuffix { english, portuguese, portuguese_space: '\u{a0}' })
        }
        None => number(value, locale, 0, 1),
    }
}

pub fn compact_unit(
    magnitude: f64,
    promotion_threshold: f64,
    includes_trillions: bool,
) -> Option<(f64, &'static str, &'static str)> {
    let units = if includes_trillions { &COMPACT_UNITS[..] } else { &COMPACT_UNITS[1..] };
    units.iter().copied().find(|(scale, ..)| magnitude >= scale * promotion_threshold)
}

pub fn format_compact_suffix(
    scaled: &str,
    locale: &str,
    CompactSuffix { english, portuguese, portuguese_space }: CompactSuffix<'_>,
) -> String {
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
        format_compact_suffix(
            &decimal_tenth(value / 1e3, locale),
            locale,
            CompactSuffix { english: "K", portuguese: "mil", portuguese_space: ' ' },
        )
    } else {
        format_compact_suffix(
            &decimal_tenth(value / 1e6, locale),
            locale,
            CompactSuffix { english: "M", portuguese: "mi", portuguese_space: ' ' },
        )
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
