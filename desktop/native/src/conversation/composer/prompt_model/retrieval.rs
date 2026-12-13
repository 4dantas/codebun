use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::sync::LazyLock;

const TERM_SATURATION: f32 = 1.2;
const LENGTH_NORMALIZATION: f32 = 0.75;
const MAX_DOCUMENT_TERMS: usize = 128;
const MAX_QUERY_TERMS: usize = 32;
const MIN_WORD_CHARS: usize = 2;
const MAX_WORD_CHARS: usize = 48;
const MIN_PLURAL_CHARS: usize = 4;
const IRRELEVANT_WORDS: &str = "\
    ao aos as com como da das de do dos ela ele em entre era essa esse esta estao estar este eu foi ha isso isto ja la \
    mais mas me meu minha muito na nao nas no nos nossa nosso num numa os ou para pela pelas pelo pelos por porque pra \
    qual quando que quem sao se sem ser seu sua sobre so tambem te tem tenho ter um uma umas uns vai vou voce \
    an and are at be been but by can could did do does for from had has have he her his how if in into is it its just \
    me my not of on or our she should so some than that the their them then there these they this those to us was we \
    were what when where which who why will with would you your";

#[derive(Default)]
pub(crate) struct TopicIndex {
    documents: Vec<Document>,
}

#[derive(Default)]
struct Document {
    term_counts: Vec<(u64, u32)>,
    word_count: u32,
}

impl Document {
    fn from_text(text: &str) -> Self {
        let mut counts = HashMap::new();
        let mut word_count = 0;
        for term in relevant_terms(text) {
            *counts.entry(term).or_insert(0) += 1;
            word_count += 1;
        }
        let mut term_counts: Vec<_> = counts.into_iter().collect();
        if term_counts.len() > MAX_DOCUMENT_TERMS {
            term_counts.select_nth_unstable_by_key(MAX_DOCUMENT_TERMS, |&(term, count)| (std::cmp::Reverse(count), term));
            term_counts.truncate(MAX_DOCUMENT_TERMS);
            term_counts.shrink_to_fit();
        }
        term_counts.sort_unstable_by_key(|&(term, _)| term);
        Self { term_counts, word_count }
    }

    fn count_of(&self, term: u64) -> u32 {
        self.term_counts.binary_search_by_key(&term, |&(known, _)| known).map_or(0, |position| self.term_counts[position].1)
    }
}

impl TopicIndex {
    pub(crate) fn insert(&mut self, text: &str) {
        self.documents.push(Document::from_text(text));
    }

    pub(crate) fn relevance(&self, query: &str) -> Vec<f32> {
        let weighted_terms = self.weighted_query_terms(query);
        let best_possible: f32 = weighted_terms.iter().map(|&(_, rarity)| rarity * (TERM_SATURATION + 1.)).sum();
        if best_possible == 0. {
            return vec![0.; self.documents.len()];
        }
        let total_words: f32 = self.documents.iter().map(|document| document.word_count as f32).sum();
        let average_words = total_words / self.documents.len() as f32;
        self.documents.iter().map(|document| bm25_score(document, &weighted_terms, average_words) / best_possible).collect()
    }

    fn weighted_query_terms(&self, query: &str) -> Vec<(u64, f32)> {
        let mut seen = HashSet::new();
        relevant_terms(query)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .filter(|&term| seen.insert(term))
            .take(MAX_QUERY_TERMS)
            .filter_map(|term| {
                let matching = self.documents.iter().filter(|document| document.count_of(term) > 0).count();
                (matching > 0).then(|| (term, rarity(self.documents.len(), matching)))
            })
            .collect()
    }
}

fn rarity(document_total: usize, matching_documents: usize) -> f32 {
    let matching = matching_documents as f32;
    (1. + (document_total as f32 - matching + 0.5) / (matching + 0.5)).ln()
}

fn bm25_score(document: &Document, weighted_terms: &[(u64, f32)], average_words: f32) -> f32 {
    let relative_length = document.word_count as f32 / average_words;
    let dampening = TERM_SATURATION * (1. - LENGTH_NORMALIZATION + LENGTH_NORMALIZATION * relative_length);
    weighted_terms
        .iter()
        .map(|&(term, rarity)| {
            let frequency = document.count_of(term) as f32;
            rarity * frequency * (TERM_SATURATION + 1.) / (frequency + dampening)
        })
        .sum()
}

fn relevant_terms(text: &str) -> impl Iterator<Item = u64> {
    static IGNORED: LazyLock<HashSet<&str>> = LazyLock::new(|| IRRELEVANT_WORDS.split_whitespace().collect());
    split_words(text)
        .into_iter()
        .filter(move |word| {
            (MIN_WORD_CHARS..=MAX_WORD_CHARS).contains(&word.chars().count())
                && !IGNORED.contains(word.chars().map(without_accent).collect::<String>().as_str())
        })
        .map(|word| hash_term(&singular(word).chars().map(without_accent).collect::<String>()))
}

