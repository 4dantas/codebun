use std::collections::{HashMap, HashSet};
use std::time::Instant;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::*;
use serde_json::Value;

use super::model::{
    FileEntry, Kind, Repo, RootFolder, Row, ancestors, basename, dirname, file_decorations, is_ignored, is_inside,
};
use super::operations::top_level_paths;
use super::search::{Replaced, Search};
use super::storage::Storage;
use super::{ExplorerPreferences, text};
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

mod dialogs;
mod file_actions;
mod keyboard;
mod listing;
mod move_picker;
mod rows;
mod view;


pub enum ExplorerEvent {
    Open { path: String, preview: bool, focus_editor: bool },
    Moved { from: String, to: String },
    Trash(Vec<String>),
    Refresh,
    Width(f32),
}

impl EventEmitter<ExplorerEvent> for Explorer {}

#[derive(Clone, PartialEq)]
enum Directory {
    Loading,
    Ready,
    Error(String),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Editing {
    Rename,
    File,
    Folder,
}

#[derive(Clone)]
enum ListLine {
    Row(Row),
    Loading(usize),
    Failed { depth: usize, path: String, name: String, message: String },
    New { depth: usize, folder: bool },
}

#[derive(Clone)]
struct Dragged {
    path: String,
    name: String,
}

impl Render for Dragged {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        div()
            .px(px(8.))
            .py(px(2.))
            .rounded(theme.radius_sm)
            .bg(theme.overlay)
            .border_1()
            .border_color(theme.line)
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(theme.fg)
            .child(self.name.clone())
    }
}

pub struct Explorer {
    model: Entity<Model>,
    storage: Storage,
    workspace: String,
    pub roots: Vec<RootFolder>,
    active_root: Option<String>,
    welcome: bool,
    children: HashMap<String, Vec<FileEntry>>,
    directories: HashMap<String, Directory>,
    listing_generations: HashMap<String, u64>,
    expanded: HashSet<String>,
    repos: HashMap<String, Repo>,
    git: bool,
    pub current: Option<String>,
    pub dirty: HashSet<String>,
    pub problems: HashMap<String, (u64, u64)>,
    cursor: Option<String>,
    pending_reveal: Option<String>,
    selection: Vec<String>,
    anchor: Option<String>,
    query: Entity<InputState>,
    results: Option<Result<Vec<String>, String>>,
    search: Option<Task<()>>,
    changed_only: bool,
    is_replacing: bool,
    project_search: Entity<Search>,
    show_ignored: bool,
    editing: Option<(Editing, String)>,
    name: Option<Entity<InputState>>,
    clipboard: Option<(Vec<String>, bool)>,
    busy: bool,
    drop_target: Option<String>,
    type_ahead_buffer: (String, Instant),
    focus: FocusHandle,
    weak_self: WeakEntity<Self>,
    scroll: UniformListScrollHandle,
    lines: Vec<ListLine>,
    _subscriptions: Vec<Subscription>,
}

fn workspace_from_snapshot(store: &crate::host::store::Store) -> (String, Vec<RootFolder>, Option<String>, bool) {
    let workspace = store.snapshot.pointer("/conversation/workspace").cloned().unwrap_or(Value::Null);
    let roots = workspace
        .get("folders")
        .cloned()
        .and_then(|folders| serde_json::from_value::<Vec<RootFolder>>(folders).ok())
        .unwrap_or_default();
    let welcome = store.snapshot.get("welcome").and_then(Value::as_bool).unwrap_or(false);
    (
        workspace.get("id").and_then(Value::as_str).unwrap_or_default().to_owned(),
        roots,
        workspace.get("activeRootId").and_then(Value::as_str).map(str::to_owned),
        welcome,
    )
}

struct WorkspaceState {
    workspace: String,
    roots: Vec<RootFolder>,
    active: Option<String>,
    welcome: bool,
    git: bool,
}

