mod blame;
mod call_hierarchy;
mod commands;
mod decorations;
mod editor;
mod editor_commands;
mod editor_state_report;
mod error_lens;
mod explorer;
mod highlights;
mod history;
mod lsp;
pub mod model;
mod navigation;
mod operations;
mod outline;
mod panel;
mod preferences;
mod references;
mod runnables;
mod rename;
mod workspace_edits;
mod recent;
mod review;
mod search;
mod sticky;
pub(crate) mod storage;
pub(crate) mod symbols;
mod tab_strip;
mod test_gutter;
mod test_outcome;
mod text;
mod trash;
mod ui;

use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::notification::Notification;
use gpui_kit::*;
use serde_json::{Value, json};

pub(crate) use self::editor::FileTab;
use self::editor::TabEvent;
pub(crate) use panel::shared_files;
pub(crate) use ui::toggle_icon_button;
use self::explorer::{Explorer, ExplorerEvent};
use self::preferences::{init, set_explorer_preferences, toggle_wrap};
use self::trash::Trash;
use self::model::{Panes, explorer_limits, read_explorer_width, read_panes, resolve, is_inside};
use self::operations::top_level_paths;
use self::storage::Storage;
pub(crate) use crate::shell::screen_requests::DocumentRef;
use crate::host::model::{Model, ModelEvent};
use crate::screens::close_dialog::{Participant, PendingDocument, Unsaved};
use crate::design::theme::Theme;

actions!(files, [Save, SaveAs, CloseTab, ToggleWrap, ReopenTab, NextTab, PreviousTab, SplitEditor, GotoLine, TogglePreview, GotoSymbol, SearchProject]);
actions!(files, [GoBack, GoForward, RecentFiles, RecentPlaces]);
pub use blame::toggle as toggle_blame;
use call_hierarchy::ShowCallHierarchy;
pub(crate) use editor_commands::{EditorCommand, run_in_editor};
pub(crate) use text::call_hierarchy as call_hierarchy_label;
pub use test_outcome::TestRuns;
pub use preferences::{EditorPreferences, ExplorerPreferences, set_editor_preferences};

actions!(files, [GoDefinition, Complete, Hover, FormatDocument, Fold, Unfold, FoldAll, UnfoldAll]);

const EXPLORER_WIDTH_PREFS_KEY: &str = "codebun.files.explorer-width";

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    shared_files(model, window, cx).into()
}

pub fn open_round_changes(model: &Entity<Model>, window: &mut Window, cx: &mut App) {
    init(cx);
    review::open(model, window, cx);
}

pub fn show_recent(places: bool, model: &Entity<Model>, cx: &mut App) {
    init(cx);
    cx.global_mut::<recent::RecentRequest>().0 = Some(places);
    model.update(cx, |model, cx| model.navigate("files", cx));
}

#[derive(Default)]
struct OpenRequests(Vec<DocumentRef>);

impl Global for OpenRequests {}

pub fn open_document(document: DocumentRef, model: &Entity<Model>, cx: &mut App) {
    init(cx);
    cx.global_mut::<OpenRequests>().0.push(document);
    model.update(cx, |model, cx| model.navigate("files", cx));
}

fn pick_files(window: &mut Window, cx: &mut App) {
    let Some(model) = cx.try_global::<CurrentModel>().map(|current| current.0.clone()) else { return };
    pick_and_open(&model, window, cx).detach();
}

pub fn pick_and_open(model: &Entity<Model>, window: &mut Window, cx: &mut App) -> Task<bool> {
    let task = model.read(cx).call("filePick", json!({ "openWorkspace": true }), cx);
    let (handle, model) = (window.window_handle(), model.clone());
    cx.spawn(async move |cx| match task.await {
        Ok(Value::Array(paths)) => cx.update(|cx| {
            for path in paths.iter().filter_map(Value::as_str) {
                open_document(DocumentRef { path: path.to_owned(), line: None, reveal: false }, &model, cx);
            }
            !paths.is_empty()
        }),
        Ok(_) => false,
        Err(error) => {
            handle.update(cx, |_, window, cx| window.push_notification(Notification::error(error), cx)).ok();
            false
        }
    })
}

struct CurrentModel(Entity<Model>);

impl Global for CurrentModel {}

fn is_valid_document_name(name: &str) -> bool {
    let name = name.trim();
    !name.is_empty() && name != "." && name != ".." && !name.chars().any(|c| matches!(c, '/' | '\\') || c.is_control()) && name.len() <= 255
}

struct UnsavedFiles(WeakEntity<Files>);

impl Unsaved for UnsavedFiles {
    fn pending(&self, cx: &App) -> Vec<PendingDocument> {
        let Some(files) = self.0.upgrade() else { return Vec::new() };
        let mut paths: Vec<String> = files.read(cx).dirty.iter().cloned().collect();
        paths.sort();
        paths.into_iter().map(|path| PendingDocument { id: path.clone(), path }).collect()
    }

    fn save(&self, id: &str, window: &mut Window, cx: &mut App) -> Task<bool> {
        let tab = self.0.upgrade().and_then(|files| files.read(cx).tabs.get(id).cloned());
        match tab {
            Some(tab) => tab.update(cx, |tab, cx| tab.save(None, window, cx)),
            None => Task::ready(false),
        }
    }

    fn discard(&self, id: &str, cx: &mut App) -> bool {
        self.0
            .update(cx, |files, cx| {
                if files.tabs.get(id).is_some_and(|tab| !tab.update(cx, |tab, cx| tab.discard_draft(cx))) {
                    return false;
                }
                files.dirty.remove(id);
                files.publish_unsaved_files(cx);
                true
            })
            .unwrap_or(false)
    }
}

