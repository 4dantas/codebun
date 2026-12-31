use crate::design::WindowScope;
use std::collections::HashSet;
use std::time::Duration;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::notification::Notification;
use gpui_kit::*;
use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use serde_json::{Value, json};

use super::model::{RootFolder, resolve};
use super::text;
use crate::host::model::Model;

mod review;
mod view;

const MAX_MATCHES: usize = 100;
const QUERY_LIMIT: usize = 200;
const REPLACEMENT_LIMIT: usize = 100_000;

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Match {
    pub path: String,
    pub line: u32,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize)]
struct PlanFile {
    path: String,
    before: String,
    after: String,
}

#[derive(Clone, Debug, Deserialize)]
struct Plan {
    id: String,
    files: Vec<PlanFile>,
    replaced: u32,
}

#[derive(Clone, Debug, Deserialize)]
struct Receipt {
    id: String,
    paths: Vec<String>,
}

pub fn grouped(matches: &[Match], excluded_paths: &HashSet<String>) -> Vec<(String, Vec<Match>)> {
    let mut files: Vec<(String, Vec<Match>)> = Vec::new();
    for found in matches.iter().filter(|found| !excluded_paths.contains(&found.path)) {
        match files.iter_mut().find(|(path, _)| *path == found.path) {
            Some((_, rows)) => rows.push(found.clone()),
            None => files.push((found.path.clone(), vec![found.clone()])),
        }
    }
    files
}

actions!(project_search, [ToggleRegex, ToggleCase]);

type SearchKey = (String, String, bool, bool);

pub fn highlighter(query: &str, is_regex: bool, is_case_sensitive: bool) -> Option<Regex> {
    let mut chars = query.chars();
    let mut has_uppercase = false;
    while let Some(c) = chars.next() {
        if is_regex && c == '\\' {
            chars.next();
        } else {
            has_uppercase |= c.is_uppercase();
        }
    }
    let source = if is_regex { query.to_owned() } else { regex::escape(query) };
    RegexBuilder::new(&source).case_insensitive(!is_case_sensitive && !has_uppercase).build().ok()
}

fn first_match_range(line: &str, query: &Regex) -> Option<std::ops::Range<usize>> {
    query.find_iter(line).find(|found| !found.is_empty()).map(|found| found.range())
}

pub struct Search {
    model: Entity<Model>,
    root: Option<RootFolder>,
    query: Entity<InputState>,
    replacement: Entity<InputState>,
    result: Option<(SearchKey, Result<Vec<Match>, String>)>,
    regex: bool,
    match_case: bool,
    excluded_files: HashSet<String>,
    fetch: Option<Task<()>>,
    busy: bool,
    review: Option<(String, Plan)>,
    receipt: Option<Receipt>,
    error: Option<String>,
    pub dirty: HashSet<String>,
    _subscriptions: Vec<Subscription>,
}

pub struct Replaced;

impl EventEmitter<Replaced> for Search {}

