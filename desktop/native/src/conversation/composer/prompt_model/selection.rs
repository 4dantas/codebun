use super::ranking::{Features, fingerprint};
use super::terms::vocabulary_completion;
use super::*;

const SATURATED_OCCURRENCES: f32 = 4.;
const TOPIC_SCALE: f32 = 2.2;
const SHARED_PHRASE_WORDS: usize = 3;
const DRAFT_TOPIC_WORDS: usize = 24;

struct Query {
    context: Vec<u32>,
    partial: String,
    phrase: String,
    language: Language,
    relevance: Vec<f32>,
}

#[derive(Default)]
struct Candidates {
    matches: Vec<Position>,
    width: usize,
}

#[derive(Default)]
struct Support {
    weight: f32,
    occurrences: usize,
    topic: f32,
    proximity: f32,
    recency: f32,
    language: f32,
}

impl Support {
    fn add(&mut self, source: &Source, query: &Query) {
        let (weight, recency, relevance) = match source.document {
            Some(index) => {
                let age = query.relevance.len() - 1 - index;
                let recency = RECENCY_DECAY.powi(age as i32);
                (SENT_PROMPT_WEIGHT * recency, recency, query.relevance[index])
            }
            None => (SEED_WEIGHT, 0., 0.),
        };
        self.weight += weight;
        self.occurrences += 1;
        self.topic = self.topic.max((relevance * TOPIC_SCALE).min(1.));
        self.proximity = self.proximity.max(source.scope.proximity());
        self.recency = self.recency.max(recency);
        self.language = self.language.max(source.language.compatibility(query.language));
    }

    fn features(&self, affinity: f32) -> Features {
        let frequency = (self.occurrences as f32 / SATURATED_OCCURRENCES).min(1.);
        [self.topic, affinity, frequency, self.proximity, self.recency, self.language]
    }
}

struct Choice {
    word: u32,
    score: f32,
    features: Features,
    fingerprint: u64,
    occurrences: usize,
}

impl PromptModel {
    pub(in super::super) fn predict(&self, typed: &str, hints: &ContextHints, ranker: &Ranker) -> Option<Prediction> {
        if typed.trim_start().starts_with('/') || typed.trim().is_empty() {
            return None;
        }
        let query = self.query(typed, hints)?;
        let candidates = self.candidates(&query);
        self.choose_completion(&query, candidates, ranker).or_else(|| {
            let suffix = vocabulary_completion(&query.partial, &hints.vocabulary)?;
            let fingerprint = fingerprint(&query.phrase, &format!("{}{}", query.partial, suffix.to_lowercase()));
            let affinity = ranker.affinity(fingerprint)?;
            Some(Prediction { suffix, features: [0.5, affinity, 0.25, 1., 1., 0.5], fingerprint })
        })
    }

    fn query(&self, typed: &str, hints: &ContextHints) -> Option<Query> {
        let line = typed.rsplit('\n').next()?;
        let mut words = line.split_whitespace().rev();
        let partial = if line.ends_with(char::is_whitespace) { String::new() } else { words.next()?.to_lowercase() };
        let mut recent: Vec<_> = words.take(MAX_CONTEXT).collect();
        if recent.is_empty() && partial.is_empty() {
            return None;
        }
        recent.reverse();
        let phrase = recent.join(" ").to_lowercase();
        let context = std::iter::once(LINE_START)
            .chain(recent.iter().map(|word| self.ids.get(&word.to_lowercase()).copied().unwrap_or(UNKNOWN_WORD)))
            .collect();
        let earlier = typed
            .split_whitespace()
            .rev()
            .skip(recent.len() + usize::from(!partial.is_empty()))
            .take(DRAFT_TOPIC_WORDS)
            .collect::<Vec<_>>();
        let topic = format!("{} {}", hints.topic, earlier.join(" "));
        let relevance = self.topics.relevance(&topic);
        Some(Query { context, partial, phrase, language: Language::detect(line), relevance })
    }

    fn candidates(&self, query: &Query) -> Candidates {
        let mut found = Candidates::default();
        let Some(positions) = query.context.last().and_then(|word| self.occurrences.get(word)) else { return found };
        for &position in positions {
            let words = &self.sentences[position.sentence].words;
            if !query.partial.is_empty()
                && !words.get(position.offset).is_some_and(|next| self.lowercase_words[*next as usize].starts_with(&query.partial))
            {
                continue;
            }
            let width = words[..position.offset]
                .iter()
                .rev()
                .zip(query.context.iter().rev())
                .take(MAX_CONTEXT)
                .take_while(|(left, right)| left == right)
                .count();
            if width == 1 && position.offset == words.len() {
                continue;
            }
            if width > found.width {
                found.width = width;
                found.matches.clear();
            }
            if width == found.width {
                found.matches.push(position);
            }
        }
        found
    }