#[derive(Clone)]
struct ResizeExplorer;

impl Render for ResizeExplorer {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        Empty
    }
}

pub struct Files {
    model: Entity<Model>,
    storage: Storage,
    workspace: String,
    roots: Vec<String>,
    active_root: String,
    panes: Panes,
    tabs: HashMap<String, Entity<FileTab>>,
    dirty: HashSet<String>,
    explorer: Entity<Explorer>,
    preferred_width: f32,
    available: f32,
    tab_awaiting_close_answer: Option<String>,
    closed_tabs: Vec<String>,
    tab_strips: Vec<ScrollHandle>,
    trash: Option<Trash>,
    references: Option<references::References>,
    call_hierarchy: Option<call_hierarchy::Hierarchy>,
    rename: Option<Entity<rename::Rename>>,
    refactoring: workspace_edits::Refactoring,
    diagnostics: HashMap<String, Vec<Value>>,
    last_disk_refresh: Option<Instant>,
    is_disk_refresh_pending: bool,
    revision: Value,
    is_outline_open: bool,
    is_on_screen: bool,
    focus: FocusHandle,
    navigation: navigation::Navigation,
    editor_state_reporter: editor_state_report::EditorStateReporter,
    _subscriptions: Vec<Subscription>,
}

impl Files {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        review::watch(&model, cx);
        let storage = Storage::default();
        let explorer = cx.new(|cx| Explorer::new(model.clone(), window, cx));
        let explorer_events = cx.subscribe_in(&explorer, window, Self::on_explorer);
        let model_events = cx.subscribe_in(&model, window, Self::on_model);
        let document_requests = cx.observe_global_in::<OpenRequests>(window, |this, window, cx| this.open_requested_documents(window, cx));
        let recent_requests = cx.observe_global_in::<recent::RecentRequest>(window, |this, window, cx| this.take_recent_request(window, cx));
        let editor_requests = cx.observe_global_in::<editor_commands::EditorRequest>(window, |this, window, cx| this.take_editor_request(window, cx));
        let explorer_preferences = cx.observe_global::<ExplorerPreferences>(Self::on_explorer_preferences_changed);
        let activation = cx.observe_window_activation(window, |this, window, cx| {
            if window.is_window_active() {
                this.refresh_from_disk_throttled(window, cx);
            }
        });
        let width = read_explorer_width(&storage.get_with_legacy_key(EXPLORER_WIDTH_PREFS_KEY, "codebun.files"));
        let outline = storage.get("codebun.files.outline").as_bool().unwrap_or(false);
        let mut this = Self {
            model,
            storage,
            workspace: String::new(),
            roots: Vec::new(),
            active_root: String::new(),
            panes: Panes::default(),
            tabs: HashMap::new(),
            dirty: HashSet::new(),
            explorer,
            preferred_width: width,
            available: 0.,
            tab_awaiting_close_answer: None,
            closed_tabs: Vec::new(),
            tab_strips: Vec::new(),
            trash: None,
            references: None,
            call_hierarchy: None,
            rename: None,
            refactoring: Default::default(),
            diagnostics: HashMap::new(),
            last_disk_refresh: None,
            is_disk_refresh_pending: false,
            revision: Value::Null,
            is_outline_open: outline,
            is_on_screen: false,
            focus: cx.focus_handle(),
            navigation: Default::default(),
            editor_state_reporter: Default::default(),
            _subscriptions: vec![explorer_events, model_events, document_requests, explorer_preferences, activation, recent_requests, editor_requests],
        };
        this.initialize_workspace(window, cx);
        this
    }

    fn initialize_workspace(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.adopt_workspace(window, cx);
        self.open_requested_documents(window, cx);
        self.take_recent_request(window, cx);
        self.take_editor_request(window, cx);
        self.request_diagnostics(cx);
        self.is_on_screen = self.model.read(cx).store.ui.view == "files";
        if self.is_on_screen {
            self.focus_active(window, cx);
        }
    }

    fn on_explorer_preferences_changed(&mut self, cx: &mut Context<Self>) {
        if !cx.global::<ExplorerPreferences>().preview_tabs {
            let previews: Vec<String> = self.panes.groups.iter().filter_map(|group| group.preview.clone()).collect();
            let mut panes = self.panes.clone();
            for path in previews {
                panes = panes.pin(&path);
            }
            self.set_panes(panes, cx);
        }
        cx.notify();
    }

    fn open_tab_texts(&self, cx: &App) -> HashMap<String, String> {
        self.tabs.iter().filter_map(|(path, tab)| Some((path.clone(), tab.read(cx).text(cx)?))).collect()
    }

    fn ui_locale(&self, cx: &App) -> &'static str {
        self.model.read(cx).store.locale()
    }

    fn publish_unsaved_files(&mut self, cx: &mut Context<Self>) {
        let dirty = self.dirty.clone();
        self.explorer.update(cx, |explorer, cx| explorer.set_dirty(dirty, cx));
        cx.set_global(Participant(Rc::new(UnsavedFiles(cx.entity().downgrade()))));
        self.report_editor_state_now(cx);
        cx.notify();
    }

    fn tabs_key(&self) -> String {
        format!("codebun.files.tabs.{}", self.workspace)
    }

    fn adopt_workspace(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let snapshot = &self.model.read(cx).store.snapshot;
        let workspace = snapshot.pointer("/conversation/workspace/id").and_then(Value::as_str).unwrap_or_default().to_owned();
        let folders = snapshot.pointer("/conversation/workspace/folders").and_then(Value::as_array).cloned().unwrap_or_default();
        self.roots = folders.iter().filter_map(|folder| folder.get("path").and_then(Value::as_str)).map(str::to_owned).collect();
        let active = snapshot.pointer("/conversation/workspace/activeRootId").and_then(Value::as_str).unwrap_or_default();
        self.active_root = folders
            .iter()
            .find(|folder| folder.get("id").and_then(Value::as_str) == Some(active))
            .and_then(|folder| folder.get("path").and_then(Value::as_str))
            .unwrap_or_default()
            .to_owned();
        if workspace == self.workspace {
            return;
        }
        self.workspace = workspace;
        let dirty = &self.dirty;
        self.tabs.retain(|path, tab| {
            let keep = dirty.contains(path);
            if !keep {
                tab.read(cx).lsp_close(cx);
            }
            keep
        });
        self.tab_awaiting_close_answer = None;
        self.closed_tabs.clear();
        self.references = None;
        self.call_hierarchy = None;
        self.rename = None;
        self.refactoring = Default::default();
        self.panes = read_panes(&self.storage.get(&self.tabs_key()));
        self.load_recent();
        self.load_active_tabs(window, cx);
    }

    fn load_active_tabs(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let shown: Vec<String> = self.panes.groups.iter().filter_map(|group| group.active.clone()).collect();
        for path in shown {
            self.tab_for_path(&path, window, cx);
        }
        self.scroll_to_active_tabs();
        self.reveal_current_in_explorer(cx);
    }

    fn set_panes(&mut self, panes: Panes, cx: &mut Context<Self>) {
        if panes != self.panes {
            if panes.active_tab() != self.panes.active_tab() {
                self.tab_awaiting_close_answer = None;
            }
            self.panes = panes;
            self.storage.set_best_effort(&self.tabs_key(), &serde_json::to_value(&self.panes).unwrap_or_default());
            self.record_cursor(false, cx);
            self.report_editor_state_now(cx);
            cx.notify();
        }
    }

    fn place_panes(&mut self, panes: Panes, window: &mut Window, cx: &mut Context<Self>) {
        self.set_panes(panes, cx);
        self.load_active_tabs(window, cx);
    }

    fn apply_panes(&mut self, panes: Panes, window: &mut Window, cx: &mut Context<Self>) {
        self.place_panes(panes, window, cx);
        self.focus_active(window, cx);
    }

    fn focus_active(&self, window: &mut Window, cx: &mut Context<Self>) {
        match self.panes.active_tab().and_then(|path| self.tabs.get(path)) {
            Some(tab) => {
                let tab = tab.clone();
                window.defer(cx, move |window, cx| tab.update(cx, |tab, cx| tab.focus(window, cx)));
            }
            None => self.focus.focus(window, cx),
        }
    }

    fn came_on_screen(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let shown = self.model.read(cx).store.ui.view == "files";
        if shown && !self.is_on_screen {
            self.refresh_from_disk_throttled(window, cx);
            self.focus_active(window, cx);
        }
        self.is_on_screen = shown;
    }

    fn open(&mut self, paths: Vec<String>, preview: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.show_files(paths, preview, window, cx);
        self.focus_active(window, cx);
    }

    fn show_files(&mut self, paths: Vec<String>, preview: bool, window: &mut Window, cx: &mut Context<Self>) {
        let panes = if preview && paths.len() == 1 { self.panes.preview(&paths[0], &self.dirty) } else { self.panes.open(&paths) };
        self.drop_unlisted_tabs(&panes, cx);
        for path in &paths {
            if let Some(tab) = self.tabs.get(path) {
                tab.update(cx, |tab, cx| tab.reload_if_disk_changed(window, cx));
            }
        }
        self.place_panes(panes, window, cx);
    }

    fn drop_unlisted_tabs(&mut self, panes: &Panes, cx: &mut Context<Self>) {
        let listed: HashSet<String> = panes.all_tabs().into_iter().collect();
        let dirty = &self.dirty;
        self.tabs.retain(|path, tab| {
            let is_kept = listed.contains(path) || dirty.contains(path);
            if !is_kept {
                tab.read(cx).lsp_close(cx);
            }
            is_kept
        });
    }

    fn reveal_current_in_explorer(&mut self, cx: &mut Context<Self>) {
        let current = self.panes.active_tab().map(str::to_owned);
        let follow = cx.global::<ExplorerPreferences>().follow_active;
        self.explorer.update(cx, |explorer, cx| explorer.set_current(current, follow, cx));
    }

    fn open_requested_documents(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if cx.global::<OpenRequests>().0.is_empty() {
            return;
        }
        let requests = std::mem::take(&mut cx.global_mut::<OpenRequests>().0);
        let mut paths = Vec::new();
        let mut goto = None;
        for request in requests {
            let path = resolve(&request.path, &self.active_root);
            if request.reveal {
                self.explorer.update(cx, |explorer, cx| explorer.reveal(&path, window, cx));
            } else {
                if let Some(line) = request.line {
                    goto = Some((path.clone(), line));
                }
                paths.push(path);
            }
        }
        if let Some((path, _)) = &goto {
            paths.retain(|other| other != path);
        }
        if !paths.is_empty() {
            self.open(paths, false, window, cx);
        }
        if let Some((path, line)) = goto {
            self.jump(path, Some((line, 1)), window, cx);
        }
    }

    fn close_tabs(&mut self, paths: Vec<String>, force: bool, window: &mut Window, cx: &mut Context<Self>) {
        let mut gone = Vec::new();
        let mut ask = None;
        for path in paths {
            if force {
                if let Some(tab) = self.tabs.get(&path) {
                    if !tab.update(cx, |tab, cx| tab.discard_draft(cx)) {
                        window.push_notification(Notification::error(text::draft_storage(self.ui_locale(cx))), cx);
                        continue;
                    }
                } else if self.storage.discard_draft(&path).is_err() {
                    window.push_notification(Notification::error(text::draft_storage(self.ui_locale(cx))), cx);
                    continue;
                }
                gone.push(path);
            } else if self.dirty.contains(&path) || self.storage.read_draft(&path).is_some() {
                ask.get_or_insert(path);
            } else {
                gone.push(path);
            }
        }
        let mut panes = self.panes.close(&gone);
        if let Some(ask) = &ask {
            panes = panes.show(ask);
        }
        for path in &gone {
            if let Some(tab) = self.tabs.remove(path) {
                tab.read(cx).lsp_close(cx);
            }
            self.dirty.remove(path);
        }
        self.closed_tabs.extend(gone);
        self.publish_unsaved_files(cx);
        self.apply_panes(panes, window, cx);
        self.tab_awaiting_close_answer = ask;
        cx.notify();
    }

    fn reopen_closed_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.panes.all_tabs();
        while let Some(path) = self.closed_tabs.pop() {
            if !open.contains(&path) {
                self.open(vec![path], false, window, cx);
                break;
            }
        }
    }

    fn close_active(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(path) = self.panes.active_tab().map(str::to_owned) {
            self.close_tabs(vec![path], false, window, cx);
        }
    }

    fn active(&self) -> Option<Entity<FileTab>> {
        self.tabs.get(self.panes.active_tab()?).cloned()
    }

    fn on_tab(&mut self, tab: &Entity<FileTab>, event: &TabEvent, window: &mut Window, cx: &mut Context<Self>) {
        let path = tab.read(cx).path.clone();
        match event {
            TabEvent::Dirty(dirty) => {
                if *dirty {
                    self.dirty.insert(path.clone());
                    self.pin_edited_tab(&path, cx);
                } else {
                    self.dirty.remove(&path);
                }
                self.publish_unsaved_files(cx);
            }
            TabEvent::Reveal(path) => {
                let path = path.clone();
                self.explorer.update(cx, |explorer, cx| explorer.reveal(&path, window, cx));
            }
            TabEvent::SavedCopy(path) => {
                self.open(vec![path.clone()], false, window, cx);
                self.refresh_from_disk(window, cx);
            }
            TabEvent::CodeAction(action) => self.review_code_action(tab, action, window, cx),
            TabEvent::WorkspaceEdits(edits) => self.review_edits(tab, Task::ready(Ok(edits.clone())), window, cx),
            TabEvent::Symbols => cx.notify(),
            TabEvent::Moved { edited } => {
                if self.panes.active_tab() == Some(path.as_str()) {
                    self.record_cursor(*edited, cx);
                    self.report_editor_state_after_pause(cx);
                }
            }
        }
    }

    fn on_explorer(&mut self, _: &Entity<Explorer>, event: &ExplorerEvent, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            ExplorerEvent::Open { path, preview, focus_editor: true } => self.open(vec![path.clone()], *preview, window, cx),
            ExplorerEvent::Open { path, preview, focus_editor: false } => self.show_files(vec![path.clone()], *preview, window, cx),
            ExplorerEvent::Moved { from, to } => self.moved(from, to, window, cx),
            ExplorerEvent::Trash(paths) => {
                if self.trash.as_ref().is_some_and(|trash| trash.busy) || paths.is_empty() {
                    return;
                }
                self.trash = Some(Trash { paths: top_level_paths(paths), ..Trash::default() });
                self.open_trash(window, cx);
            }
            ExplorerEvent::Refresh => self.refresh_from_disk(window, cx),
            ExplorerEvent::Width(width) => {
                let (min, max) = explorer_limits(self.available.max(1.));
                self.set_width(width.clamp(min, max), cx);
            }
        }
    }

    fn moved(&mut self, from: &str, to: &str, window: &mut Window, cx: &mut Context<Self>) {
        let kept: HashSet<String> = self.dirty.iter().filter(|path| *path == from || is_inside(path, from)).cloned().collect();
        if !kept.is_empty() {
            window.push_notification(Notification::info(text::moved_while_editing(self.ui_locale(cx))), cx);
        }
        if self.storage.move_drafts_under(from, to, &kept).is_err() {
            window.push_notification(Notification::error(text::draft_storage(self.ui_locale(cx))), cx);
        }
        let panes = self.panes.renamed(from, to, &kept);
        let tabs = std::mem::take(&mut self.tabs);
        for (path, tab) in tabs {
            if kept.contains(&path) || (path != from && !is_inside(&path, from)) {
                self.tabs.insert(path, tab);
            } else {
                tab.read(cx).lsp_close(cx);
            }
        }
        self.closed_tabs = self.closed_tabs.iter().map(|path| model::path_after_move(path, from, to)).collect();
        self.navigation.history.renamed(from, to);
        self.navigation.recent.renamed(from, to);
        self.apply_panes(panes, window, cx);
    }

    fn on_model(&mut self, model: &Entity<Model>, event: &ModelEvent, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            ModelEvent::Changed(changed) if changed.snapshot => {
                self.adopt_workspace(window, cx);
                let revision = model.read(cx).store.snapshot.get("revision").cloned().unwrap_or(Value::Null);
                if revision != self.revision {
                    self.revision = revision;
                    self.refresh_from_disk_throttled(window, cx);
                }
                self.came_on_screen(window, cx);
                cx.notify();
            }
            ModelEvent::Changed(changed) if changed.ui => {
                self.came_on_screen(window, cx);
                cx.notify();
            }
            ModelEvent::Other(name, payload) if name == "plugin" => {
                if payload["id"] == "lsp" && payload["name"] == "diagnostics" {
                    let notice = &payload["payload"];
                    if notice["workspaceId"].as_str() == Some(&self.workspace)
                        && let (Some(path), Some(items)) = (notice["path"].as_str(), notice["diagnostics"].as_array())
                    {
                        self.diagnostics_for(path.to_owned(), items.clone(), cx);
                    }
                }
            }
            _ => {}
        }
    }

    fn request_diagnostics(&mut self, cx: &mut Context<Self>) {
        let is_lsp_on = self.model.read(cx).store.snapshot.pointer("/features/lsp").and_then(Value::as_bool).unwrap_or(false);
        if !is_lsp_on {
            return;
        }
        let task = self.model.read(cx).call("plugin", json!({ "id": "lsp", "name": "problems", "input": {} }), cx);
        cx.spawn(async move |this, cx| {
            if let Ok(Value::Object(files)) = task.await {
                this.update(cx, |this, cx| {
                    for (path, items) in files {
                        if !this.diagnostics.contains_key(&path)
                            && let Value::Array(items) = items
                        {
                            this.diagnostics_for(path, items, cx);
                        }
                    }
                })
                .ok();
            }
        })
        .detach();
    }

    fn diagnostics_for(&mut self, path: String, items: Vec<Value>, cx: &mut Context<Self>) {
        let count = |severity: u64| items.iter().filter(|diagnostic| diagnostic.get("severity").and_then(Value::as_u64).unwrap_or(1) == severity).count() as u64;
        let counts = (count(1), count(2));
        if let Some(tab) = self.tabs.get(&path) {
            tab.update(cx, |tab, cx| tab.set_diagnostics(&items, cx));
        }
        self.explorer.update(cx, |explorer, cx| {
            explorer.problems.insert(path.clone(), counts);
            cx.notify();
        });
        self.diagnostics.insert(path, items);
    }

    fn refresh_from_disk_throttled(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.model.read(cx).store.ui.view != "files" {
            return;
        }
        let remaining = self.last_disk_refresh.map(|at| Duration::from_secs(1).saturating_sub(at.elapsed())).unwrap_or_default();
        if remaining.is_zero() {
            return self.refresh_from_disk(window, cx);
        }
        if self.is_disk_refresh_pending {
            return;
        }
        self.is_disk_refresh_pending = true;
        cx.spawn_in(window, async move |this, cx| {
            cx.background_executor().timer(remaining).await;
            this.update_in(cx, |this, window, cx| {
                this.is_disk_refresh_pending = false;
                this.refresh_from_disk(window, cx);
            })
            .ok();
        })
        .detach();
    }

    fn refresh_from_disk(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.last_disk_refresh = Some(Instant::now());
        self.explorer.update(cx, |explorer, cx| explorer.refresh(window, cx));
        for path in self.panes.groups.iter().filter_map(|group| group.active.clone()).collect::<Vec<_>>() {
            if let Some(tab) = self.tabs.get(&path) {
                tab.update(cx, |tab, cx| tab.reload_if_disk_changed(window, cx));
            }
        }
    }

    fn set_width(&mut self, width: f32, cx: &mut Context<Self>) {
        let width = width.round();
        if width != self.preferred_width {
            self.preferred_width = width;
            self.storage.set_best_effort(EXPLORER_WIDTH_PREFS_KEY, &json!({ "width": width }));
            cx.notify();
        }
    }

    fn explorer_resizer(&self, theme: &Theme, ui_locale: &'static str, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("files-resize")
            .w(px(4.))
            .ml(px(-2.))
            .mr(px(-2.))
            .h_full()
            .flex_shrink_0()
            .cursor_col_resize()
            .hover(|style| style.bg(theme.accent.opacity(0.4)))
            .tooltip(crate::design::key_badge::tooltip(text::resize(ui_locale)))
            .on_drag(ResizeExplorer, |drag, _, _, cx| cx.new(|_| drag.clone()))
            .on_click(cx.listener(|this, event: &ClickEvent, _, cx| {
                if event.click_count() >= 2 {
                    this.set_width(model::EXPLORER_DEFAULT, cx);
                }
            }))
    }

    fn width_probe(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
                canvas(
                    {
                        let this = cx.entity().downgrade();
                        move |bounds, _, cx| {
                            let width = f32::from(bounds.size.width);
                            this.update(cx, |this, cx| {
                                if width > 0. && (this.available - width).abs() > 0.5 {
                                    this.available = width;
                                    cx.notify();
                                }
                            })
                            .ok();
                        }
                    },
                    |_, _, _, _| {},
                )
                .absolute()
                .size_full()
    }

    fn empty(&self, cx: &App) -> AnyElement {
        let theme = Theme::global(cx);
        let ui_locale = self.ui_locale(cx);
        let hints = [("Ctrl P", text::hint_quick_open(ui_locale)), ("Ctrl O", text::hint_open_file(ui_locale)), ("F7", text::hint_agent(ui_locale))];
        div()
            .flex()
            .flex_col()
            .flex_1()
            .items_center()
            .justify_center()
            .gap(px(12.))
            .child(crate::design::art::spot(crate::design::art::Art::OpenFolder, false, theme))
            .child(div().font_weight(FontWeight::MEDIUM).text_size(theme.text_md.size).line_height(theme.text_md.line).child(text::empty_title(ui_locale)))
            .child(
                div().flex().flex_col().gap(px(6.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).children(hints.map(|(keys, hint)| {
                    div()
                        .flex()
                        .items_center()
                        .gap(px(12.))
                        .child(div().w(px(72.)).flex().justify_end().child(crate::design::key_badge::keys(keys, theme)))
                        .child(hint)
                })),
            )
            .into_any_element()
    }
}

