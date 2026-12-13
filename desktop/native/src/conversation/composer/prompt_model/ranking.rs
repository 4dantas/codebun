use std::collections::HashMap;

const PRIOR_WEIGHTS: Features = [3., 2.5, 1.5, 1.5, 1., 0.5];
const LEARNING_RATE: f32 = 0.12;
const REGULARIZATION: f32 = 0.02;
const MAX_WEIGHT: f32 = 6.;
const MIN_WEIGHT: f32 = 0.1;
const NEUTRAL: f32 = 0.5;
const INITIAL_MIN_SHARE: f32 = 0.4;
const MIN_SHARE_RANGE: (f32, f32) = (0.25, 0.8);
const ACCEPTED_SHARE_STEP: f32 = 0.03;
const IGNORED_SHARE_STEP: f32 = 0.01;
const IGNORES_BEFORE_SUPPRESSION: f32 = 3.;
const MAX_FEEDBACK: usize = 256;
const FNV_OFFSET: u64 = 0xcbf29ce484222325;
const FNV_PRIME: u64 = 0x100000001b3;

pub(crate) type Features = [f32; 6];

#[derive(Debug, Clone)]
pub(crate) struct Prediction {
    pub suffix: String,
    pub features: Features,
    pub fingerprint: u64,
}

#[derive(Clone, Debug)]
pub(crate) struct Feedback {
    pub fingerprint: u64,
    pub features: Features,
    pub retained: f32,
    pub saved: usize,
}

impl Prediction {
    pub fn evaluate(&self, retained: usize, used_tab: bool) -> Feedback {
        let length = self.suffix.chars().count().max(1);
        Feedback {
            fingerprint: self.fingerprint,
            features: self.features,
            retained: retained.min(length) as f32 / length as f32,
            saved: if used_tab { retained.min(length) } else { 0 },
        }
    }
}

pub(crate) fn fingerprint(context: &str, next_word: &str) -> u64 {
    context.bytes().chain([0]).chain(next_word.bytes()).fold(FNV_OFFSET, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(FNV_PRIME))
}

#[derive(Default)]
struct Evidence {
    retained: f32,
    discarded: f32,
}

pub(crate) struct Ranker {
    weights: Features,
    evidence: HashMap<u64, Evidence>,
    recent: std::collections::VecDeque<Feedback>,
    pub min_share: f32,
}

impl Default for Ranker {
    fn default() -> Self {
        Self { weights: PRIOR_WEIGHTS, evidence: HashMap::new(), recent: Default::default(), min_share: INITIAL_MIN_SHARE }
    }
}

impl Ranker {
    pub fn affinity(&self, fingerprint: u64) -> Option<f32> {
        let Some(evidence) = self.evidence.get(&fingerprint) else { return Some(NEUTRAL) };
        if evidence.discarded - evidence.retained >= IGNORES_BEFORE_SUPPRESSION {
            return None;
        }
        Some((1. + evidence.retained) / (2. + evidence.retained + evidence.discarded))
    }

    fn logit(&self, features: Features) -> f32 {
        self.weights.iter().zip(features).map(|(weight, feature)| weight * (feature - NEUTRAL)).sum()
    }

    pub fn score(&self, features: Features) -> f32 {
        self.logit(features).exp()
    }

    pub fn observe(&mut self, feedback: Feedback) {
        self.recent.push_back(feedback.clone());
        if self.recent.len() <= MAX_FEEDBACK {
            self.update(&feedback);
            return;
        }
        self.recent.pop_front();
        let recent = std::mem::take(&mut self.recent);
        *self = Self::default();
        for signal in &recent {
            self.update(signal);
        }
        self.recent = recent;
    }

    fn update(&mut self, feedback: &Feedback) {
        let probability = 1. / (1. + (-self.logit(feedback.features)).exp());
        let error = feedback.retained - probability;
        for ((weight, prior), feature) in self.weights.iter_mut().zip(PRIOR_WEIGHTS).zip(feedback.features) {
            let gradient = error * (feature - NEUTRAL) - REGULARIZATION * (*weight - prior);
            *weight = (*weight + LEARNING_RATE * gradient).clamp(MIN_WEIGHT, MAX_WEIGHT);
        }
        let evidence = self.evidence.entry(feedback.fingerprint).or_default();
        evidence.retained += feedback.retained;
        evidence.discarded += 1. - feedback.retained;
        let adjustment = IGNORED_SHARE_STEP * (1. - feedback.retained) - ACCEPTED_SHARE_STEP * feedback.retained;
        self.min_share = (self.min_share + adjustment).clamp(MIN_SHARE_RANGE.0, MIN_SHARE_RANGE.1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn partial_acceptance_counts_only_retained_characters_and_replays_the_same_rank() {
        let prediction = Prediction { suffix: "ação aqui".into(), features: [1., 0.5, 0.5, 0.8, 0.5, 0.5], fingerprint: 5 };
        let mut ranker = Ranker::default();
        let partial = prediction.evaluate(4, true);
        assert_eq!(partial.saved, 4);
        assert!(partial.retained > 0. && partial.retained < 1.);
        assert_eq!(prediction.evaluate(4, false).saved, 0);
        let initial = ranker.score(prediction.features);
        ranker.observe(partial.clone());
        assert!(ranker.score(prediction.features) < initial);
        let mut restored = Ranker::default();
        restored.observe(partial);
        assert_eq!(restored.score(prediction.features), ranker.score(prediction.features));
    }

    #[test]
    fn obsolete_rejections_expire() {
        let mut ranker = Ranker::default();
        let rejection = Feedback { fingerprint: 8, features: [0.5; 6], retained: 0., saved: 0 };
        for _ in 0..3 {
            ranker.observe(rejection.clone());
        }
        assert_eq!(ranker.affinity(8), None);
        for _ in 0..MAX_FEEDBACK {
            ranker.observe(Feedback { fingerprint: 9, ..rejection.clone() });
        }
        assert_eq!(ranker.affinity(8), Some(NEUTRAL));
    }
}
