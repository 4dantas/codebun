pub fn pick(locale: &str, portuguese: &'static str, english: &'static str) -> &'static str {
    if locale == "pt" { portuguese } else { english }
}

pub(crate) fn effort_label<'a>(effort: &'a str, locale: &str) -> &'a str {
    if locale != "pt" {
        return effort;
    }
    match effort {
        "minimal" => "Mínimo",
        "low" => "Baixo",
        "medium" => "Médio",
        "high" => "Alto",
        "xhigh" => "Muito alto",
        "max" => "Máximo",
        _ => effort,
    }
}

#[cfg(test)]
mod effort_tests {
    use super::effort_label;

    #[test]
    fn configured_efforts_keep_their_identifier_when_the_label_is_localized() {
        assert_eq!(effort_label("medium", "pt"), "Médio");
        assert_eq!(effort_label("medium", "en"), "medium");
        assert_eq!(effort_label("custom", "pt"), "custom");
    }
}