fn with_file_actions(root: Stateful<Div>, cx: &mut Context<Files>) -> Stateful<Div> {
    with_navigation_actions(with_tab_actions(root, cx), cx)
}

fn with_tab_actions(root: Stateful<Div>, cx: &mut Context<Files>) -> Stateful<Div> {
    root
        .on_action(cx.listener(|this, _: &Save, window, cx| {
            if let Some(tab) = this.active() {
                tab.update(cx, |tab, cx| tab.save(None, window, cx)).detach();
            }
        }))
        .on_action(cx.listener(|this, _: &SaveAs, window, cx| {
            if let Some(tab) = this.active() {
                tab.update(cx, |tab, cx| tab.save_as(window, cx));
            }
        }))
        .on_action(cx.listener(|this, _: &CloseTab, window, cx| this.close_active(window, cx)))
        .on_action(cx.listener(|_, _: &ToggleWrap, _, cx| toggle_wrap(cx)))
        .on_action(cx.listener(|this, _: &ReopenTab, window, cx| this.reopen_closed_tab(window, cx)))
        .on_action(cx.listener(|this, _: &NextTab, window, cx| {
            let panes = this.panes.step(1);
            this.apply_panes(panes, window, cx)
        }))
        .on_action(cx.listener(|this, _: &PreviousTab, window, cx| {
            let panes = this.panes.step(-1);
            this.apply_panes(panes, window, cx)
        }))
        .on_action(cx.listener(|this, _: &SplitEditor, window, cx| {
            let panes = this.panes.split(None);
            this.apply_panes(panes, window, cx)
        }))
}

