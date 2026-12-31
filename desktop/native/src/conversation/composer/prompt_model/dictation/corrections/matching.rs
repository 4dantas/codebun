use super::*;

impl CorrectionDictionary {
    pub(in super::super) fn learned_matches(&self, words: &[Word]) -> Vec<LearnedMatch> {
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
