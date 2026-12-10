use serde_json::Value;

pub(crate) use crate::design::format::abbreviate_home;

pub(crate) fn split_path(path: &str) -> (&str, &str) {
    path.rsplit_once('/').unwrap_or(("", path))
}

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct Recent {
    pub path: String,
    pub name: String,
    pub place: String,
}

pub(crate) fn recent_entries(recent: &[String], open: &[&str]) -> Vec<Recent> {
    recent
        .iter()
        .filter(|path| !open.contains(&path.as_str()))
        .map(|path| {
            let (dir, name) = split_path(path);
            Recent {
                path: path.clone(),
                name: name.strip_suffix(".code-workspace").unwrap_or(name).to_owned(),
                place: abbreviate_home(dir),
            }
        })
        .collect()
}

pub(crate) fn open_paths(snapshot: &Value) -> Vec<&str> {
    let workspace = &snapshot["conversation"]["workspace"];
    workspace["source"].as_str().or_else(|| workspace["folders"][0]["path"].as_str()).into_iter().collect()
}
