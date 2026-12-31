use std::collections::{BTreeMap, HashMap, HashSet};

use serde::Deserialize;
use serde_json::Value;

use super::{basename, dirname, is_inside, relative, resolve};

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub directory: bool,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct RootFolder {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub repository: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Root,
    Folder,
    File,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub kind: Kind,
    pub path: String,
    pub name: String,
    pub depth: usize,
    pub hint: Option<String>,
    pub root: Option<usize>,
}

pub fn tree_rows(
    roots: &[RootFolder],
    children: &HashMap<String, Vec<FileEntry>>,
    expanded: &HashSet<String>,
    visible: &dyn Fn(&str) -> bool,
) -> Vec<Row> {
    struct FileTree<'a> {
        children: &'a HashMap<String, Vec<FileEntry>>,
        expanded: &'a HashSet<String>,
        visible: &'a dyn Fn(&str) -> bool,
    }

    fn walk(path: &str, depth: usize, FileTree { children, expanded, visible }: FileTree<'_>, rows: &mut Vec<Row>) {
        for child in children.get(path).map_or(&[][..], Vec::as_slice) {
            if !visible(&child.path) {
                continue;
            }
            rows.push(Row {
                kind: if child.directory { Kind::Folder } else { Kind::File },
                path: child.path.clone(),
                name: child.name.clone(),
                depth,
                hint: None,
                root: None,
            });
            if child.directory && expanded.contains(&child.path) {
                walk(&child.path, depth + 1, FileTree { children, expanded, visible }, rows);
            }
        }
    }
    let mut rows = Vec::new();
    for (index, root) in roots.iter().enumerate() {
        rows.push(Row {
            kind: Kind::Root,
            path: root.path.clone(),
            name: root.name.clone(),
            depth: 0,
            hint: None,
            root: Some(index),
        });
        if root.available && expanded.contains(&root.path) {
            walk(&root.path, 1, FileTree { children, expanded, visible }, &mut rows);
        }
    }
    rows
}

pub fn flat_rows(paths: &[String], root: &str) -> Vec<Row> {
    paths
        .iter()
        .map(|path| {
            let shown = relative(path, root);
            Row {
                kind: Kind::File,
                path: resolve(path, root),
                name: basename(shown).to_owned(),
                depth: 0,
                hint: Some(if shown.contains('/') { dirname(shown).to_owned() } else { String::new() }),
                root: None,
            }
        })
        .collect()
}

pub fn ancestors(path: &str, roots: &[RootFolder]) -> Vec<String> {
    let Some(root) = roots.iter().find(|root| is_inside(path, &root.path)) else { return Vec::new() };
    let mut folders = Vec::new();
    let mut parent = dirname(path);
    while is_inside(parent, &root.path) {
        folders.insert(0, parent.to_owned());
        parent = dirname(parent);
    }
    folders.insert(0, root.path.clone());
    folders
}

pub fn type_ahead(rows: &[Row], from: Option<usize>, typed: &str) -> Option<usize> {
    let wanted = typed.to_lowercase();
    let len = rows.len() as isize;
    let from = from.map_or(-1, |from| from as isize);
    let start = if typed.chars().count() > 1 { from } else { from + 1 };
    (0..len)
        .map(|offset| ((start + offset) % len + len) as usize % len as usize)
        .find(|&index| rows[index].name.to_lowercase().starts_with(&wanted))
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Repo {
    pub branch: Option<String>,
    pub marks: BTreeMap<String, char>,
    pub ignored: HashSet<String>,
}

pub fn read_status(status_json: &Value) -> Option<Repo> {
    let marks = status_json.get("marks")?.as_object()?;
    Some(Repo {
        branch: status_json.get("branch").and_then(Value::as_str).map(str::to_owned),
        marks: marks
            .iter()
            .filter_map(|(path, mark)| Some((path.clone(), mark.as_str()?.chars().next()?)))
            .collect(),
        ignored: status_json
            .get("ignored")
            .and_then(Value::as_array)
            .map(|list| {
                list.iter()
                    .filter_map(Value::as_str)
                    .map(|path| path.trim_end_matches(['/', '\\']).to_owned())
                    .collect()
            })
            .unwrap_or_default(),
    })
}

pub fn file_decorations<'a>(repos: impl IntoIterator<Item = &'a Repo>) -> (HashMap<String, char>, HashMap<String, usize>) {
    let mut marks = HashMap::new();
    let mut folders: HashMap<String, usize> = HashMap::new();
    for repo in repos {
        for (path, mark) in &repo.marks {
            if marks.contains_key(path) {
                continue;
            }
            marks.insert(path.clone(), *mark);
            let mut child = path.as_str();
            let mut parent = dirname(child);
            while !parent.is_empty() && parent != child {
                *folders.entry(parent.to_owned()).or_default() += 1;
                child = parent;
                parent = dirname(child);
            }
        }
    }
    (marks, folders)
}

pub fn is_ignored(path: &str, ignored: &HashSet<String>) -> bool {
    let mut current = path;
    let mut below = "";
    while !current.is_empty() && current != below {
        if ignored.contains(current) {
            return true;
        }
        below = current;
        current = dirname(current);
    }
    false
}
