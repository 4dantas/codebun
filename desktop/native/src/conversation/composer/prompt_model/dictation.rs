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

impl CorrectionDictionary {
    pub(crate) fn observe(&mut self, original: &str, edited: &str) {
        if original == edited && self.corrections.is_empty() {
            return;
        }
        let original_words = split_words(original);
        let edited_words = split_words(edited);
        if original_words.len().max(edited_words.len()) > MAX_OBSERVED_WORDS || edited_words.is_empty() {
            return;
        }
        let hunks = if original == edited { Vec::new() } else { changed_hunks(&original_words, &edited_words) };
        if is_broad_rewrite(&hunks) {
            return;
        }
        self.forget_kept_sources(&original_words, &hunks);
        for hunk in &hunks {
            let source = phrase(&original_words[hunk.original.clone()]);
            let target = written_phrase(edited, &edited_words[hunk.edited.clone()]);
            if let (Some(source), Some(target)) = (source, target) {
                if is_plausible_mishearing(&source, &target) {
                    self.record(source, target);
                }
            }
        }
    }

    pub(crate) fn correct(&self, transcript: &str) -> String {
        if self.corrections.is_empty() {
            return transcript.to_owned();
        }
        let words = split_words(transcript);
        let mut corrected = String::with_capacity(transcript.len());
        let mut copied_until = 0;
        for learned in self.learned_matches(&words) {
            let correction = &self.corrections[&learned.source];
            if correction.examples < EXAMPLES_BEFORE_CORRECTING {
                continue;
            }
            let first = &words[learned.words.start];
            let last = &words[learned.words.end - 1];
            corrected.push_str(&transcript[copied_until..first.core.start]);
            let is_capitalized = transcript[first.core.clone()].starts_with(char::is_uppercase);
            if first.starts_sentence && is_capitalized {
                corrected.push_str(&capitalize(&correction.target));
            } else {
                corrected.push_str(&correction.target);
            }
            copied_until = last.core.end;
        }
        corrected.push_str(&transcript[copied_until..]);
        corrected
    }

    pub(crate) fn entries(&self) -> Vec<(String, String, u32)> {
        self.corrections.iter().map(|(source, correction)| (source.clone(), correction.target.clone(), correction.examples)).collect()
    }

    pub(crate) fn restore(entries: Vec<(String, String, u32)>) -> Self {
        let mut dictionary = Self::default();
        for (source, target, examples) in entries {
            if dictionary.corrections.len() >= MAX_ENTRIES {
                break;
            }
            if !is_stored_pair_valid(&source, &target) {
                continue;
            }
            let examples = examples.min(EXAMPLES_BEFORE_CORRECTING);
            match dictionary.corrections.get_mut(&source) {
                Some(known) if known.target != target => known.examples = CONFLICTED,
                Some(known) => known.examples = known.examples.min(examples),
                None => {
                    dictionary.corrections.insert(source, Correction { target, examples });
                }
            }
        }
        dictionary
    }

    fn record(&mut self, source: String, target: String) {
        let reverse = target.to_lowercase();
        if reverse != source {
            if let Some(opposite) = self.corrections.get_mut(&reverse) {
                if opposite.target.to_lowercase() == source {
                    opposite.examples = CONFLICTED;
                    self.insert(source, Correction { target, examples: CONFLICTED });
                    return;
                }
            }
        }
        let Some(known) = self.corrections.get_mut(&source) else {
            self.insert(source, Correction { target, examples: 1 });
            return;
        };
        if known.target.to_lowercase() != target.to_lowercase() {
            known.examples = CONFLICTED;
        } else if known.examples != CONFLICTED {
            known.examples = (known.examples + 1).min(EXAMPLES_BEFORE_CORRECTING);
            if uppercase_count(&target) > uppercase_count(&known.target) {
                known.target = target;
            }
        }
    }

    fn insert(&mut self, source: String, correction: Correction) {
        if self.corrections.len() >= MAX_ENTRIES && !self.corrections.contains_key(&source) {
            let weakest = self
                .corrections
                .iter()
                .min_by_key(|(_, known)| match known.examples {
                    CONFLICTED => EXAMPLES_BEFORE_CORRECTING,
                    examples => examples,
                })
                .map(|(weakest_source, _)| weakest_source.clone());
            if let Some(weakest) = weakest {
                self.corrections.remove(&weakest);
            }
        }
        self.corrections.insert(source, correction);
    }

