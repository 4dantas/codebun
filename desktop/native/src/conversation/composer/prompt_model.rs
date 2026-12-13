use std::collections::HashMap;

const MAX_CONTEXT: usize = 6;
const LINE_START: u32 = 0;
const UNKNOWN_WORD: u32 = u32::MAX;
const MAX_SUGGESTED_WORDS: usize = 8;
const MAX_WORD_CHARS: usize = 48;
const SENT_PROMPT_WEIGHT: f32 = 3.;
const MAX_PROMPT_CHARACTERS: usize = 2048;
const MAX_HISTORY: usize = 500;
const MAX_WORDS_PER_MESSAGE: usize = 128;
const SEED_WEIGHT: f32 = 1.;
const RECENCY_DECAY: f32 = 0.995;
const MIN_EVIDENCE_WEIGHT: f32 = 1.;
const SENTENCE_ENDINGS: [char; 4] = ['.', '!', '?', ':'];
const SINGLE_WORD_CONTEXT_PENALTY: f32 = 0.35;
const MAX_SINGLE_SOURCE_WORDS: usize = 4;
const DANGLING_WORDS: [&str; 30] = [
    "e", "o", "a", "os", "as", "de", "do", "da", "dos", "das", "que", "para", "com", "em", "no", "na", "um", "uma", "se", "and", "the",
    "to", "of", "for", "with", "in", "on", "or", "an", "if",
];
const SECRET_PREFIXES: [&str; 6] = ["sk-", "ghp_", "gho_", "github_pat_", "xox", "AKIA"];
const MIN_OPAQUE_TOKEN_CHARS: usize = 24;
const SEED_PROMPTS: [&str; 2] = [include_str!("prompt_seeds/pt.txt"), include_str!("prompt_seeds/en.txt")];

pub(super) mod dictation;
pub(super) mod learning;
pub(super) mod ranking;
mod retrieval;
mod selection;
mod terms;
#[cfg(test)]
mod tests;

use ranking::{Prediction, Ranker};
use retrieval::TopicIndex;
#[cfg(test)]
use terms::looks_secret;
pub(super) use terms::safe_line;
use terms::{Language, is_unlearnable};

#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Scope {
    Session,
    Project,
    Personal,
    Seed,
}

impl Scope {
    fn proximity(self) -> f32 {
        match self {
            Self::Session => 1.,
            Self::Project => 0.55,
            Self::Personal | Self::Seed => 0.,
        }
    }
}

struct Source {
    scope: Scope,
    language: Language,
    document: Option<usize>,
}

struct Sentence {
    source: usize,
    words: Vec<u32>,
}

#[derive(Clone, Copy)]
struct Position {
    sentence: usize,
    offset: usize,
}

#[derive(Default)]
pub(super) struct PromptModel {
    ids: HashMap<String, u32>,
    lowercase_words: Vec<String>,
    surfaces: Vec<String>,
    occurrences: HashMap<u32, Vec<Position>>,
    sentences: Vec<Sentence>,
    sources: Vec<Source>,
    topics: TopicIndex,
    sent: Vec<(String, Scope)>,
}

#[derive(Default)]
pub(super) struct ContextHints {
    pub topic: String,
    pub vocabulary: Vec<String>,
}

impl PromptModel {
    pub(super) fn from_history(history: Vec<(String, Scope)>) -> Self {
        let mut model = Self::default();
        for seed in SEED_PROMPTS.iter().flat_map(|seeds| seeds.lines()) {
            model.index(seed, Scope::Seed, None);
        }
        for (prompt, scope) in history.into_iter().take(MAX_HISTORY).rev() {
            model.add_prompt(prompt, scope);
        }
        model
    }

    pub(super) fn learn_sent(&mut self, prompt: &str) {
        if prompt.trim().is_empty() || prompt.trim_start().starts_with('/') {
            return;
        }
        if self.sent.len() == MAX_HISTORY {
            let history = std::mem::take(&mut self.sent).into_iter().skip(1).rev().collect();
            *self = Self::default();
            *self = Self::from_history(history);
        }
        self.add_prompt(prompt.to_owned(), Scope::Session);
    }

    fn add_prompt(&mut self, prompt: String, scope: Scope) {
        if prompt.trim().is_empty() || prompt.trim_start().starts_with('/') {
            return;
        }
        let prompt: String = prompt.chars().take(MAX_PROMPT_CHARACTERS).collect();
        let prompt = prompt.lines().filter(|line| safe_line(line)).collect::<Vec<_>>().join("\n");
        if prompt.trim().is_empty() {
            return;
        }
        self.topics.insert(&prompt);
        self.index(&prompt, scope, Some(self.sent.len()));
        self.sent.push((prompt, scope));
    }

    fn index(&mut self, prompt: &str, scope: Scope, document: Option<usize>) {
        let source = self.sources.len();
        self.sources.push(Source { scope, document, language: Language::detect(prompt) });
        let mut remaining = MAX_WORDS_PER_MESSAGE;
        for line in prompt.lines() {
            let mut words = vec![LINE_START];
            for word in line.split_whitespace().take(remaining) {
                remaining -= 1;
                if is_unlearnable(word) {
                    self.index_sentence(source, std::mem::take(&mut words));
                    continue;
                }
                words.push(self.word_id(word, words.as_slice() == [LINE_START]));
                if word.ends_with(SENTENCE_ENDINGS) {
                    self.index_sentence(source, std::mem::replace(&mut words, vec![LINE_START]));
                }
            }
            self.index_sentence(source, words);
            if remaining == 0 {
                break;
            }
        }
    }

    fn index_sentence(&mut self, source: usize, words: Vec<u32>) {
        if words.len() < 2 {
            return;
        }
        let sentence = self.sentences.len();
        for (offset, &previous) in words.iter().enumerate() {
            self.occurrences.entry(previous).or_default().push(Position { sentence, offset: offset + 1 });
        }
        self.sentences.push(Sentence { source, words });
    }

    fn word_id(&mut self, word: &str, starts_sentence: bool) -> u32 {
        if self.surfaces.is_empty() {
            self.surfaces.push(String::new());
            self.lowercase_words.push(String::new());
        }
        let key = word.to_lowercase();
        if let Some(&id) = self.ids.get(&key) {
            if !starts_sentence {
                self.surfaces[id as usize] = word.to_owned();
            }
            return id;
        }
        let id = self.surfaces.len() as u32;
        self.surfaces.push(word.to_owned());
        self.lowercase_words.push(key.clone());
        self.ids.insert(key, id);
        id
    }

    #[cfg(test)]
    pub(super) fn trained(sent_newest_first: &[String]) -> Self {
        Self::from_history(sent_newest_first.iter().map(|prompt| (prompt.clone(), Scope::Session)).collect())
    }

    #[cfg(test)]
    pub(super) fn continuation(&self, line: &str, min_share: f32) -> Option<String> {
        let mut ranker = Ranker::default();
        ranker.min_share = min_share;
        self.predict(line, &ContextHints::default(), &ranker).map(|prediction| prediction.suffix)
    }
}
