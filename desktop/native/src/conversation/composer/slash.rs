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
const MAX_SUGGESTIONS: usize = 50;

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

fn match_rank(item: &Value, query: &str) -> Option<u8> {
    let name = field(item, "name").to_lowercase();
    if name == query {
        Some(0)
    } else if name.starts_with(query) {
        Some(1)
    } else if name.contains(query) {
        Some(2)
    } else if field(item, "description").to_lowercase().contains(query) {
        Some(3)
    } else {
        None
    }
}

fn is_typed_name(text: &str) -> bool {
    text.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | ':' | '.'))
}

fn ranked<'a>(found: impl Iterator<Item = (&'a Value, bool)>, query: &str) -> Vec<(&'a Value, bool)> {
    let mut scored: Vec<_> = found.filter_map(|(item, skill)| match_rank(item, query).map(|rank| (rank, item, skill))).collect();
    scored.sort_by_key(|(rank, _, skill)| (*rank, !skill));
    scored.into_iter().take(MAX_SUGGESTIONS).map(|(_, item, skill)| (item, skill)).collect()
}

pub fn extras(before: &str, resources: &Value, catalog: &[SlashCommand]) -> Vec<Extra> {
    if let Some(query) = before.strip_prefix(SKILL_SEARCH_PREFIX) {
        return skill_search(query, resources);
    }
    let extra = |item: &Value, skill: bool, start: usize| {
        let label = if skill { field(item, "trigger").to_owned() } else { format!("/{}", field(item, "name")) };
        Extra { description: field(item, "description").to_owned(), insertion: format!("{label} "), label, skill, start }
    };
    if let Some(rest) = before.strip_prefix('/').filter(|rest| is_typed_name(rest)) {
        let own = |item: &Value| catalog.iter().any(|command| command.name.strip_prefix('/') == Some(field(item, "name")));
        let skills: Vec<&Value> = items(resources, "skills").filter(|item| !own(item)).collect();
        let found_on_disk = |name: &str| skills.iter().any(|skill| field(skill, "name") == name && !field(skill, "path").is_empty());
        let commands = items(resources, "commands").filter(|item| !own(item) && !found_on_disk(field(item, "name")));
        let command_names: Vec<&str> = items(resources, "commands").map(|item| field(item, "name")).collect();
        let distinct_skills = skills.iter().copied().filter(|skill| !field(skill, "path").is_empty() || !command_names.contains(&field(skill, "name")));
        let found = commands.map(|item| (item, false)).chain(distinct_skills.map(|item| (item, true)));
        return ranked(found, &rest.to_lowercase()).into_iter().map(|(item, skill)| extra(item, skill, 0)).collect();
    }
    let Some(at) = before.rfind(['$', '/']) else { return Vec::new() };
    let rest = &before[at + 1..];
    if !is_typed_name(rest) || !before[..at].chars().next_back().is_none_or(char::is_whitespace) {
        return Vec::new();
    }
    ranked(items(resources, "skills").map(|item| (item, true)), &rest.to_lowercase())
        .into_iter()
        .map(|(item, _)| extra(item, true, at))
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
        assert_eq!(found, ["$commit", "/compact"]);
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

    #[test]
    fn the_slash_menu_finds_skills_by_description_ahead_of_unrelated_commands() {
        let mut commands: Vec<_> = (0..80).map(|index| json!({"name": format!("cmd{index}")})).collect();
        commands.extend([json!({"name": "humanizer"}), json!({"name": "compact", "description": "Compact the chat"})]);
        let resources = json!({
            "commands": commands,
            "skills": [
                {"name": "humanizer", "trigger": "/humanizer", "path": "/skills/humanizer", "description": "Rewrite AI-sounding text"},
                {"name": "compact", "trigger": "/compact"},
                {"name": "codex:rescue", "trigger": "/codex:rescue", "description": "Hand a task to Codex"},
            ],
        });
        let labels = |text: &str| extras(text, &resources, &[]).into_iter().map(|entry| (entry.label, entry.skill)).collect::<Vec<_>>();
        assert_eq!(labels("/rewrite"), [("/humanizer".to_owned(), true)]);
        assert_eq!(labels("/compact"), [("/compact".to_owned(), false)]);
        assert_eq!(labels("/codex:"), [("/codex:rescue".to_owned(), true)]);
        assert_eq!(labels("/")[0], ("/humanizer".to_owned(), true));
        assert_eq!(labels("/hu")[0], ("/humanizer".to_owned(), true));
        let dollar = extras("use $rewrite", &resources, &[]);
        assert_eq!((dollar[0].label.as_str(), dollar[0].start), ("/humanizer", 4));
    }
}
