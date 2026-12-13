use super::dictation::CorrectionDictionary;
use super::ranking::{Feedback, Prediction, Ranker};
use std::ops::Range;

const MAX_PENDING_ACCEPTANCES: usize = 32;
const MAX_DICTATION_BYTES: usize = 16_384;

pub(crate) type Correction = (String, String, u32);

#[derive(Default)]
pub(crate) struct Updates {
    pub feedback: Vec<Feedback>,
    pub corrections: Vec<Correction>,
}

impl Updates {
    pub fn is_empty(&self) -> bool {
        self.feedback.is_empty() && self.corrections.is_empty()
    }
}

struct Offered {
    prefix: String,
    prediction: Prediction,
}

struct Accepted {
    start: usize,
    prediction: Prediction,
    retained: usize,
}

struct Dictated {
    span: Range<usize>,
    original: String,
}

#[derive(Default)]
pub(crate) struct Learning {
    pub ranker: Ranker,
    dictionary: CorrectionDictionary,
    offered: Option<Offered>,
    following: Option<Offered>,
    accepted: Vec<Accepted>,
    dictated: Option<Dictated>,
    previous: String,
    updates: Updates,
}

impl Learning {
    pub fn restore(feedback: Vec<Feedback>, corrections: Vec<Correction>) -> Self {
        let mut learning = Self { dictionary: CorrectionDictionary::restore(corrections), ..Self::default() };
        for signal in feedback {
            learning.ranker.observe(signal);
        }
        learning
    }

    pub fn clear_draft(&mut self) {
        self.invalidate_offer();
        self.previous.clear();
        self.accepted.clear();
        self.dictated = None;
    }

    pub fn invalidate_offer(&mut self) {
        self.offered = None;
        self.following = None;
    }

    pub fn cached(&self, typed: &str) -> Option<String> {
        self.offered.as_ref().filter(|offer| offer.prefix == typed).map(|offer| offer.prediction.suffix.clone())
    }

    pub fn offer(&mut self, typed: &str, prediction: Option<Prediction>) -> Option<String> {
        self.offered = prediction.map(|prediction| Offered { prefix: typed.into(), prediction });
        self.cached(typed)
    }

    pub fn accept(&mut self) {
        self.following = None;
        if let Some(offer) = self.offered.take() {
            if self.accepted.len() == MAX_PENDING_ACCEPTANCES {
                self.accepted.remove(0);
            }
            let inserted = format!("{}{}", offer.prefix, offer.prediction.suffix);
            self.track_retained(&inserted);
            self.previous = inserted;
            self.accepted.push(Accepted {
                start: offer.prefix.len(),
                retained: offer.prediction.suffix.chars().count(),
                prediction: offer.prediction,
            });
        }
    }

    pub fn dismiss(&mut self) {
        self.following = None;
        if let Some(offer) = self.offered.take() {
            self.record(offer.prediction.evaluate(0, false));
        }
    }

    pub fn edited(&mut self, typed: &str) {
        self.track_retained(typed);
        let Some(offer) = self.following.take().or(self.offered.take()) else { return };
        let Some(added) = typed.strip_prefix(&offer.prefix).filter(|added| !added.is_empty()) else { return };
        let suffix = &offer.prediction.suffix;
        if added != suffix && suffix.starts_with(added) {
            self.following = Some(offer);
        } else {
            self.record(offer.prediction.evaluate(common_prefix(added, suffix), false));
        }
    }

    fn track_retained(&mut self, draft: &str) {
        if self.accepted.is_empty() && self.dictated.is_none() || self.previous == draft {
            return;
        }
        let change = DraftChange::between(&self.previous, draft);
        if let Some(dictated) = &mut self.dictated
            && !change.adjust_dictation(&mut dictated.span, draft)
        {
            self.dictated = None;
        }
        for accepted in &mut self.accepted {
            if change.replaced.end <= accepted.start {
                accepted.start = accepted.start.saturating_add_signed(change.shift);
            }
            let remaining = draft.get(accepted.start..).unwrap_or_default();
            accepted.retained = accepted.retained.min(common_prefix(remaining, &accepted.prediction.suffix));
        }
        self.previous = draft.to_owned();
    }

    pub fn dictate(&mut self, transcript: &str, before: &str, after: &str) -> String {
        self.invalidate_offer();
        self.dictated = None;
        if before.len() + transcript.len() + after.len() > MAX_DICTATION_BYTES {
            return transcript.to_owned();
        }
        let corrected = self.dictionary.correct(transcript);
        let inserted = format!("{before}{corrected}{after}");
        self.track_retained(&inserted);
        self.previous = inserted;
        self.dictated = Some(Dictated { span: before.len()..before.len() + corrected.len(), original: transcript.into() });
        corrected
    }

    pub fn submitted(&mut self, draft: &str) {
        self.track_retained(draft);
        for accepted in std::mem::take(&mut self.accepted) {
            self.record(accepted.prediction.evaluate(accepted.retained, true));
        }
        if let Some(dictated) = self.dictated.take()
            && let Some(edited) = draft.get(dictated.span)
            && edited.len() <= MAX_DICTATION_BYTES
            && super::safe_line(edited)
            && super::safe_line(&dictated.original)
        {
            self.observe_dictation(&dictated.original, edited.trim());
        }
        self.clear_draft();
    }