    fn choose_completion(&self, query: &Query, mut candidates: Candidates, ranker: &Ranker) -> Option<Prediction> {
        let mut confidence = if candidates.width == 1 && query.context.len() > 1 { SINGLE_WORD_CONTEXT_PENALTY } else { 1. };
        let mut chosen = Vec::new();
        let mut single_words = 0;
        let mut first = None;
        let mut phrase = query.phrase.clone();
        while chosen.len() < MAX_SUGGESTED_WORDS && !candidates.matches.is_empty() {
            let Some((choice, share)) = self.best_choice(&candidates, query, ranker, &phrase) else { break };
            confidence *= share;
            single_words += usize::from(choice.occurrences == 1);
            if confidence < ranker.min_share || single_words > MAX_SINGLE_SOURCE_WORDS {
                break;
            }
            let surface = self.surfaces[choice.word as usize].as_str();
            if !chosen.is_empty() || self.lowercase_words[choice.word as usize] != query.partial {
                first.get_or_insert((choice.features, choice.fingerprint));
            }
            chosen.push(surface);
            if !phrase.is_empty() {
                phrase.push(' ');
            }
            phrase.push_str(&self.lowercase_words[choice.word as usize]);
            if surface.ends_with(SENTENCE_ENDINGS) {
                break;
            }
            candidates.matches.retain_mut(|position| {
                let sentence = &self.sentences[position.sentence];
                let matches = sentence.words.get(position.offset) == Some(&choice.word);
                position.offset += 1;
                matches
            });
            self.extend_shared_phrase(&mut candidates);
        }
        while chosen.last().is_some_and(|word| DANGLING_WORDS.contains(&word.to_lowercase().as_str())) {
            chosen.pop();
        }
        let (features, fingerprint) = first?;
        let suffix: String = chosen.join(" ").chars().skip(query.partial.chars().count()).collect();
        (!suffix.trim().is_empty()).then_some(Prediction { suffix, features, fingerprint })
    }

    fn extend_shared_phrase(&self, candidates: &mut Candidates) {
        let [position] = candidates.matches.as_slice() else { return };
        let sentence = &self.sentences[position.sentence];
        if position.offset != sentence.words.len() || position.offset <= SHARED_PHRASE_WORDS {
            return;
        }
        let ending = &sentence.words[position.offset - SHARED_PHRASE_WORDS..];
        let scope = self.sources[sentence.source].scope;
        if scope == Scope::Seed {
            return;
        }
        let Some(others) = self.occurrences.get(ending.last().unwrap()) else { return };
        let extensions: Vec<_> = others
            .iter()
            .copied()
            .filter(|other| {
                let next = &self.sentences[other.sentence];
                next.words.len() > other.offset && self.sources[next.source].scope == scope && next.words[..other.offset].ends_with(ending)
            })
            .collect();
        if !extensions.is_empty() {
            candidates.matches = extensions;
        }
    }

    fn best_choice(&self, candidates: &Candidates, query: &Query, ranker: &Ranker, phrase: &str) -> Option<(Choice, f32)> {
        let mut support = HashMap::<u32, Support>::new();
        for position in &candidates.matches {
            let sentence = &self.sentences[position.sentence];
            let word = sentence.words.get(position.offset).copied().unwrap_or(LINE_START);
            support.entry(word).or_default().add(&self.sources[sentence.source], query);
        }
        let mut total = 0.;
        let best = support
            .into_iter()
            .filter_map(|(word, evidence)| {
                let fingerprint = fingerprint(phrase, &self.lowercase_words[word as usize]);
                let features = evidence.features(ranker.affinity(fingerprint)?);
                let score = ranker.score(features) * evidence.weight;
                total += score;
                (evidence.weight >= MIN_EVIDENCE_WEIGHT).then_some(Choice {
                    word,
                    score,
                    features,
                    fingerprint,
                    occurrences: evidence.occurrences,
                })
            })
            .max_by(|left, right| left.score.total_cmp(&right.score).then(left.word.cmp(&right.word)))?;
        if best.word == LINE_START {
            return None;
        }
        let share = best.score / total;
        Some((best, share))
    }
}
