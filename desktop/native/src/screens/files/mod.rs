mod tabs;
mod events;
mod actions;
use actions::with_file_actions;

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
pub(crate) use ui::{IconToggle, toggle_icon_button};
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
    !matches!(name, "" | "." | "..") && !name.chars().any(|c| matches!(c, '/' | '\\') || c.is_control()) && name.len() <= 255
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
mod tests;
