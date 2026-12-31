mod learning;

mod matching;

use super::*;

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
        self.corrections
            .iter()
            .map(|(source, correction)| (source.clone(), correction.target.clone(), correction.examples))
            .collect()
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
}
