use super::*;

pub(super) fn is_broad_rewrite(hunks: &[Hunk]) -> bool {
    hunks.len() > MAX_HUNKS
        || hunks.iter().any(|hunk| hunk.original.len() > MAX_PHRASE_WORDS || hunk.edited.len() > MAX_PHRASE_WORDS)
}

pub(super) fn is_plausible_mishearing(source: &str, target: &str) -> bool {
    let has_number_word = [source, &target.to_lowercase()]
        .iter()
        .any(|side| side.split(' ').any(|word| NUMBER_WORDS.split_whitespace().any(|number| number == word)));
    let is_only_casing = source == target.to_lowercase() && !target.chars().skip(1).any(char::is_uppercase);
    if has_number_word || is_only_casing {
        return false;
    }
    let heard = sound_of(source);
    let meant = sound_of(&target.to_lowercase());
    let longest = heard.len().max(meant.len());
    longest >= MIN_SOUND_CHARS
        && heard.first() == meant.first()
        && edit_distance(&heard, &meant) * SOUND_CHARS_PER_EDIT <= longest
}

pub(super) fn sound_of(phrase: &str) -> Vec<char> {
    let mut sound: Vec<char> = phrase
        .replace("ph", "f")
        .chars()
        .filter(|character| !matches!(character, ' ' | 'h' | '\'' | '’'))
        .map(|character| match character {
            'á' | 'à' | 'â' | 'ã' | 'ä' => 'a',
            'é' | 'ê' | 'è' | 'ë' => 'e',
            'í' | 'ì' | 'î' | 'ï' | 'y' => 'i',
            'ó' | 'ô' | 'õ' | 'ò' | 'ö' => 'o',
            'ú' | 'ù' | 'û' | 'ü' => 'u',
            'ç' | 'z' => 's',
            'k' => 'c',
            other => other,
        })
        .collect();
    sound.dedup();
    if let Some(last) = sound.last_mut() {
        if *last == 'm' {
            *last = 'n';
        }
    }
    sound
}

pub(super) fn edit_distance(left: &[char], right: &[char]) -> usize {
    let mut row: Vec<usize> = (0..=right.len()).collect();
    for (left_index, left_character) in left.iter().enumerate() {
        let mut diagonal = row[0];
        row[0] = left_index + 1;
        for (right_index, right_character) in right.iter().enumerate() {
            let substitution = diagonal + usize::from(left_character != right_character);
            diagonal = row[right_index + 1];
            row[right_index + 1] = substitution.min(diagonal + 1).min(row[right_index] + 1);
        }
    }
    row[right.len()]
}

pub(super) fn is_stored_pair_valid(source: &str, target: &str) -> bool {
    let is_normalized = |stored: &str| {
        let words = split_words(stored);
        phrase(&words).is_some() && written_length(&words) == stored.len()
    };
    is_normalized(source) && is_normalized(target) && source == source.to_lowercase() && is_plausible_mishearing(source, target)
}

pub(super) fn written_length(words: &[Word]) -> usize {
    let separators = words.len().saturating_sub(1);
    words.iter().map(|word| word.core.len()).sum::<usize>() + separators
}

pub(super) fn uppercase_count(text: &str) -> usize {
    text.chars().filter(|character| character.is_uppercase()).count()
}

pub(super) fn capitalize(text: &str) -> String {
    let mut characters = text.chars();
    characters.next().map(|initial| initial.to_uppercase().chain(characters).collect()).unwrap_or_default()
}