    fn observe_dictation(&mut self, original: &str, edited: &str) {
        let before = self.dictionary.entries();
        self.dictionary.observe(original, edited);
        let after = self.dictionary.entries();
        for (source, _, _) in &before {
            if !after.iter().any(|entry| &entry.0 == source) {
                self.updates.corrections.push((source.clone(), String::new(), 0));
            }
        }
        self.updates.corrections.extend(after.into_iter().filter(|entry| !before.contains(entry)));
    }

    fn record(&mut self, feedback: Feedback) {
        self.ranker.observe(feedback.clone());
        self.updates.feedback.push(feedback);
    }

    pub fn take_updates(&mut self) -> Updates {
        std::mem::take(&mut self.updates)
    }
}

struct DraftChange {
    replaced: Range<usize>,
    shift: isize,
}

impl DraftChange {
    fn between(previous: &str, draft: &str) -> Self {
        let shared_bytes = previous.bytes().zip(draft.bytes()).take_while(|(left, right)| left == right).count();
        let start = previous.floor_char_boundary(shared_bytes);
        let tail = previous[start..]
            .chars()
            .rev()
            .zip(draft[start..].chars().rev())
            .take_while(|(left, right)| left == right)
            .map(|(letter, _)| letter.len_utf8())
            .sum::<usize>();
        Self { replaced: start..previous.len() - tail, shift: draft.len() as isize - previous.len() as isize }
    }

    fn adjust_dictation(&self, span: &mut Range<usize>, draft: &str) -> bool {
        if self.replaced.start > span.end {
            return true;
        }
        if self.replaced.start == span.end && draft[span.end..].starts_with(char::is_whitespace) {
            return true;
        }
        if self.replaced.end <= span.start && self.replaced.start < span.start {
            span.start = span.start.saturating_add_signed(self.shift);
        } else if self.replaced.start < span.start || self.replaced.end > span.end {
            return false;
        }
        span.end = span.end.saturating_add_signed(self.shift);
        true
    }
}

fn common_prefix(typed: &str, proposed: &str) -> usize {
    typed.chars().zip(proposed.chars()).take_while(|(left, right)| left == right).count()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn offer(learning: &mut Learning) {
        let prediction = Prediction { suffix: "ação aqui".into(), features: [0.5; 6], fingerprint: 7 };
        learning.offer("faça ", Some(prediction));
    }

    #[test]
    fn counts_only_characters_kept_at_submission_and_no_savings_for_manual_typing() {
        let mut learning = Learning::default();
        offer(&mut learning);
        learning.accept();
        learning.edited("faça ação aqui");
        learning.submitted("faça ação.");
        let signal = learning.take_updates().feedback.remove(0);
        assert_eq!(signal.saved, 4);
        assert_eq!(signal.retained, 4. / 9.);
        offer(&mut learning);
        learning.edited("faça aç");
        learning.edited("faça ação aqui");
        let manual = learning.take_updates().feedback.remove(0);
        assert_eq!(manual.saved, 0);
        assert_eq!(manual.retained, 1.);
    }

    #[test]
    fn explicit_dismissal_is_a_single_negative_signal() {
        let mut learning = Learning::default();
        offer(&mut learning);
        learning.dismiss();
        learning.edited("faça outra coisa");
        let updates = learning.take_updates();
        assert_eq!(updates.feedback.len(), 1);
        assert_eq!(updates.feedback[0].retained, 0.);
    }

    #[test]
    fn earlier_unicode_edits_preserve_intact_completions() {
        let mut learning = Learning::default();
        offer(&mut learning);
        learning.accept();
        learning.edited("😀 faça ação aqui");
        learning.submitted("faça a ação aqui");
        assert_eq!(learning.take_updates().feedback[0].saved, 9);
    }

    #[test]
    fn later_typing_is_not_part_of_a_dictation_correction() {
        let mut learning = Learning::default();
        for _ in 0..3 {
            learning.dictate("abra o code bom", "", "");
            learning.edited("abra o CodeBun");
            learning.edited("abra o CodeBun e");
            learning.submitted("abra o CodeBun e rode todos os testes");
        }
        assert_eq!(learning.dictate("code bom", "", ""), "CodeBun");
    }

    #[test]
    fn only_the_inserted_span_can_teach_a_correction_and_undo_revokes_it() {
        let mut learning = Learning::default();
        for _ in 0..3 {
            learning.dictate("code bom", "abra ", " agora");
            learning.submitted("troque CodeBun agora");
        }
        assert!(learning.take_updates().is_empty());
        for _ in 0..3 {
            learning.dictate("code bom", "abra ", " agora");
            learning.submitted("abra CodeBun agora");
        }
        let changes = learning.take_updates().corrections;
        let mut restored = Learning::restore(vec![], vec![changes.last().unwrap().clone()]);
        assert_eq!(restored.dictate("code bom", "", ""), "CodeBun");
        restored.submitted("code bom");
        assert_eq!(restored.take_updates().corrections, vec![("code bom".into(), "".into(), 0)]);
        assert_eq!(restored.dictate("code bom", "", ""), "code bom");
    }
}