fn with_navigation_actions(root: Stateful<Div>, cx: &mut Context<Files>) -> Stateful<Div> {
    root
        .on_action(cx.listener(|this, _: &GotoLine, window, cx| {
            if let Some(tab) = this.active() {
                tab.update(cx, |tab, cx| tab.open_go_to_line(window, cx));
            }
        }))
        .on_action(cx.listener(|this, _: &GotoSymbol, window, cx| {
            if let Some(tab) = this.active() {
                symbols::go_to_symbol(tab, this.ui_locale(cx), window, cx);
            }
        }))
        .on_action(cx.listener(|this, _: &references::FindReferences, window, cx| this.find_references(window, cx)))
        .on_action(cx.listener(|this, action: &ShowCallHierarchy, window, cx| this.show_call_hierarchy(action, window, cx)))
        .on_action(cx.listener(Files::find_lens_references))
        .on_action(cx.listener(|this, _: &rename::RenameSymbol, window, cx| this.rename_symbol(window, cx)))
        .on_action(cx.listener(|this, _: &GoBack, window, cx| this.travel_history(-1, window, cx)))
        .on_action(cx.listener(|this, _: &GoForward, window, cx| this.travel_history(1, window, cx)))
        .on_mouse_down(MouseButton::Navigate(NavigationDirection::Back), cx.listener(|this, _, window, cx| this.travel_history(-1, window, cx)))
        .on_mouse_down(MouseButton::Navigate(NavigationDirection::Forward), cx.listener(|this, _, window, cx| this.travel_history(1, window, cx)))
        .on_action(cx.listener(|this, _: &RecentFiles, window, cx| this.show_popup(false, window, cx)))
        .on_action(cx.listener(|this, _: &RecentPlaces, window, cx| this.show_popup(true, window, cx)))
        .on_action(cx.listener(|this, _: &SearchProject, window, cx| {
            this.explorer.update(cx, |explorer, cx| explorer.replace(true, window, cx));
        }))
        .on_action(|_: &review::RoundChanges, window, cx| review::open_here(window, cx))
        .on_action(cx.listener(|this, _: &TogglePreview, window, cx| {
            if let Some(tab) = this.active() {
                tab.update(cx, |tab, cx| tab.toggle_preview(window, cx));
            }
        }))
}

