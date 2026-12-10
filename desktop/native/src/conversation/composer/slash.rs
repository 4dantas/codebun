use serde_json::Value;

use crate::conversation::agent::context::field;
use crate::host::model::SlashCommand;

pub fn commands<'a>(text: &str, catalog: &'a [SlashCommand]) -> Vec<&'a SlashCommand> {
    let Some(rest) = text.strip_prefix('/') else { return Vec::new() };
    if !rest.chars().all(|c| c.is_ascii_alphabetic() || c == '-') {
        return Vec::new();
    }
    let prefix = text.to_ascii_lowercase();
    let mut found: Vec<_> = catalog.iter().filter(|command| command.name.starts_with(&prefix)).collect();
    found.sort_by_key(|command| command.name != prefix);
    found
}

#[derive(Debug, PartialEq)]
pub struct Extra {
    pub label: String,
    pub description: String,
    pub skill: bool,
    pub insertion: String,
    pub start: usize,
}

fn items<'a>(value: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    value.get(key).and_then(Value::as_array).into_iter().flatten()
}

const SKILL_SEARCH_PREFIX: &str = "/skills ";
const MAX_SUGGESTIONS: usize = 30;

fn skill_search(query: &str, resources: &Value) -> Vec<Extra> {
    let terms: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
    items(resources, "skills")
        .filter(|item| {
            let searchable = format!("{} {}", field(item, "name"), field(item, "description")).to_lowercase();
            terms.iter().all(|term| searchable.contains(term))
        })
        .map(|item| Extra {
            label: field(item, "trigger").to_owned(),
            description: field(item, "description").to_owned(),
            skill: true,
            insertion: format!("{} ", field(item, "trigger")),
            start: 0,
        })
        .collect()
}

pub fn extras(before: &str, resources: &Value, catalog: &[SlashCommand]) -> Vec<Extra> {
    if let Some(query) = before.strip_prefix(SKILL_SEARCH_PREFIX) {
        return skill_search(query, resources);
    }
    let word = |rest: &str| rest.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    let starts = |item: &Value, prefix: &str| field(item, "name").to_lowercase().starts_with(prefix);
    let extra = |label: &str, item: &Value, skill: bool, start: usize| Extra {
        label: label.to_owned(),
        description: field(item, "description").to_owned(),
        skill,
        insertion: format!("{label} "),
        start,
    };
    if let Some(rest) = before.strip_prefix('/').filter(|rest| word(rest)) {
        let prefix = rest.to_lowercase();
        let own = |item: &Value| catalog.iter().any(|command| command.name.strip_prefix('/') == Some(field(item, "name")));
        let wanted = |item: &&Value| starts(item, &prefix) && !own(item);
        return items(resources, "commands")
            .filter(wanted)
            .map(|item| extra(&format!("/{}", field(item, "name")), item, false, 0))
            .chain(items(resources, "skills").filter(wanted).map(|item| extra(field(item, "trigger"), item, true, 0)))
            .take(MAX_SUGGESTIONS)
            .collect();
    }
    let Some(at) = before.rfind(['$', '/']) else { return Vec::new() };
    let rest = &before[at + 1..];
    if !word(rest) || !before[..at].chars().next_back().is_none_or(char::is_whitespace) {
        return Vec::new();
    }
    let prefix = rest.to_lowercase();
    items(resources, "skills")
        .filter(|item| starts(item, &prefix))
        .take(MAX_SUGGESTIONS)
        .map(|item| extra(field(item, "trigger"), item, true, at))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::{SlashCommand, commands, extras};
    use serde_json::json;

    #[test]
    fn a_slash_word_offers_commands_and_a_dollar_offers_skills() {
        let catalog: Vec<SlashCommand> = serde_json::from_value(json!([
            { "name": "/model", "description": {"pt": "", "en": ""}, "argumentHint": {"pt": "", "en": ""}, "opensMenu": true, "showInPalette": true },
            { "name": "/mode", "description": {"pt": "", "en": ""}, "argumentHint": {"pt": "", "en": ""}, "opensMenu": true, "showInPalette": true },
            { "name": "/help", "description": {"pt": "", "en": ""}, "argumentHint": {"pt": "", "en": ""}, "opensMenu": true, "showInPalette": true },
        ])).unwrap();
        assert_eq!(commands("/mode", &catalog)[0].name, "/mode");
        assert!(commands("/mo", &catalog).iter().any(|command| command.name == "/model"));
        assert!(commands("/mode plan", &catalog).is_empty() && commands("oi /mode", &catalog).is_empty());
        let resources = json!({
            "commands": [{"name": "compact"}, {"name": "help"}],
            "skills": [{"name": "commit", "trigger": "$commit"}],
        });
        let found: Vec<_> = extras("/", &resources, &catalog).into_iter().map(|entry| entry.label).collect();
        assert_eq!(found, ["/compact", "$commit"]);
        let dollar = extras("use $com", &resources, &catalog);
        assert_eq!((dollar[0].insertion.as_str(), dollar[0].start), ("$commit ", 4));
        assert!(extras("a$com", &resources, &catalog).is_empty() && extras("$com x", &resources, &catalog).is_empty());
    }

    #[test]
    fn a_slash_after_text_offers_skills_only() {
        let resources = json!({
            "commands": [{"name": "compact"}],
            "skills": [{"name": "commit", "trigger": "/commit"}, {"name": "compose", "trigger": "/compose"}],
        });
        let found = extras("revise isso /com", &resources, &[]);
        assert_eq!(found.iter().map(|entry| entry.label.as_str()).collect::<Vec<_>>(), ["/commit", "/compose"]);
        assert!(found.iter().all(|entry| entry.skill && entry.start == 12));
        assert!(extras("src/com", &resources, &[]).is_empty());
    }

    #[test]
    fn the_skills_command_searches_skills_by_name_and_description() {
        let resources = json!({
            "skills": [
                {"name": "commit", "trigger": "$commit", "description": "Write a commit message"},
                {"name": "humanizer", "trigger": "$humanizer", "description": "Rewrite AI-sounding text"},
            ],
        });
        assert!(commands("/skills ", &[]).is_empty());
        assert_eq!(extras("/skills ", &resources, &[]).len(), 2);
        let found = extras("/skills rewrite text", &resources, &[]);
        assert_eq!((found[0].label.as_str(), found[0].insertion.as_str(), found[0].start), ("$humanizer", "$humanizer ", 0));
        assert_eq!(found.len(), 1);
    }
}
