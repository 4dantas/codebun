use super::{Composer, field, mention_at, pick};
use crate::design::fuzzy::fold;
use std::ops::Range;

const CATEGORY_PREFIX_LENGTH: usize = 3;

#[derive(Debug, PartialEq)]
pub(super) struct FeatureMention {
    pub name: &'static str,
    pub token_id: &'static str,
    glyph: &'static str,
    devices: [&'static str; 2],
}

pub(super) const COPILOTO: FeatureMention = FeatureMention {
    name: "Copiloto",
    token_id: "feature:computer-control",
    glyph: "MousePointer2",
    devices: ["Tela, mouse e teclado", "Screen, mouse and keyboard"],
};

pub(super) const AUTOPILOT: FeatureMention = FeatureMention {
    name: "Autopiloto",
    token_id: "feature:autopilot",
    glyph: "Monitor",
    devices: ["Uma tela só do agente", "A screen of its own for the agent"],
};

pub(super) const FEATURES: [&FeatureMention; 2] = [&COPILOTO, &AUTOPILOT];

fn category(locale: &str) -> &'static str {
    pick(locale, "Funcionalidade", "Feature")
}

impl FeatureMention {
    pub(super) fn label(&self) -> String {
        format!("@{}", self.name)
    }

    pub(super) fn suggestion(&self, locale: &str) -> (&'static str, String, String) {
        let [portuguese, english] = self.devices;
        let detail = format!("{} · {}", category(locale), pick(locale, portuguese, english));
        (self.glyph, self.name.to_owned(), detail)
    }

    pub(super) fn matches_query(&self, query: &str, locale: &str) -> bool {
        self.name.get(..query.len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case(query))
            || (query.chars().count() >= CATEGORY_PREFIX_LENGTH && fold(category(locale)).starts_with(&fold(query)))
    }

    pub(super) fn ranges(&self, draft: &str, references: &[Range<usize>]) -> Vec<Range<usize>> {
        let mut mentions = Vec::new();
        for (start, _) in draft.match_indices('@') {
            if !starts_word(&draft[..start]) {
                continue;
            }
            let tail = &draft[start + 1..];
            let name = tail.strip_prefix(' ').unwrap_or(tail);
            let Some(token) = name.get(..self.name.len()).filter(|token| token.eq_ignore_ascii_case(self.name)) else { continue };
            let after = &name[token.len()..];
            let ends_sentence = after.strip_prefix('.').is_some_and(|tail| tail.is_empty() || tail.starts_with(char::is_whitespace));
            if !after.is_empty() && !ends_sentence && !after.starts_with(char::is_whitespace) && !after.starts_with([',', ':', '!', '?']) {
                continue;
            }
            let end = draft.len() - after.len();
            if is_prose(&draft[..start]) && !references.iter().any(|held| start < held.end && end > held.start) {
                mentions.push(start..end);
            }
        }
        mentions
    }
}

impl Composer {
    pub(super) fn offers_feature(&self, feature: &FeatureMention, draft: &str) -> bool {
        let can_use = if *feature == AUTOPILOT { self.view.can_use_autopilot } else { self.view.can_control_computer };
        can_use
            && !draft.trim_start().starts_with('/')
            && !self.attachments.iter().any(|attachment| field(attachment, "name").eq_ignore_ascii_case(feature.name))
    }

    pub(super) fn mention_query<'a>(&self, draft: &'a str, caret: usize) -> Option<(usize, &'a str)> {
        mention_at(draft, caret).or_else(|| {
            let before = draft.get(..caret)?;
            let (prefix, query) = before.rsplit_once("@ ")?;
            let is_offered = FEATURES.into_iter()
                .any(|feature| feature.matches_query(query, &self.view.locale) && self.offers_feature(feature, draft));
            if query.is_empty() || !is_offered || !starts_word(prefix) {
                return None;
            }
            Some((prefix.len(), query))
        })
    }
}

fn starts_word(prefix: &str) -> bool {
    prefix.is_empty() || prefix.ends_with(char::is_whitespace)
}

pub(super) fn is_prose(prefix: &str) -> bool {
    let line = prefix.rsplit('\n').next().unwrap_or_default();
    !line.trim_start().starts_with('>')
        && line.matches('`').count().is_multiple_of(2)
        && prefix.matches("```").count().is_multiple_of(2)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_copiloto_by_localized_category_without_taking_short_file_queries() {
        for (locale, query) in [("pt", "func"), ("en", "FEAT"), ("es", "funcionalidad"), ("fr", "fonctionnalite"), ("de", "funk")] {
            assert!(COPILOTO.matches_query(query, locale));
            assert!(!COPILOTO.matches_query("f", locale));
        }
        assert!(!COPILOTO.matches_query("funcionalidade.rs", "pt"));
    }

    #[test]
    fn ignores_examples_in_quotes_and_code_blocks() {
        let draft = "> @Copiloto leia\n```text\n@Copiloto veja\n```\n`oi @Copiloto olá`\nUse @Copiloto.";
        assert_eq!(COPILOTO.ranges(draft, &[]), [draft.rfind('@').unwrap()..draft.len() - 1]);
    }

    #[test]
    fn matches_the_name_without_claiming_similar_files_or_emails() {
        assert!(COPILOTO.matches_query("", "pt"));
        assert!(COPILOTO.matches_query("CoPi", "pt"));
        assert!(!COPILOTO.matches_query("copiloto.rs", "pt"));
        let draft = "Olá @Copiloto, @ copiloto teste@Copiloto @Copiloto.rs @Copiloto-2 @Copiloto/ @Copiloto";
        let tokens: Vec<_> = COPILOTO.ranges(draft, &[]).into_iter().map(|range| &draft[range]).collect();
        assert_eq!(tokens, ["@Copiloto", "@ copiloto", "@Copiloto"]);
    }

    #[test]
    fn autopilot_is_found_by_its_own_name_and_leaves_copiloto_alone() {
        assert!(AUTOPILOT.matches_query("auto", "pt") && !COPILOTO.matches_query("auto", "pt"));
        let draft = "Use @Autopiloto e @Copiloto";
        let tokens: Vec<_> = AUTOPILOT.ranges(draft, &[]).into_iter().map(|range| &draft[range]).collect();
        assert_eq!(tokens, ["@Autopiloto"]);
    }
}
