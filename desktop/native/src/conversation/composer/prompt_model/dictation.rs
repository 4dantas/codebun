mod corrections;
mod phonetics;
use phonetics::{is_broad_rewrite, is_plausible_mishearing, is_stored_pair_valid, uppercase_count, capitalize};

use std::collections::BTreeMap;
use std::ops::Range;

const EXAMPLES_BEFORE_CORRECTING: u32 = 3;
const CONFLICTED: u32 = 0;
const MAX_ENTRIES: usize = 500;
const MAX_PHRASE_WORDS: usize = 3;
const MAX_WORD_CHARS: usize = 24;
const MAX_OBSERVED_WORDS: usize = 400;
const MAX_HUNKS: usize = 3;
const MIN_SOUND_CHARS: usize = 4;
const SOUND_CHARS_PER_EDIT: usize = 3;
const OPENING_PUNCTUATION: &str = "([{\"'“‘¿¡«";
const CLOSING_PUNCTUATION: &str = ".,;:!?…)]}\"'”’»";
const SENTENCE_ENDINGS: [char; 4] = ['.', '!', '?', '…'];
const NUMBER_WORDS: &str = "zero um uma dois duas três tres quatro cinco seis sete oito nove dez onze doze treze catorze quatorze quinze vinte trinta quarenta cinquenta sessenta setenta oitenta noventa cem cento mil milhão milhões bilhão bilhões one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety hundred thousand million billion";

struct Correction {
    target: String,
    examples: u32,
}

#[derive(Default)]
pub(crate) struct CorrectionDictionary {
    corrections: BTreeMap<String, Correction>,
}

struct Word {
    core: Range<usize>,
    lowercase: String,
    is_plain: bool,
    has_opening: bool,
    has_closing: bool,
    starts_sentence: bool,
    starts_line: bool,
}

struct Hunk {
    original: Range<usize>,
    edited: Range<usize>,
}

struct LearnedMatch {
    words: Range<usize>,
    source: String,
}

fn split_words(text: &str) -> Vec<Word> {
    let mut words = Vec::new();
    let mut starts_sentence = true;
    let mut previous_end = 0;
    for chunk in text.split_whitespace() {
        let chunk_start = previous_end + text[previous_end..].find(chunk).unwrap_or_default();
        let starts_line = text[previous_end..chunk_start].contains(['\n', '\r']);
        previous_end = chunk_start + chunk.len();
        let without_opening = chunk.trim_start_matches(|character| OPENING_PUNCTUATION.contains(character));
        let core = without_opening.trim_end_matches(|character| CLOSING_PUNCTUATION.contains(character));
        let core_start = chunk_start + chunk.len() - without_opening.len();
        words.push(Word {
            core: core_start..core_start + core.len(),
            lowercase: core.to_lowercase(),
            is_plain: is_plain_word(core),
            has_opening: without_opening.len() < chunk.len(),
            has_closing: core.len() < without_opening.len(),
            starts_sentence: starts_sentence || starts_line,
            starts_line,
        });
        starts_sentence = chunk.ends_with(SENTENCE_ENDINGS);
    }
    words
}

fn is_plain_word(word: &str) -> bool {
    !word.is_empty()
        && word.chars().count() <= MAX_WORD_CHARS
        && word.chars().all(|character| character.is_alphabetic() || character == '\'' || character == '’')
}

fn is_contiguous(words: &[Word]) -> bool {
    words.iter().all(|word| word.is_plain)
        && words.windows(2).all(|pair| !pair[0].has_closing && !pair[1].has_opening && !pair[1].starts_line)
}

fn phrase(words: &[Word]) -> Option<String> {
    let is_usable = (1..=MAX_PHRASE_WORDS).contains(&words.len()) && is_contiguous(words);
    is_usable.then(|| words.iter().map(|word| word.lowercase.as_str()).collect::<Vec<_>>().join(" "))
}

fn written_phrase(text: &str, words: &[Word]) -> Option<String> {
    phrase(words)?;
    let written: Vec<&str> = words.iter().map(|word| &text[word.core.clone()]).collect();
    let written = written.join(" ");
    let is_only_sentence_capital = words[0].starts_sentence && uppercase_count(&written) == 1;
    Some(match written.chars().next() {
        Some(initial) if is_only_sentence_capital && initial.is_uppercase() => {
            initial.to_lowercase().chain(written.chars().skip(1)).collect()
        }
        _ => written,
    })
}

fn common_subsequence_lengths(original: &[Word], edited: &[Word]) -> Vec<Vec<u16>> {
    let mut common = vec![vec![0_u16; edited.len() + 1]; original.len() + 1];
    for left in (0..original.len()).rev() {
        for right in (0..edited.len()).rev() {
            common[left][right] = if original[left].lowercase == edited[right].lowercase {
                common[left + 1][right + 1] + 1
            } else {
                common[left + 1][right].max(common[left][right + 1])
            };
        }
    }
    common
}

fn changed_hunks(original: &[Word], edited: &[Word]) -> Vec<Hunk> {
    let common = common_subsequence_lengths(original, edited);
    let mut hunks = Vec::new();
    let (mut left, mut right) = (0, 0);
    let (mut hunk_left, mut hunk_right) = (0, 0);
    while left < original.len() || right < edited.len() {
        let is_both_left = left < original.len() && right < edited.len();
        if is_both_left && original[left].lowercase == edited[right].lowercase {
            if hunk_left < left || hunk_right < right {
                hunks.push(Hunk { original: hunk_left..left, edited: hunk_right..right });
            }
            (left, right) = (left + 1, right + 1);
            (hunk_left, hunk_right) = (left, right);
        } else if right >= edited.len() || (left < original.len() && common[left + 1][right] >= common[left][right + 1]) {
            left += 1;
        } else {
            right += 1;
        }
    }
    if hunk_left < left || hunk_right < right {
        hunks.push(Hunk { original: hunk_left..left, edited: hunk_right..right });
    }
    hunks
}

#[cfg(test)]
mod tests;
