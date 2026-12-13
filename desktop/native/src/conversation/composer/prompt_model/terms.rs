use super::{MAX_WORD_CHARS, MIN_OPAQUE_TOKEN_CHARS, SECRET_PREFIXES};

pub(super) fn is_unlearnable(word: &str) -> bool {
    word.chars().count() > MAX_WORD_CHARS || looks_secret(word)
}

pub(super) fn looks_secret(word: &str) -> bool {
    if word.contains("://") || word.contains('@') || word.contains('=') {
        return true;
    }
    let token = word.trim_matches(|character: char| !character.is_ascii_alphanumeric());
    if SECRET_PREFIXES.iter().any(|prefix| token.starts_with(prefix)) && token.len() > 12 {
        return true;
    }
    let is_opaque = token.chars().all(|character| character.is_ascii_alphanumeric() || "+/=_-".contains(character));
    let has_digit = token.chars().any(|character| character.is_ascii_digit());
    let has_letter = token.chars().any(|character| character.is_ascii_alphabetic());
    token.len() >= MIN_OPAQUE_TOKEN_CHARS && is_opaque && has_digit && has_letter
}

pub(crate) fn safe_line(line: &str) -> bool {
    const CREDENTIAL_LABELS: &[&str] = &["password:", "senha:", "token:", "bearer", "secret:", "authorization:", "api_key:", "key:"];
    !line.contains("PRIVATE KEY")
        && !line
            .split_whitespace()
            .any(|word| looks_secret(word) || CREDENTIAL_LABELS.contains(&word.to_ascii_lowercase().trim_matches(['"', '\''])))
}

#[derive(Clone, Copy, PartialEq, Default)]
pub(super) enum Language {
    Portuguese,
    English,
    #[default]
    Unknown,
}

impl Language {
    pub(super) fn detect(text: &str) -> Self {
        let mut balance = 0;
        for word in text.split_whitespace().take(super::MAX_WORDS_PER_MESSAGE) {
            match word.to_lowercase().as_str() {
                "o" | "os" | "as" | "uma" | "e" | "de" | "do" | "da" | "que" | "eu" | "você" | "para" | "com" | "como" | "por"
                | "quero" | "no" | "na" => balance += 1,
                "the" | "and" | "of" | "an" | "that" | "i" | "you" | "to" | "for" | "with" | "how" | "by" | "want" | "in" | "on"
                | "please" | "can" => balance -= 1,
                _ => {}
            }
        }
        match balance.cmp(&0) {
            std::cmp::Ordering::Greater => Self::Portuguese,
            std::cmp::Ordering::Less => Self::English,
            _ => Self::Unknown,
        }
    }

    pub(super) fn compatibility(self, other: Self) -> f32 {
        if self == Self::Unknown || other == Self::Unknown { 0.5 } else { f32::from(self == other) }
    }
}

pub(super) fn vocabulary_completion(partial: &str, vocabulary: &[String]) -> Option<String> {
    const MIN_PREFIX: usize = 3;
    let length = partial.chars().count();
    if length < MIN_PREFIX {
        return None;
    }
    let mut matching = vocabulary.iter().filter(|term| !is_unlearnable(term) && term.to_lowercase().starts_with(partial));
    let first = matching.next()?;
    if matching.any(|term| term != first) {
        return None;
    }
    let suffix: String = first.chars().skip(length).collect();
    (!suffix.is_empty()).then_some(suffix)
}