impl Render for Files {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let ui_locale = self.ui_locale(cx);
        let (min, max) = if self.available > 0. { explorer_limits(self.available) } else { (model::EXPLORER_MIN, model::EXPLORER_MAX) };
        let width = self.preferred_width.clamp(min, max.max(min));
        let panes: Vec<AnyElement> = if self.panes.all_tabs().is_empty() {
            vec![self.empty(cx)]
        } else {
            (0..self.panes.groups.len()).map(|index| self.pane(index, cx)).collect()
        };
        let root = div().id("files").track_focus(&self.focus);
        let root = if self.tab_awaiting_close_answer.is_some() {
            root.key_context("Files Editor CloseQuestion").on_action(cx.listener(|this, _: &gpui_kit::component::input::Escape, window, cx| {
                if this.should_cancel_close_question(window, cx) {
                    this.cancel_close_question(window, cx);
                    cx.stop_propagation();
                } else {
                    cx.propagate();
                }
            }))
        } else {
            root.key_context("Files Editor")
        };
        with_file_actions(root, cx)
            .size_full()
            .flex()
            .min_w_0()
            .on_drag_move::<ResizeExplorer>(cx.listener(|this, event: &DragMoveEvent<ResizeExplorer>, _, cx| {
                let (min, max) = explorer_limits(this.available.max(1.));
                let x = f32::from(event.event.position.x - event.bounds.left());
                this.set_width(x.clamp(min, max.max(min)), cx);
            }))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_shrink_0()
                    .w(px(width))
                    .h_full()
                    .overflow_hidden()
                    .bg(theme.surface)
                    .border_r_1()
                    .border_color(theme.line_subtle)
                    .child(div().flex_1().min_h_0().child(self.explorer.clone()))
                    .children(self.file_outline(cx)),
            )
            .child(self.explorer_resizer(&theme, ui_locale, cx))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .flex_1()
                    .min_w_0()
                    .h_full()
                    .children(self.refactoring_bar(&theme, cx))
                    .child(div().flex().flex_1().min_h_0().children(panes))
                    .children(self.references_panel(cx))
                    .children(self.call_hierarchy_panel(cx)),
            )
            .children(self.rename.clone())
            .child(self.width_probe(cx))
    }
}

