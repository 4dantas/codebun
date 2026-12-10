pub fn pick(locale: &str, portuguese: &'static str, english: &'static str) -> &'static str {
    if locale == "pt" { portuguese } else { english }
}
