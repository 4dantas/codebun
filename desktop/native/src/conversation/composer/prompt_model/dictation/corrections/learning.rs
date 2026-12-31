use super::*;

impl CorrectionDictionary {
    pub(in super::super) fn record(&mut self, source: String, target: String) {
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

    pub(in super::super) fn insert(&mut self, source: String, correction: Correction) {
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

    pub(in super::super) fn forget_kept_sources(&mut self, original_words: &[Word], hunks: &[Hunk]) {
        for learned in self.learned_matches(original_words) {
            let was_edited =
                hunks.iter().any(|hunk| hunk.original.start < learned.words.end && learned.words.start < hunk.original.end);
            let is_conflicted = self.corrections.get(&learned.source).is_some_and(|known| known.examples == CONFLICTED);
            if !was_edited && !is_conflicted {
                self.corrections.remove(&learned.source);
            }
        }
    }
}