impl Search {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let ui_locale = model.read(cx).store.locale();
        let query = cx.new(|cx| InputState::new(window, cx).placeholder(text::search_find(ui_locale)));
        let replacement = cx.new(|cx| InputState::new(window, cx).placeholder(text::replace_with(ui_locale)));
        let query_changed = cx.subscribe_in(&query, window, |this, _, event: &InputEvent, _, cx| {
            if let InputEvent::Change = event {
                this.excluded_files.clear();
                this.search(cx);
            }
        });
        let replacement_changed = cx.subscribe_in(&replacement, window, |_, _, event: &InputEvent, _, cx| {
            if let InputEvent::Change = event {
                cx.notify();
            }
        });
        Self {
            model,
            root: None,
            query,
            replacement,
            result: None,
            regex: false,
            match_case: false,
            excluded_files: HashSet::new(),
            fetch: None,
            busy: false,
            review: None,
            receipt: None,
            error: None,
            dirty: HashSet::new(),
            _subscriptions: vec![query_changed, replacement_changed],
        }
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        self.query.focus_handle(cx).focus(window, cx);
    }

    fn ui_locale(&self, cx: &App) -> &'static str {
        self.model.read(cx).store.locale()
    }

    pub fn set_root(&mut self, root: Option<RootFolder>, cx: &mut Context<Self>) {
        if root.as_ref().map(|root| &root.id) == self.root.as_ref().map(|root| &root.id) {
            return;
        }
        self.root = root;
        self.review = None;
        self.receipt = None;
        self.error = None;
        self.load_last_replacement(cx);
        self.search(cx);
    }

    fn typed(&self, cx: &App) -> String {
        self.query.read(cx).value().trim().chars().take(QUERY_LIMIT).collect()
    }

    fn scope(&self, cx: &App) -> SearchKey {
        let root = self.root.as_ref().map(|root| root.id.clone()).unwrap_or_default();
        (root, self.typed(cx), self.regex, self.match_case)
    }

    fn toggle(&mut self, regex: bool, cx: &mut Context<Self>) {
        if self.busy {
            return;
        }
        if regex {
            self.regex = !self.regex;
        } else {
            self.match_case = !self.match_case;
        }
        self.excluded_files.clear();
        self.error = None;
        self.search(cx);
    }

    pub fn search(&mut self, cx: &mut Context<Self>) {
        self.fetch = None;
        cx.notify();
        let scope = self.scope(cx);
        if scope.0.is_empty() || scope.1.chars().count() < 2 {
            return;
        }
        self.fetch = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(Duration::from_millis(250)).await;
            let Ok(task) = this.update(cx, |this, cx| {
                let input = json!({ "query": scope.1, "rootId": scope.0, "regex": scope.2, "matchCase": scope.3 });
                this.model.read(cx).call("searchText", input, cx)
            }) else {
                return;
            };
            let rows = task.await.and_then(|matches_json| serde_json::from_value::<Vec<Match>>(matches_json).map_err(|error| error.to_string()));
            this.update(cx, |this, cx| {
                this.result = Some((scope, rows));
                cx.notify();
            })
            .ok();
        }));
    }

    fn load_last_replacement(&mut self, cx: &mut Context<Self>) {
        let Some(id) = self.root.as_ref().map(|root| root.id.clone()) else { return };
        let task = self.model.read(cx).call("replaceLatest", json!({ "rootId": id }), cx);
        cx.spawn(async move |this, cx| {
            let reply = task.await;
            this.update(cx, |this, cx| {
                if this.root.as_ref().map(|root| &root.id) != Some(&id) {
                    return;
                }
                match reply {
                    Ok(receipt_json) => this.receipt = serde_json::from_value(receipt_json).ok(),
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn files(&self, cx: &App) -> Option<Vec<(String, Vec<Match>)>> {
        let (scope, rows) = self.result.as_ref()?;
        (*scope == self.scope(cx)).then(|| rows.as_ref().ok().map(|rows| grouped(rows, &self.excluded_files))).flatten()
    }

    fn has_dirty<'a>(&self, mut paths: impl Iterator<Item = &'a str>) -> bool {
        let root = self.root.as_ref().map(|root| root.path.clone()).unwrap_or_default();
        let storage = super::storage::Storage::default();
        paths.any(|path| {
            let absolute = resolve(path, &root);
            self.dirty.contains(&absolute) || storage.read_draft(&absolute).is_some()
        })
    }

    fn plan_choices_key(&self, cx: &App) -> String {
        let mut excluded_paths: Vec<&String> = self.excluded_files.iter().collect();
        excluded_paths.sort();
        format!("{:?}", (self.scope(cx), self.replacement.read(cx).value().as_ref(), excluded_paths))
    }

    fn run_replacement_request(
        &mut self,
        name: &'static str,
        input: Value,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
        on_reply: impl FnOnce(&mut Self, Result<Value, String>, &mut Window, &mut Context<Self>) + 'static,
    ) {
        if self.busy {
            return;
        }
        self.busy = true;
        self.error = None;
        let task = self.model.read(cx).call(name, input, cx);
        cx.spawn_in(window, async move |this, cx| {
            let reply = task.await;
            this.update_in(cx, |this, window, cx| {
                this.busy = false;
                if let Err(error) = &reply {
                    this.error = Some(error.clone());
                }
                on_reply(this, reply, window, cx);
                cx.notify();
            })
            .ok();
        })
        .detach();
        cx.notify();
    }

    fn preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let (Some(files), Some(root)) = (self.files(cx), self.root.clone()) else { return };
        if files.is_empty() || self.has_dirty(files.iter().map(|(path, _)| path.as_str())) {
            return;
        }
        let choices = self.plan_choices_key(cx);
        let replacement: String = self.replacement.read(cx).value().chars().take(REPLACEMENT_LIMIT).collect();
        let input = json!({
            "rootId": root.id,
            "query": self.typed(cx),
            "replacement": replacement,
            "paths": files.iter().map(|(path, _)| path).collect::<Vec<_>>(),
            "regex": self.regex,
            "matchCase": self.match_case,
        });
        self.run_replacement_request("replacePreview", input, WindowScope { window, cx }, move |this, answer, window, cx| {
            let Ok(replacement_reply) = answer else { return };
            if this.plan_choices_key(cx) != choices {
                return;
            }
            match serde_json::from_value(replacement_reply) {
                Ok(plan) => this.prepare_review(choices, plan, window, cx),
                Err(error) => this.error = Some(error.to_string()),
            }
        });
    }

    fn apply(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ui_locale = self.ui_locale(cx);
        let (Some((choices, plan)), Some(root)) = (self.review.clone(), self.root.clone()) else { return };
        if choices != self.plan_choices_key(cx) {
            self.error = Some(text::search_changed(ui_locale).into());
            return cx.notify();
        }
        if self.has_dirty(plan.files.iter().map(|file| file.path.as_str())) {
            self.error = Some(text::search_dirty(ui_locale).into());
            return cx.notify();
        }
        let id = root.id.clone();
        self.run_replacement_request(
            "replaceApply",
            json!({ "rootId": root.id, "id": plan.id }),
            WindowScope { window, cx },
            move |this, answer, window, cx| {
                let Ok(replacement_reply) = answer else { return };
                if this.root.as_ref().map(|root| &root.id) == Some(&id) {
                    this.receipt = serde_json::from_value(replacement_reply.clone()).ok();
                    this.review = None;
                    window.close_dialog(cx);
                }
                let count = |key: &str| replacement_reply[key].as_u64().unwrap_or(0);
                window.push_notification(
                    Notification::info(text::occurrences_in_files(count("replaced"), count("files"), ui_locale)),
                    cx,
                );
                cx.emit(Replaced);
                this.search(cx);
            },
        );
    }

    fn undo(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ui_locale = self.ui_locale(cx);
        let (Some(receipt), Some(root)) = (self.receipt.clone(), self.root.clone()) else { return };
        if self.has_dirty(receipt.paths.iter().map(String::as_str)) {
            self.error = Some(text::search_dirty(ui_locale).into());
            return cx.notify();
        }
        self.run_replacement_request(
            "replaceUndo",
            json!({ "rootId": root.id, "id": receipt.id }),
            WindowScope { window, cx },
            move |this, answer, window, cx| {
                if answer.is_err() {
                    return this.load_last_replacement(cx);
                }
                this.receipt = None;
                window.push_notification(Notification::info(text::search_undone(ui_locale)), cx);
                cx.emit(Replaced);
                this.search(cx);
            },
        );
    }

}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::{Match, grouped, highlighter, first_match_range};

    #[test]
    fn matches_group_by_file() {
        let found = |path: &str, line| Match { path: path.into(), line, text: String::new() };
        let all = [found("b", 1), found("a", 2), found("b", 3), found("c", 1)];
        let files = grouped(&all, &HashSet::from(["c".to_owned()]));
        assert_eq!(files.iter().map(|(path, rows)| (path.as_str(), rows.len())).collect::<Vec<_>>(), [("b", 2), ("a", 1)]);
    }

    #[test]
    fn the_match_is_marked_as_the_search_reads_it() {
        let at = |line: &str, query: &str, regex, case| highlighter(query, regex, case).and_then(|query| first_match_range(line, &query));
        assert_eq!(at("let Foo = foo;", "foo", false, false), Some(4..7));
        assert_eq!(at("let foo = Foo;", "Foo", false, false), Some(10..13));
        assert_eq!(at("let Foo = foo;", "foo", false, true), Some(10..13));
        assert_eq!(at("ação AÇÃO", "ÇÃO", false, false), Some(8..13));
        assert_eq!(at("a.c abc", "a.c", false, false), Some(0..3));
        assert_eq!(at("x abc", "a.c", true, false), Some(2..5));
        assert_eq!(at("FOO bar", "foo\\S*", true, false), Some(0..3));
        assert_eq!(at("abc", "x*", true, false), None);
        assert_eq!(at("abc", "(", true, false), None);
    }
}