#[cfg(test)]
#[path = "saving_tests.rs"]
mod saving_tests;

#[cfg(test)]
mod explorer_focus_tests;

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::json;

    use super::{DocumentRef, Files, is_valid_document_name};
    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use crate::screens::close_dialog;
    use crate::design::theme::Theme;

    #[test]
    fn unsaved_drawings_are_not_lost() {
        let dir = std::env::temp_dir().join(format!("codebun-board-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let scene = r#"{"type":"excalidraw","version":2,"elements":[],"appState":{},"files":{}}"#;
        let path = dir.join("a.excalidraw").to_string_lossy().into_owned();
        std::fs::write(&path, scene).unwrap();
        let other = dir.join("b.txt").to_string_lossy().into_owned();
        let replay_answers = json!({"answers": {"fileRead": {"size": scene.len(), "mtimeMs": 1, "binary": false, "truncated": false, "text": scene}}});
        let (done, finished) = std::sync::mpsc::channel();
        let (file, root) = (path.clone(), dir.to_string_lossy().into_owned());
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let workspace = move |id: &str| json!({"conversation": {"workspace": {"id": id, "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": root}]}}});
            model.update(cx, |model, _| model.store.snapshot = workspace("one"));
            super::init(cx);
            let (window, files) = {
                let model = model.clone();
                let mut files = None;
                let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                    let view = cx.new(|cx| Files::new(model, window, cx));
                    files = Some(view.clone());
                    view
                })
                .unwrap();
                (window, files.unwrap())
            };
            let open = move |path: &str, cx: &mut gpui_kit::App| {
                window
                    .update(cx, |_, window, cx| files_open(&files, path, window, cx))
                    .unwrap()
            };
            let (first, second) = (file.clone(), other.clone());
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(300));
                let files = cx.update(|cx| open(&first, cx));
                pause().await;
                cx.update(|cx| {
                    let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
                });
                pause().await;
                let board = cx.update(|cx| {
                    let tab = files.read(cx).tabs[&first].clone();
                    tab.read(cx).drawing().expect("the scene opens as a board")
                });
                cx.update(|cx| {
                    board.update(cx, |board, cx| {
                        board.mark_dirty();
                        cx.notify();
                    })
                });
                pause().await;
                cx.update(|cx| {
                    assert!(files.read(cx).tabs[&first].read(cx).text_locked(cx), "the drawing is dirty: the code is read only");
                    assert!(!board.read(cx).is_read_only());
                    assert_eq!(close_dialog::pending(cx).iter().map(|file| file.path.as_str()).collect::<Vec<_>>(), [first.as_str()]);
                    window.update(cx, |_, window, cx| files_open(&files, &second, window, cx)).unwrap();
                    model.update(cx, |model, _| model.store.snapshot = workspace("two"));
                    window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.adopt_workspace(window, cx))).unwrap();
                    assert!(files.read(cx).tabs.contains_key(&first), "the drawing stays in memory");
                    assert_eq!(close_dialog::pending(cx).len(), 1);
                });
                let save = cx.update(|cx| {
                    let participant = cx.global::<close_dialog::Participant>().clone();
                    window.update(cx, |_, window, cx| participant.0.save(&first, window, cx)).unwrap()
                });
                assert!(save.await);
                pause().await;
                cx.update(|cx| {
                    assert!(close_dialog::pending(cx).is_empty());
                    done.send(()).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn opening_at_a_line_returns() {
        let replay_answers = json!({"answers": {"fileRead": {"size": 8, "mtimeMs": 1, "binary": false, "truncated": false, "text": "a\nb\nc\nd\n"}}});
        let path = "/nowhere/a.txt".to_owned();
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            super::init(cx);
            let mut notified = 0;
            cx.observe_global::<super::OpenRequests>(move |_| {
                notified += 1;
                assert!(notified < 20, "the open requests notify themselves forever");
            })
            .detach();
            let mut files = None;
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let view = cx.new(|cx| Files::new(model.clone(), window, cx));
                files = Some(view.clone());
                view
            })
            .unwrap();
            let files = files.unwrap();
            cx.spawn(async move |cx| {
                for line in [3, 2] {
                    cx.update(|cx| {
                        super::open_document(DocumentRef { path: path.clone(), line: Some(line), reveal: false }, &model, cx)
                    });
                    cx.background_executor().timer(Duration::from_millis(300)).await;
                    cx.update(|cx| {
                        let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
                        assert_eq!(files.read(cx).tabs[&path].read(cx).cursor_line(cx), Some(line));
                    });
                }
                done.send(()).unwrap();
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    #[test]
    fn previews_keep_the_shortcuts_and_early_diagnostics_stay() {
        let replay_answers = json!({"answers": {"fileRead": {"size": 4, "mtimeMs": 1, "binary": false, "truncated": false, "text": "# a\n"}}});
        let (preview, code) = ("/nowhere/a.md".to_owned(), "/nowhere/b.ts".to_owned());
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            super::init(cx);
            let mut files = None;
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let view = cx.new(|cx| Files::new(model.clone(), window, cx));
                files = Some(view.clone());
                view
            })
            .unwrap();
            let files = files.unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(300));
                cx.update(|cx| {
                    window
                        .update(cx, |_, window, cx| {
                            files.update(cx, |files, cx| {
                                files.open(vec![code.clone()], false, window, cx);
                                let diagnostic = json!({"range": {"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 1}}, "severity": 1, "message": "x"});
                                files.diagnostics_for(code.clone(), vec![diagnostic], cx);
                            })
                        })
                        .unwrap()
                });
                pause().await;
                cx.update(|cx| {
                    window
                        .update(cx, |_, window, cx| {
                            window.draw(cx).clear(cx);
                            assert_eq!(files.read(cx).tabs[&code].read(cx).diagnostic_count(cx), 1);
                            let tab = files.read(cx).tabs[&code].clone();
                            tab.update(cx, |tab, cx| tab.focus(window, cx));
                            window.draw(cx).clear(cx);
                            files.update(cx, |files, cx| files.open(vec![preview.clone()], false, window, cx));
                        })
                        .unwrap()
                });
                pause().await;
                cx.update(|cx| {
                    window
                        .update(cx, |_, window, cx| {
                            window.draw(cx).clear(cx);
                            window.dispatch_keystroke(gpui_kit::Keystroke::parse("ctrl-w").unwrap(), cx);
                            assert!(!files.read(cx).tabs.contains_key(&preview), "Ctrl+W reached the view");
                        })
                        .unwrap();
                    done.send(()).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    fn files_open(files: &gpui_kit::Entity<Files>, path: &str, window: &mut gpui_kit::Window, cx: &mut gpui_kit::App) -> gpui_kit::Entity<Files> {
        let request = DocumentRef { path: path.to_owned(), line: None, reveal: false };
        files.update(cx, |files, cx| files.open(vec![request.path], true, window, cx));
        files.clone()
    }

    #[test]
    fn the_filter_takes_its_own_keys() {
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let replay_answers = json!({"answers": {"fileList": [{"name": "alpha", "path": "/nowhere/alpha", "directory": false}], "fileSearch": []}});
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let workspace = json!({"conversation": {"workspace": {"id": "one", "activeRootId": "r", "folders": [{"id": "r", "name": "r", "path": "/nowhere", "available": true}]}}});
            model.update(cx, |model, _| model.store.snapshot = workspace);
            super::init(cx);
            let mut explorer = None;
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let view = cx.new(|cx| super::Explorer::new(model.clone(), window, cx));
                explorer = Some(view.clone());
                view
            })
            .unwrap();
            let explorer = explorer.unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(300));
                pause().await;
                cx.update(|cx| {
                    window
                        .update(cx, |_, window, cx| {
                            window.draw(cx).clear(cx);
                            explorer.update(cx, |explorer, cx| explorer.focus_filter(window, cx));
                            window.draw(cx).clear(cx);
                            for key in ["a", "space", "b"] {
                                window.dispatch_keystroke(gpui_kit::Keystroke::parse(key).unwrap(), cx);
                            }
                            assert_eq!(explorer.read(cx).filter_text(cx), "a b");
                        })
                        .unwrap();
                    done.send(()).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    #[test]
    fn editor_search_gets_escape_before_a_pending_close_question() {
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            super::init(cx);
            let state = json!({"answers":{"fileRead":{"size":4,"mtimeMs":1,"binary":false,"truncated":false,"text":"word"}}});
            let (bridge, _) = Bridge::replay(state, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Files::new(model, window, cx))
            }).unwrap();
            let path = "/nowhere/search.txt";
            window.update(cx, |_, window, cx| files_open(&files, path, window, cx)).unwrap();
            cx.spawn(async move |cx| {
                cx.background_executor().timer(Duration::from_millis(200)).await;
                cx.update(|cx| {
                    let outcome = window.update(cx, |_, window, cx| {
                        let tab = files.read(cx).tabs[path].clone();
                        let editor = tab.read(cx).editor_state().unwrap();
                        files.update(cx, |files, cx| {
                            files.tab_awaiting_close_answer = Some(path.to_owned());
                            cx.notify();
                        });
                        tab.update(cx, |tab, cx| tab.focus(window, cx));
                        window.draw(cx).clear(cx);
                        let press_escape = |window: &mut gpui_kit::Window, cx: &mut gpui_kit::App| {
                            window.dispatch_keystroke(gpui_kit::Keystroke::parse("escape").unwrap(), cx);
                        };
                        window.dispatch_keystroke(gpui_kit::Keystroke::parse("ctrl-f").unwrap(), cx);
                        window.draw(cx).clear(cx);
                        let did_open = editor.read(cx).search_session().open;
                        press_escape(window, cx);
                        let search_closed_first = !editor.read(cx).search_session().open && files.read(cx).tab_awaiting_close_answer.is_some();
                        tab.update(cx, |tab, cx| tab.focus(window, cx));
                        window.draw(cx).clear(cx);
                        press_escape(window, cx);
                        (did_open, search_closed_first, files.read(cx).tab_awaiting_close_answer.is_none())
                    }).unwrap();
                    done.send(outcome).unwrap();
                    cx.quit();
                });
            }).detach();
        });
        assert_eq!(finished.try_recv().unwrap(), (true, true, true));
    }

    #[test]
    fn document_names() {
        assert!(is_valid_document_name("notes.md"));
        assert!(!is_valid_document_name(".."));
        assert!(!is_valid_document_name("a/b"));
        assert!(!is_valid_document_name("a\u{7}"));
        assert!(!is_valid_document_name(&"x".repeat(256)));
    }
}
