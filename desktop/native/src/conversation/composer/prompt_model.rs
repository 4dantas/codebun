use std::collections::HashMap;

const ORDER: usize = 4;
const LINE_START: u32 = 0;
const UNKNOWN_WORD: u32 = u32::MAX;
const MAX_SUGGESTED_WORDS: usize = 8;
const MAX_WORD_CHARS: usize = 48;
const SENT_PROMPT_WEIGHT: f32 = 3.;
const SEED_WEIGHT: f32 = 1.;
const RECENCY_DECAY: f32 = 0.995;
const MIN_EVIDENCE_WEIGHT: f32 = 1.;
const SENTENCE_ENDINGS: [char; 4] = ['.', '!', '?', ':'];
const SINGLE_WORD_CONTEXT_PENALTY: f32 = 0.35;
const MAX_SINGLE_SOURCE_WORDS: usize = 4;
const DANGLING_WORDS: [&str; 30] = [
    "e", "o", "a", "os", "as", "de", "do", "da", "dos", "das", "que", "para", "com", "em", "no", "na", "um", "uma", "se",
    "and", "the", "to", "of", "for", "with", "in", "on", "or", "an", "if",
];
const SECRET_PREFIXES: [&str; 6] = ["sk-", "ghp_", "gho_", "github_pat_", "xox", "AKIA"];
const MIN_OPAQUE_TOKEN_CHARS: usize = 24;
const SEED_PROMPTS: [&str; 2] = [include_str!("prompt_seeds/pt.txt"), include_str!("prompt_seeds/en.txt")];

#[derive(Default)]
pub(super) struct PromptModel {
    ids: HashMap<String, u32>,
    lowercase_words: Vec<String>,
    surfaces: Vec<String>,
    followers: HashMap<Vec<u32>, Vec<(u32, f32)>>,
}

struct NextWord {
    id: u32,
    weight: f32,
    confidence: f32,
    has_single_source: bool,
}

impl PromptModel {
    pub(super) fn trained(sent_newest_first: &[String]) -> Self {
        let mut model = Self::default();
        for seed in SEED_PROMPTS.iter().flat_map(|seeds| seeds.lines()) {
            model.learn(seed, SEED_WEIGHT);
        }
        for (age, prompt) in sent_newest_first.iter().enumerate().rev() {
            model.learn(prompt, SENT_PROMPT_WEIGHT * RECENCY_DECAY.powi(age as i32));
        }
        model
    }

    pub(super) fn learn_sent(&mut self, prompt: &str) {
        self.learn(prompt, SENT_PROMPT_WEIGHT);
    }

    fn learn(&mut self, prompt: &str, weight: f32) {
        if self.surfaces.is_empty() {
            self.surfaces.push(String::new());
            self.lowercase_words.push(String::new());
        }
        for line in prompt.lines() {
            let mut sequence = vec![LINE_START];
            let mut starts_sentence = true;
            for word in line.split_whitespace() {
                if is_unlearnable(word) {
                    self.count(&sequence, weight);
                    sequence.clear();
                } else {
                    sequence.push(self.word_id(word, starts_sentence));
                }
                starts_sentence = word.ends_with(SENTENCE_ENDINGS);
            }
            self.count(&sequence, weight);
        }
    }

    fn word_id(&mut self, word: &str, starts_sentence: bool) -> u32 {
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

    fn count(&mut self, sequence: &[u32], weight: f32) {
        for end in 1..sequence.len() {
            for width in 1..ORDER.min(end + 1) {
                let context = sequence[end - width..end].to_vec();
                let next = sequence[end];
                let known = self.followers.entry(context).or_default();
                match known.iter_mut().find(|(id, _)| *id == next) {
                    Some((_, total)) => *total += weight,
                    None => known.push((next, weight)),
                }
            }
        }
    }

    pub(super) fn continuation(&self, line: &str, min_share: f32) -> Option<String> {
        let words: Vec<&str> = line.split_whitespace().collect();
        let (typed, partial) = match words.split_last() {
            Some((last, before)) if !line.ends_with(char::is_whitespace) => (before, last.to_lowercase()),
            _ => (words.as_slice(), String::new()),
        };
        if typed.is_empty() && partial.is_empty() {
            return None;
        }
        let mut context: Vec<u32> = std::iter::once(LINE_START)
            .chain(typed.iter().map(|word| self.ids.get(&word.to_lowercase()).copied().unwrap_or(UNKNOWN_WORD)))
            .collect();
        let typed_partial_chars = partial.chars().count();
        let mut partial = partial;
        let mut chosen: Vec<&str> = Vec::new();
        let mut confidence = 1.;
        let mut single_source_words = 0;
        let mut ends_sentence = false;
        while chosen.len() < MAX_SUGGESTED_WORDS && !ends_sentence {
            let Some(next) = self.best_next(&context, &partial) else { break };
            confidence *= next.confidence;
            single_source_words += usize::from(next.has_single_source);
            if next.weight < MIN_EVIDENCE_WEIGHT || confidence < min_share || single_source_words > MAX_SINGLE_SOURCE_WORDS {
                break;
            }
            let surface = self.surfaces[next.id as usize].as_str();
            chosen.push(surface);
            ends_sentence = surface.ends_with(SENTENCE_ENDINGS);
            context.push(next.id);
            partial.clear();
        }
        if !ends_sentence {
            while chosen.last().is_some_and(|word| DANGLING_WORDS.contains(&word.to_lowercase().as_str())) {
                chosen.pop();
            }
        }
        let (first, rest) = chosen.split_first()?;
        let mut suggestion: String = first.chars().skip(typed_partial_chars).collect();
        for word in rest {
            suggestion.push(' ');
            suggestion.push_str(word);
        }
        Some(suggestion).filter(|suggestion| !suggestion.trim().is_empty())
    }

    fn best_next(&self, context: &[u32], partial: &str) -> Option<NextWord> {
        (1..ORDER.min(context.len() + 1)).rev().find_map(|width| {
            let key = &context[context.len() - width..];
            if key.contains(&UNKNOWN_WORD) {
                return None;
            }
            let candidates: Vec<&(u32, f32)> = self
                .followers
                .get(key)?
                .iter()
                .filter(|(id, _)| self.lowercase_words[*id as usize].starts_with(partial))
                .collect();
            let total: f32 = candidates.iter().map(|(_, weight)| weight).sum();
            let &&(id, weight) = candidates.iter().max_by(|left, right| left.1.total_cmp(&right.1))?;
            let penalty = if width == 1 && context.len() > 1 { SINGLE_WORD_CONTEXT_PENALTY } else { 1. };
            Some(NextWord { id, weight, confidence: penalty * weight / total, has_single_source: total <= SENT_PROMPT_WEIGHT })
        })
    }
}

fn is_unlearnable(word: &str) -> bool {
    word.chars().count() > MAX_WORD_CHARS || looks_secret(word)
}

fn looks_secret(word: &str) -> bool {
    let token = word.trim_matches(|character: char| !character.is_ascii_alphanumeric());
    if SECRET_PREFIXES.iter().any(|prefix| token.starts_with(prefix)) && token.len() > 12 {
        return true;
    }
    let is_opaque = token.chars().all(|character| character.is_ascii_alphanumeric() || "+/=_-".contains(character));
    let has_digit = token.chars().any(|character| character.is_ascii_digit());
    let has_letter = token.chars().any(|character| character.is_ascii_alphabetic());
    token.len() >= MIN_OPAQUE_TOKEN_CHARS && is_opaque && has_digit && has_letter
}

#[cfg(test)]
mod tests {
    use super::{PromptModel, looks_secret};