impl Explorer {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let query = cx.new(|cx| InputState::new(window, cx));
        let filter_changes = cx.subscribe_in(&query, window, |this, _, event: &InputEvent, window, cx| {
            if let InputEvent::Change = event {
                this.changed_only = false;
                this.selection.clear();
                this.search(window, cx);
            }
        });
        let model_events = cx.subscribe_in(&model, window, Self::on_workspace_snapshot_changed);
        let project_search = cx.new(|cx| Search::new(model.clone(), window, cx));
        let replacements = cx.subscribe(&project_search, |_, _, _: &Replaced, cx| cx.emit(ExplorerEvent::Refresh));
        let mut this = Self {
            model: model.clone(),
            storage: Storage::default(),
            workspace: String::new(),
            roots: Vec::new(),
            active_root: None,
            welcome: false,
            children: HashMap::new(),
            directories: HashMap::new(),
            listing_generations: HashMap::new(),
            expanded: HashSet::new(),
            repos: HashMap::new(),
            git: false,
            current: None,
            dirty: HashSet::new(),
            problems: HashMap::new(),
            cursor: None,
            pending_reveal: None,
            selection: Vec::new(),
            anchor: None,
            query,
            results: None,
            search: None,
            changed_only: false,
            is_replacing: false,
            project_search,
            show_ignored: false,
            editing: None,
            name: None,
            clipboard: None,
            busy: false,
            drop_target: None,
            type_ahead_buffer: (String::new(), Instant::now()),
            focus: cx.focus_handle(),
            weak_self: cx.entity().downgrade(),
            scroll: UniformListScrollHandle::new(),
            lines: Vec::new(),
            _subscriptions: vec![filter_changes, model_events, replacements],
        };
        let (workspace, roots, active, welcome) = workspace_from_snapshot(&model.read(cx).store);
        let git = git_on(&model.read(cx).store.snapshot);
        this.adopt(WorkspaceState { workspace, roots, active, welcome, git }, window, cx);
        this
    }

    fn on_workspace_snapshot_changed(&mut self, model: &Entity<Model>, event: &ModelEvent, window: &mut Window, cx: &mut Context<Self>) {
        if let ModelEvent::Changed(changed) = event
            && changed.snapshot
        {
            let (workspace, roots, active_root, is_welcome) = workspace_from_snapshot(&model.read(cx).store);
            let is_git_enabled = git_on(&model.read(cx).store.snapshot);
            let has_workspace_changed = workspace != self.workspace || roots != self.roots || active_root != self.active_root;
            if has_workspace_changed || is_welcome != self.welcome || is_git_enabled != self.git {
                self.adopt(
                    WorkspaceState { workspace, roots, active: active_root, welcome: is_welcome, git: is_git_enabled },
                    window,
                    cx,
                );
            }
        }
    }

    fn ui_locale(&self, cx: &App) -> &'static str {
        self.model.read(cx).store.locale()
    }

    fn tree_key(&self) -> String {
        format!("codebun.files.tree.{}", self.workspace)
    }

    fn adopt(
        &mut self,
        WorkspaceState { workspace, roots, active, welcome, git }: WorkspaceState,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let is_new_workspace = workspace != self.workspace;
        self.workspace = workspace;
        self.roots = if welcome { Vec::new() } else { roots };
        self.active_root = active;
        self.welcome = welcome;
        self.git = git;
        let ui_locale = self.ui_locale(cx);
        self.query.update(cx, |query, cx| query.set_placeholder(text::filter_placeholder(ui_locale), window, cx));
        if is_new_workspace {
            self.children.clear();
            self.directories.clear();
            self.selection.clear();
            self.repos.clear();
            self.changed_only = false;
            self.results = None;
            self.editing = None;
            self.name = None;
            self.query.update(cx, |query, cx| query.set_value("", window, cx));
            self.expanded = match self.storage.get(&self.tree_key()) {
                Value::Array(paths) => paths.iter().filter_map(Value::as_str).map(str::to_owned).collect(),
                _ => self.roots.iter().filter(|root| root.available).map(|root| root.path.clone()).collect(),
            };
        }
        let root = self.active_root().cloned();
        self.project_search.update(cx, |search, cx| search.set_root(root, cx));
        self.refresh(window, cx);
    }

    #[cfg(test)]
    pub fn focus_filter(&self, window: &mut Window, cx: &mut App) {
        self.query.focus_handle(cx).focus(window, cx);
    }

    #[cfg(test)]
    pub fn filter_text(&self, cx: &App) -> String {
        self.query.read(cx).value().to_string()
    }

    fn active_root(&self) -> Option<&RootFolder> {
        self.roots.iter().find(|root| Some(&root.id) == self.active_root.as_ref())
    }

    pub fn replace(&mut self, on: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.query.update(cx, |query, cx| query.set_value("", window, cx));
        self.results = None;
        self.is_replacing = on;
        if on {
            let root = self.active_root().cloned();
            let dirty = self.dirty.clone();
            self.project_search.update(cx, |search, cx| {
                search.dirty = dirty;
                search.set_root(root, cx);
                search.focus(window, cx);
            });
        }
        self.rebuild(cx);
    }

    pub fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let expanded: Vec<String> = self.expanded.iter().cloned().collect();
        self.load(expanded, cx);
        self.read_git(cx);
        if !self.query.read(cx).value().trim().is_empty() {
            self.search(window, cx);
        }
        if self.is_replacing {
            self.project_search.update(cx, |search, cx| search.search(cx));
        }
        self.rebuild(cx);
    }

    pub fn set_dirty(&mut self, dirty: HashSet<String>, cx: &mut Context<Self>) {
        self.project_search.update(cx, |search, cx| {
            search.dirty = dirty.clone();
            cx.notify();
        });
        self.dirty = dirty;
    }

    fn row_index(&self, path: &str) -> Option<usize> {
        self.lines.iter().position(|line| matches!(line, ListLine::Row(row) if row.path == path))
    }

    fn row_list(&self) -> Vec<Row> {
        self.lines.iter().filter_map(|line| if let ListLine::Row(row) = line { Some(row.clone()) } else { None }).collect()
    }

    pub fn set_current(&mut self, path: Option<String>, follow: bool, cx: &mut Context<Self>) {
        if self.current == path {
            return;
        }
        self.current = path.clone();
        self.cursor = path.clone();
        self.selection = path.iter().cloned().collect();
        self.anchor = path.clone();
        if follow && let Some(path) = path {
            let folders = ancestors(&path, &self.roots);
            self.expand(&folders, true, cx);
        }
        cx.notify();
    }

    #[cfg(test)]
    pub fn is_naming(&self) -> bool {
        self.editing.is_some()
    }

    #[cfg(test)]
    pub fn chosen_for_file_actions(&self) -> Vec<String> {
        self.selection_or_row(None)
    }

    #[cfg(test)]
    pub fn selected_and_focused(&self, window: &Window) -> (Vec<String>, bool) {
        (self.selection.clone(), self.focus.is_focused(window))
    }

    pub fn reveal(&mut self, path: &str, window: &mut Window, cx: &mut Context<Self>) {
        self.query.update(cx, |query, cx| query.set_value("", window, cx));
        self.results = None;
        self.changed_only = false;
        let folders = ancestors(path, &self.roots);
        self.expand(&folders, true, cx);
        self.cursor = Some(path.to_owned());
        self.pending_reveal = Some(path.to_owned());
        self.scroll_to_pending_reveal();
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn scroll_to_pending_reveal(&mut self) {
        if let Some(index) = self.pending_reveal.as_deref().and_then(|path| self.row_index(path)) {
            self.scroll.scroll_to_item(index, ScrollStrategy::Center);
            self.pending_reveal = None;
        }
    }

    fn openable(&self, row: &Row) -> bool {
        row.kind != Kind::Root || row.root.and_then(|index| self.roots.get(index)).is_some_and(|root| root.available)
    }

    fn activate(&mut self, row: &Row, focus_editor: bool, cx: &mut Context<Self>) {
        self.cursor = Some(row.path.clone());
        if row.kind != Kind::File {
            if self.openable(row) {
                let open = !self.expanded.contains(&row.path);
                self.expand(std::slice::from_ref(&row.path), open, cx);
            }
        } else if self.mark(&row.path) != Some('D') {
            let preview = cx.try_global::<ExplorerPreferences>().is_some_and(|preferences| preferences.preview_tabs);
            cx.emit(ExplorerEvent::Open { path: row.path.clone(), preview, focus_editor });
        }
        cx.notify();
    }

    fn mark(&self, path: &str) -> Option<char> {
        self.repos.values().find_map(|repo| repo.marks.get(path).copied())
    }

    fn folder_of(&self, row: Option<&Row>) -> Option<String> {
        match row {
            None => self.active_root().map(|root| root.path.clone()),
            Some(row) if row.kind == Kind::File => Some(dirname(&row.path).to_owned()),
            Some(row) => Some(row.path.clone()),
        }
    }

    fn draft_under(&self, path: &str) -> Option<String> {
        self.storage.draft_paths().find(|draft| draft == path || is_inside(draft, path))
    }

    fn unsaved_under(&self, path: &str) -> Option<String> {
        self.dirty.iter().find(|unsaved| *unsaved == path || is_inside(unsaved, path)).cloned()
    }

    fn visible_selection(&self) -> Vec<String> {
        self.selection.iter().filter(|path| self.row_index(path).is_some()).cloned().collect()
    }

    fn selection_or_row(&self, row: Option<&Row>) -> Vec<String> {
        let paths = match row {
            Some(row) if !self.selection.contains(&row.path) => vec![row.path.clone()],
            _ if !self.selection.is_empty() => self.visible_selection(),
            Some(row) => vec![row.path.clone()],
            None => Vec::new(),
        };
        top_level_paths(&paths.into_iter().filter(|path| !self.roots.iter().any(|root| root.path == *path)).collect::<Vec<_>>())
    }

    fn select(&mut self, row: &Row, shift: bool, toggle: bool, cx: &mut Context<Self>) {
        let rows = self.row_list();
        if shift && let Some(anchor) = &self.anchor {
            let end = rows.iter().position(|other| other.path == row.path).unwrap_or(0);
            let start = rows.iter().position(|other| other.path == *anchor).unwrap_or(end);
            self.selection = rows[start.min(end)..=start.max(end)].iter().map(|other| other.path.clone()).collect();
        } else if toggle {
            self.selection = self.visible_selection();
            if let Some(position) = self.selection.iter().position(|path| *path == row.path) {
                self.selection.remove(position);
            } else {
                self.selection.push(row.path.clone());
            }
            self.anchor = Some(row.path.clone());
        } else {
            self.selection = vec![row.path.clone()];
            self.anchor = Some(row.path.clone());
        }
        self.cursor = Some(row.path.clone());
        cx.notify();
    }

}

fn git_on(snapshot: &Value) -> bool {
    snapshot.pointer("/features/git").and_then(Value::as_bool).unwrap_or(false)
}

fn parse_entries(reply: Value) -> Result<Vec<FileEntry>, String> {
    serde_json::from_value(reply).map_err(|error| error.to_string())
}