fn split_words(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut follows_lowercase = false;
    for character in text.chars().filter(|&character| !is_combining_accent(character)) {
        let starts_camel_case_part = follows_lowercase && character.is_uppercase();
        if (!character.is_alphanumeric() || starts_camel_case_part) && !word.is_empty() {
            words.push(std::mem::take(&mut word));
        }
        if character.is_alphanumeric() {
            word.extend(character.to_lowercase());
        }
        follows_lowercase = character.is_lowercase();
    }
    if !word.is_empty() {
        words.push(word);
    }
    words
}

fn is_combining_accent(character: char) -> bool {
    ('\u{300}'..='\u{36f}').contains(&character)
}

fn without_accent(character: char) -> char {
    match character {
        'á' | 'à' | 'â' | 'ã' | 'ä' => 'a',
        'é' | 'è' | 'ê' | 'ë' => 'e',
        'í' | 'ì' | 'î' | 'ï' => 'i',
        'ó' | 'ò' | 'ô' | 'õ' | 'ö' => 'o',
        'ú' | 'ù' | 'û' | 'ü' => 'u',
        'ç' => 'c',
        'ñ' => 'n',
        other => other,
    }
}

fn singular(word: String) -> String {
    if word.chars().count() < MIN_PLURAL_CHARS || word.ends_with("ss") {
        return word;
    }
    if let Some(stem) = word.strip_suffix("ões") {
        return format!("{stem}ao");
    }
    match word.strip_suffix('s') {
        Some(stem) => stem.to_owned(),
        None => word,
    }
}

fn hash_term(term: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    term.hash(&mut hasher);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::{MAX_DOCUMENT_TERMS, MAX_QUERY_TERMS, TopicIndex};

    fn indexed(texts: &[&str]) -> TopicIndex {
        let mut index = TopicIndex::default();
        for text in texts {
            index.insert(text);
        }
        index
    }

    fn numbered_words(prefix: &str, count: usize) -> String {
        (0..count).map(|number| format!("{prefix}{number} ")).collect()
    }

    #[test]
    fn every_insert_adds_a_scored_document_even_when_empty() {
        let scores = indexed(&["", "ajuste o layout", "   "]).relevance("layout");
        assert_eq!(scores.len(), 3);
        assert_eq!((scores[0], scores[2]), (0., 0.));
        assert!(scores[1] > 0. && scores[1] <= 1.);
    }

    #[test]
    fn nothing_matches_an_empty_index_empty_query_or_irrelevant_words() {
        assert!(TopicIndex::default().relevance("layout").is_empty());
        let index = indexed(&["o que você quer para the build"]);
        assert_eq!(index.relevance(""), [0.]);
        assert_eq!(index.relevance("o que para the você"), [0.]);
        assert_eq!(index.relevance("zarpar"), [0.]);
    }

    #[test]
    fn accents_plurals_and_identifier_styles_match_in_both_languages() {
        let index = indexed(&["revisar as sessões", "fix the failing tests", "rename TopicIndex", "salada"]);
        assert!(index.relevance("sessao")[0] > 0.);
        assert!(index.relevance("sessa\u{303}o")[0] > 0.);
        assert!(index.relevance("test")[1] > 0.);
        assert!(index.relevance("topic_index.rs")[2] > 0.);
        assert_eq!(index.relevance("topic_index.rs")[3], 0.);
    }

    #[test]
    fn documents_about_the_subject_rank_above_passing_mentions() {
        let index = indexed(&[
            "bm25 ranking do índice, ranking bm25",
            "o índice apareceu numa conversa longa sobre barra lateral, cores, fontes, ícones e atalhos",
            "cores da barra lateral",
        ]);
        let scores = index.relevance("ranking bm25 do índice");
        assert!(scores[0] > scores[1] && scores[1] > scores[2]);
        assert!(scores.iter().all(|score| (0. ..=1.).contains(score)));
    }

    #[test]
    fn repeated_late_terms_and_english_plurals_remain_searchable() {
        let long = format!("{} shoes shoes shoes", numbered_words("filler", MAX_DOCUMENT_TERMS + 2));
        assert!(indexed(&[&long]).relevance("shoe")[0] > 0.);
    }

    #[test]
    fn documents_and_queries_are_bounded() {
        let index = indexed(&[&numbered_words("termo", MAX_DOCUMENT_TERMS * 2), "rascunho"]);
        assert_eq!(index.documents[0].term_counts.len(), MAX_DOCUMENT_TERMS);
        let long_subject = format!("rascunho {}", numbered_words("assunto", MAX_QUERY_TERMS));
        assert_eq!(index.relevance(&long_subject)[1], 0.);
        let draft_last = format!("{} rascunho", numbered_words("assunto", MAX_QUERY_TERMS));
        assert!(index.relevance(&draft_last)[1] > 0.);
    }
}