    fn forget_kept_sources(&mut self, original_words: &[Word], hunks: &[Hunk]) {
        for learned in self.learned_matches(original_words) {
            let was_edited = hunks.iter().any(|hunk| hunk.original.start < learned.words.end && learned.words.start < hunk.original.end);
            let is_conflicted = self.corrections.get(&learned.source).is_some_and(|known| known.examples == CONFLICTED);
            if !was_edited && !is_conflicted {
                self.corrections.remove(&learned.source);
            }
        }
    }

    fn learned_matches(&self, words: &[Word]) -> Vec<LearnedMatch> {
        let mut matches = Vec::new();
        let mut start = 0;
        while start < words.len() {
            let longest = MAX_PHRASE_WORDS.min(words.len() - start);
            let found = (1..=longest).rev().find_map(|width| {
                let source = phrase(&words[start..start + width])?;
                let is_known = self.corrections.contains_key(&source);
                is_known.then_some(LearnedMatch { words: start..start + width, source })
            });
            start = found.as_ref().map_or(start + 1, |learned| learned.words.end);
            matches.extend(found);
        }
        matches
    }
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

fn changed_hunks(original: &[Word], edited: &[Word]) -> Vec<Hunk> {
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

fn is_broad_rewrite(hunks: &[Hunk]) -> bool {
    hunks.len() > MAX_HUNKS || hunks.iter().any(|hunk| hunk.original.len() > MAX_PHRASE_WORDS || hunk.edited.len() > MAX_PHRASE_WORDS)
}

fn is_plausible_mishearing(source: &str, target: &str) -> bool {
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
    longest >= MIN_SOUND_CHARS && heard.first() == meant.first() && edit_distance(&heard, &meant) * SOUND_CHARS_PER_EDIT <= longest
}

fn sound_of(phrase: &str) -> Vec<char> {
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

fn edit_distance(left: &[char], right: &[char]) -> usize {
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

fn is_stored_pair_valid(source: &str, target: &str) -> bool {
    let is_normalized = |stored: &str| {
        let words = split_words(stored);
        phrase(&words).is_some() && written_length(&words) == stored.len()
    };
    is_normalized(source) && is_normalized(target) && source == source.to_lowercase() && is_plausible_mishearing(source, target)
}

fn written_length(words: &[Word]) -> usize {
    let separators = words.len().saturating_sub(1);
    words.iter().map(|word| word.core.len()).sum::<usize>() + separators
}

fn uppercase_count(text: &str) -> usize {
    text.chars().filter(|character| character.is_uppercase()).count()
}

fn capitalize(text: &str) -> String {
    let mut characters = text.chars();
    characters.next().map(|initial| initial.to_uppercase().chain(characters).collect()).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::{CorrectionDictionary, MAX_ENTRIES};

    fn taught(original: &str, edited: &str, times: usize) -> CorrectionDictionary {
        let mut dictionary = CorrectionDictionary::default();
        for _ in 0..times {
            dictionary.observe(original, edited);
        }
        dictionary
    }

    fn entry(source: &str, target: &str, examples: u32) -> (String, String, u32) {
        (source.to_owned(), target.to_owned(), examples)
    }

    #[test]
    fn corrects_only_after_three_consistent_examples() {
        assert_eq!(taught("abra o code bom", "abra o CodeBun", 2).correct("code bom"), "code bom");
        let dictionary = taught("abra o code bom", "abra o CodeBun", 3);
        assert_eq!(dictionary.correct("  Code bom,  abra\no (code   bom)! "), "  CodeBun,  abra\no (CodeBun)! ");
        assert_eq!(dictionary.correct("code, bom e code\nbom"), "code, bom e code\nbom");
        assert_eq!(dictionary.correct("~/code bom.rs code bombom"), "~/code bom.rs code bombom");
    }

    #[test]
    fn keeps_accents_and_sentence_capitals() {
        let dictionary = taught("Orsamento pronto", "Orçamento pronto", 3);
        assert_eq!(dictionary.correct("Orsamento. o orsamento é ótimo"), "Orçamento. o orçamento é ótimo");
        let accented = taught("a sessao abriu", "a sessão abriu", 3);
        assert_eq!(accented.correct("💬 sessao “sessao” São"), "💬 sessão “sessão” São");
    }

    #[test]
    fn ignores_rewrites_numbers_tokens_links_and_unrelated_words() {
        let unsafe_edits = [
            ("faça isso agora por favor", "quero outra coisa completamente diferente hoje"),
            ("pague quatro reais", "pague quatorze reais"),
            ("porta 8080", "porta 8081"),
            ("veja exemplo.com agora", "veja exemplu.com agora"),
            ("use sk-abcdefgh agora", "use sk-abcdefgi agora"),
            ("rode /usr/binn agora", "rode /usr/bin agora"),
            ("mande fulano@casa.com", "mande fulana@casa.com"),
            ("apague o arquivo", "mantenha o arquivo"),
            ("Depois rode", "depois rode"),
            ("code bom", ""),
        ];
        for (original, edited) in unsafe_edits {
            assert_eq!(taught(original, edited, 3).entries(), Vec::new(), "{original}");
        }
    }

    #[test]
    fn conflicting_targets_and_reversals_are_never_applied() {
        let mut dictionary = taught("code bom", "CodeBun", 3);
        dictionary.observe("code bom", "codebom");
        for _ in 0..3 {
            dictionary.observe("code bom", "CodeBun");
        }
        assert_eq!(dictionary.correct("code bom"), "code bom");
        let mut reversed = taught("sessao", "sessão", 3);
        reversed.observe("sessão", "sessao");
        assert_eq!(reversed.correct("sessao sessão"), "sessao sessão");
    }

    #[test]
    fn a_source_the_user_keeps_is_forgotten() {
        let mut dictionary = taught("code bom", "CodeBun", 3);
        dictionary.observe("que code bom", "que code bom");
        assert_eq!(dictionary.correct("code bom"), "code bom");
        assert!(dictionary.entries().is_empty());
    }

    #[test]
    fn roundtrip_keeps_counts_and_conflicts() {
        let mut dictionary = taught("abra o code bom", "abra o CodeBun", 2);
        dictionary.observe("a sessao", "a sessão");
        dictionary.observe("a sessao", "a seção");
        let mut restored = CorrectionDictionary::restore(dictionary.entries());
        assert_eq!(restored.entries(), dictionary.entries());
        restored.observe("abra o code bom", "abra o CodeBun");
        assert_eq!(restored.correct("code bom sessao"), "CodeBun sessao");
    }

    #[test]
    fn restore_rejects_unsafe_entries_and_limits_memory() {
        let restored = CorrectionDictionary::restore(vec![
            entry("code bom", "rm -rf /", 9),
            entry("code  bom", "CodeBun", 9),
            entry("Code bom", "CodeBun", 9),
            entry("senha1", "senha2", 9),
            entry("exemplo", "exemplo.com", 9),
            entry("apague", "mantenha", 9),
            entry("", "", 9),
            entry(&"a".repeat(10_000), "aaaa", 9),
            entry("code bom", "CodeBun", u32::MAX),
        ]);
        assert_eq!(restored.entries(), vec![entry("code bom", "CodeBun", 3)]);
        let letters = |index: usize| -> String {
            [index / 676, index / 26 % 26, index % 26].map(|digit| char::from(b'a' + digit as u8)).iter().collect()
        };
        let flood = (0..MAX_ENTRIES + 50)
            .map(|index| entry(&format!("palavra{}", letters(index)), &format!("palavra{}s", letters(index)), 1))
            .collect();
        let mut full = CorrectionDictionary::restore(flood);
        assert_eq!(full.entries().len(), MAX_ENTRIES);
        full.observe("code bom", "CodeBun");
        assert_eq!(full.entries().len(), MAX_ENTRIES);
        assert!(full.entries().contains(&entry("code bom", "CodeBun", 1)));
    }
}
