mod execution;
mod editor;
mod screens;
mod secrets;
mod workspace;

fn lookup(english: &str) -> Option<(&'static str, &'static str, &'static str)> {
    execution::lookup(english).or_else(|| workspace::lookup(english)).or_else(|| screens::lookup(english)).or_else(|| editor::lookup(english)).or_else(|| secrets::lookup(english))
}

pub const LANGUAGES: [(&str, &str); 5] = [
    ("pt", "Português"),
    ("en", "English"),
    ("es", "Español"),
    ("fr", "Français"),
    ("de", "Deutsch"),
];

pub fn detect_locale(tag: &str) -> &'static str {
    let language = tag.trim().split(['-', '_', '.', '@']).next().unwrap_or_default();
    LANGUAGES.iter().find(|(code, _)| code.eq_ignore_ascii_case(language))
        .map_or("en", |(code, _)| *code)
}

pub fn pick(locale: &str, portuguese: &'static str, english: &'static str) -> &'static str {
    match locale {
        "pt" => portuguese,
        "es" => lookup(english).map_or(english, |words| words.0),
        "fr" => lookup(english).map_or(english, |words| words.1),
        "de" => lookup(english).map_or(english, |words| words.2),
        _ => english,
    }
}

pub(crate) fn effort_label<'a>(effort: &'a str, locale: &str) -> &'a str {
    if locale == "en" { return effort; }
    match effort {
        "minimal" => pick(locale, "Mínimo", "Minimal"),
        "low" => pick(locale, "Baixo", "Low"),
        "medium" => pick(locale, "Médio", "Medium"),
        "high" => pick(locale, "Alto", "High"),
        "xhigh" => pick(locale, "Muito alto", "Very high"),
        "max" => pick(locale, "Máximo", "Maximum"),
        _ => effort,
    }
}

#[cfg(test)]
mod effort_tests {
    use super::{effort_label, pick};

    #[test]
    fn localized_labels_use_english_when_an_entry_is_unknown() {
        assert_eq!(pick("es", "Idioma da interface", "Interface language"), "Idioma de la interfaz");
        assert_eq!(pick("fr", "Idioma da interface", "Interface language"), "Langue de l’interface");
        assert_eq!(pick("de", "Idioma da interface", "Interface language"), "Sprache der Oberfläche");
        assert_eq!(pick("fr", "Teste", "Missing translation"), "Missing translation");
        assert_eq!(pick("it", "Teste", "Test"), "Test");
        assert_eq!(effort_label("high", "es"), "Alto");
        assert_eq!(effort_label("high", "fr"), "Élevé");
    }

    #[test]
    fn configured_efforts_keep_their_identifier_when_the_label_is_localized() {
        assert_eq!(effort_label("medium", "pt"), "Médio");
        assert_eq!(effort_label("medium", "en"), "medium");
        assert_eq!(effort_label("custom", "pt"), "custom");
    }
}
