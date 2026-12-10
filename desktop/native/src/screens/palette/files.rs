
use serde::Deserialize;
use serde_json::Value;

use crate::host::local_state::{read_unbounded_state_key, workspace_state_directory};
use crate::screens::files::model::{read_panes, relative};

#[derive(Clone, Debug, Deserialize)]
pub struct TextMatch {
    pub path: String,
    pub line: u32,
    #[serde(default)]
    pub column: u32,
    pub text: String,
}

#[derive(Default)]
pub struct Found {
    pub active: Option<String>,
    pub recent: Vec<String>,
    pub paths: (String, Vec<String>),
    pub text: (String, Vec<TextMatch>),
    pub symbols: super::symbols::Symbols,
}

impl Found {
    pub fn stored(snapshot: &Value) -> Self {
        let workspace = &snapshot["conversation"]["workspace"];
        let key = format!("codebun.files.tabs.{}", workspace["id"].as_str().unwrap_or_default());
        let stored = workspace_state_directory().and_then(|directory| read_unbounded_state_key(&directory, &key)).unwrap_or(Value::Null);
        let root = match workspace["folders"].as_array().map(Vec::as_slice) {
            Some([only]) => only["path"].as_str(),
            _ => None,
        };
        Self::of(&stored, root)
    }

    fn of(stored: &Value, root: Option<&str>) -> Self {
        let panes = read_panes(stored);
        let active = panes.active_tab().map(str::to_owned);
        let mut recent = panes.all_tabs();
        recent.reverse();
        recent.splice(0..0, active.clone());
        let mut seen = std::collections::HashSet::new();
        recent.retain(|path| seen.insert(path.clone()));
        if let Some(root) = root {
            recent = recent.iter().map(|path| relative(path, root).to_owned()).collect();
        }
        Self { active, recent, ..Self::default() }
    }
}

pub fn file_query(text: &str) -> (&str, Option<u32>) {
    let mut parts = text.splitn(2, ':');
    let name = parts.next().unwrap_or_default();
    let Some(rest) = parts.next() else { return (text, None) };
    let line = rest.split(':').next().unwrap_or_default();
    match line.is_empty() || line.bytes().all(|b| b.is_ascii_digit()) {
        true => (name, line.parse().ok().filter(|line| *line > 0)),
        false => (text, None),
    }
}

#[cfg(test)]
mod tests {
    use super::{Found, file_query};
    use crate::design::format::{basename, dirname};
    use serde_json::json;

    #[test]
    fn a_name_may_carry_a_line() {
        assert_eq!(file_query("a.ts:12:3"), ("a.ts", Some(12)));
        assert_eq!(file_query("a.ts:"), ("a.ts", None));
        assert_eq!(file_query("a:b"), ("a:b", None));
        assert_eq!((basename("src/x/"), dirname("src/x/"), dirname("a")), ("x", "src", ""));
    }

    #[test]
    fn the_open_tabs_are_the_recent_files() {
        let stored = json!({"groups": [{"tabs": ["/w/a", "/w/b", "/w/c"], "active": "/w/b"}]});
        let found = Found::of(&stored, Some("/w"));
        assert_eq!(found.active.as_deref(), Some("/w/b"));
        assert_eq!(found.recent, ["b", "c", "a"]);
    }
}