    fn sent(prompts: &[&str]) -> Vec<String> {
        prompts.iter().map(|prompt| (*prompt).to_owned()).collect()
    }

    #[test]
    fn long_text_continues_with_the_phrase_the_user_writes_most() {
        let model = PromptModel::trained(&sent(&[
            "depois disso rode os testes e me mostre o resultado real",
            "corrija o bug, rode os testes e confira o build.\nObrigado",
            "no fim rode os testes e confira o build. Depois commite",
        ]));
        let long_text = "Ajuste o layout da barra lateral para mostrar as sessões arquivadas e no final rode os testes ";
        assert_eq!(model.continuation(long_text, 0.4).as_deref(), Some("e confira o build."));
        assert_eq!(model.continuation("Antes de tudo, me mostre o res", 0.4).as_deref(), Some("ultado real"));
    }

    #[test]
    fn a_capital_at_the_start_of_a_sentence_does_not_leak_into_the_middle() {
        let model = PromptModel::trained(&sent(&["Zarpe de novo. Zarpe agora", "depois zarpe o navio", "Zarpe o navio agora"]));
        assert_eq!(model.surfaces[model.ids["zarpe"] as usize], "zarpe");
        assert_eq!(model.continuation("primeiro ancore, depois zarpe ", 0.).as_deref(), Some("o navio agora"));
    }

    #[test]
    fn a_new_user_gets_suggestions_from_the_seed_prompts() {
        let model = PromptModel::trained(&[]);
        assert!(model.continuation("Escreva testes ", 0.).is_some());
        assert!(model.continuation("Write tests ", 0.).is_some());
        assert_eq!(model.continuation("", 0.), None);
        assert_eq!(model.continuation("   ", 0.), None);
    }

    #[test]
    fn learning_a_sent_prompt_changes_the_next_suggestion() {
        let mut model = PromptModel::trained(&[]);
        let before = model.continuation("zarpe o navio ", 0.);
        model.learn_sent("zarpe o navio rumo ao porto norte");
        assert_eq!(before, None);
        assert_eq!(model.continuation("zarpe o navio ", 0.4).as_deref(), Some("rumo ao porto norte"));
        assert_eq!(model.continuation("Zarpe o navio rumo ao p", 0.4).as_deref(), Some("orto norte"));
        model.learn_sent("zarpe a escuna e depois volte para o cais antes da maré baixar");
        assert_eq!(model.continuation("zarpe a escuna ", 0.4).as_deref(), Some("e depois volte"));
    }

    #[test]
    fn unsure_continuations_and_secrets_are_not_suggested() {
        let model = PromptModel::trained(&sent(&[
            "use a chave sk-proj-abcdefghijklmnop123456 no teste",
            "quero zarpar para lisboa",
            "quero zarpar para recife",
        ]));
        assert_eq!(model.continuation("quero zarpar para ", 0.6), None);
        assert!(model.continuation("quero zarpar para ", 0.4).is_some());
        assert_eq!(model.continuation("use a chave ", 0.4), None);
        assert!(looks_secret("ghp_0123456789abcdefghij"));
        assert!(looks_secret("3f9a7c1e5b2d4086a1c3e5f7091b2d4f"));
        assert!(!looks_secret("prompt_suggestions.rs"));
        assert!(!looks_secret("desenvolvimento"));
    }
}
