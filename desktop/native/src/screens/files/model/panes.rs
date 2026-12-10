use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::path_after_move;

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Group {
    pub tabs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preview: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Panes {
    pub groups: Vec<Group>,
    pub focused: usize,
}

impl Default for Panes {
    fn default() -> Self {
        Self { groups: vec![Group::default()], focused: 0 }
    }
}

fn read_group(group_json: &Value) -> Group {
    let tabs: Vec<String> = group_json
        .get("tabs")
        .and_then(Value::as_array)
        .map(|tabs| tabs.iter().filter_map(Value::as_str).map(str::to_owned).collect())
        .unwrap_or_default();
    let active = group_json
        .get("active")
        .and_then(Value::as_str)
        .filter(|active| tabs.iter().any(|tab| tab == active))
        .map(str::to_owned)
        .or_else(|| tabs.first().cloned());
    Group { tabs, active, preview: None }
}

pub fn read_panes(raw: &Value) -> Panes {
    let groups = match raw.get("groups").and_then(Value::as_array) {
        Some(groups) if !groups.is_empty() => groups.iter().map(read_group).collect(),
        _ => vec![read_group(raw)],
    };
    let focused = raw.get("focused").and_then(Value::as_u64).unwrap_or(0) as usize;
    normalize(groups, focused)
}

fn normalize(groups: Vec<Group>, focused: usize) -> Panes {
    let previously_focused = focused.min(groups.len().saturating_sub(1));
    let mut kept = Vec::new();
    let mut focus = 0;
    for (index, group) in groups.into_iter().enumerate() {
        if group.tabs.is_empty() {
            continue;
        }
        if index == previously_focused {
            focus = kept.len();
        }
        kept.push(group);
    }
    if kept.is_empty() {
        kept.push(Group::default());
    }
    Panes { groups: kept, focused: focus }
}

impl Panes {
    pub fn all_tabs(&self) -> Vec<String> {
        self.groups.iter().flat_map(|group| group.tabs.iter().cloned()).collect()
    }

    pub fn active_tab(&self) -> Option<&str> {
        self.groups.get(self.focused)?.active.as_deref()
    }

    pub fn pane_of(&self, path: &str) -> Option<usize> {
        self.groups.iter().position(|group| group.tabs.iter().any(|tab| tab == path))
    }

    pub fn open(&self, paths: &[String]) -> Panes {
        let mut next = self.clone();
        for path in paths {
            let index = next.pane_of(path).unwrap_or(next.focused);
            let group = &mut next.groups[index];
            if !group.tabs.contains(path) {
                group.tabs.push(path.clone());
            }
            group.active = Some(path.clone());
            if group.preview.as_deref() == Some(path) {
                group.preview = None;
            }
            next.focused = index;
        }
        next
    }

    pub fn close(&self, closed: &[String]) -> Panes {
        let groups = self
            .groups
            .iter()
            .map(|group| {
                let remains_open = |tab: &String| !closed.contains(tab);
                let position = group.active.as_ref().and_then(|active| group.tabs.iter().position(|tab| tab == active));
                let active = match (position, &group.active) {
                    (Some(position), Some(active)) if !remains_open(active) => group.tabs[position..]
                        .iter()
                        .find(|tab| remains_open(tab))
                        .or_else(|| group.tabs[..position].iter().rev().find(|tab| remains_open(tab)))
                        .cloned(),
                    _ => group.active.clone(),
                };
                Group {
                    tabs: group.tabs.iter().filter(|tab| remains_open(tab)).cloned().collect(),
                    active,
                    preview: group.preview.clone().filter(|preview| remains_open(preview)),
                }
            })
            .collect();
        normalize(groups, self.focused)
    }

    pub fn preview(&self, path: &str, dirty: &HashSet<String>) -> Panes {
        if self.pane_of(path).is_some() {
            return self.show(path);
        }
        let mut next = self.clone();
        let group = &mut next.groups[next.focused];
        if let Some(preview) = group.preview.take() {
            if dirty.contains(&preview) {
                group.preview = Some(preview);
            } else {
                group.tabs.retain(|tab| *tab != preview);
            }
        }
        group.tabs.push(path.to_owned());
        group.active = Some(path.to_owned());
        group.preview = Some(path.to_owned());
        next
    }

    pub fn pin(&self, path: &str) -> Panes {
        let mut next = self.clone();
        for group in &mut next.groups {
            if group.preview.as_deref() == Some(path) {
                group.preview = None;
            }
        }
        next
    }

    pub fn show(&self, path: &str) -> Panes {
        let Some(at) = self.pane_of(path) else { return self.clone() };
        let mut next = self.clone();
        next.groups[at].active = Some(path.to_owned());
        next.focused = at;
        next
    }

    pub fn split(&self, path: Option<&str>) -> Panes {
        let Some(path) = path.or(self.active_tab()).map(str::to_owned) else { return self.clone() };
        let Some(from) = self.pane_of(&path) else { return self.clone() };
        let other = if from == 0 { 1 } else { 0 };
        let mut groups = self.groups.clone();
        let source = Panes { groups: vec![groups[from].clone()], focused: 0 }.close(std::slice::from_ref(&path));
        groups[from] = source.groups.into_iter().next().unwrap_or_default();
        if groups.len() <= other {
            groups.push(Group::default());
        }
        let target = &mut groups[other];
        if !target.tabs.contains(&path) {
            target.tabs.push(path.clone());
        }
        target.active = Some(path);
        normalize(groups, other)
    }

    pub fn step(&self, step: isize) -> Panes {
        let Some(group) = self.groups.get(self.focused) else { return self.clone() };
        let Some(active) = &group.active else { return self.clone() };
        let len = group.tabs.len() as isize;
        let position = group.tabs.iter().position(|tab| tab == active).map_or(-1, |position| position as isize);
        let next = group.tabs[((position + step) % len + len) as usize % len as usize].clone();
        self.show(&next)
    }

    pub fn renamed(&self, from: &str, to: &str, kept: &HashSet<String>) -> Panes {
        let rename = |path: &String| if kept.contains(path) { path.clone() } else { path_after_move(path, from, to) };
        let mut next = self.clone();
        for group in &mut next.groups {
            group.tabs = group.tabs.iter().map(rename).collect();
            group.active = group.active.as_ref().map(rename);
            group.preview = group.preview.as_ref().map(rename);
        }
        next
    }
}
