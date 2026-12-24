use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use gpui_kit::component::button::{Button, ButtonCustomVariant, ButtonVariant, ButtonVariants as _};
use gpui_kit::component::dialog::DialogButtonProps;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::menu::{ContextMenuExt as _, DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::scroll::Scrollbar;
use gpui_kit::component::{
    Disableable as _, Icon, Sizable as _, VirtualListScrollHandle, WindowExt as _, v_virtual_list,
};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::host::store::{SessionSummary, SessionsDelta, Store};
use crate::design::theme::{ControlHeights, Theme};

mod dialogs;
mod groups;
mod row_menu;
mod header;
mod folder_summary;
mod listing;
mod live_state;
mod marks;
mod navigation;
mod pressure;
mod projects;
mod rename;
mod rows;
mod search;
mod sections;
mod session_drag;
mod spaces;
#[cfg(test)]
mod tests;
mod time;
mod types;

pub use dialogs::confirm_delete;
pub(crate) use dialogs::confirm_goal_removal;
pub use listing::*;
pub use navigation::{SessionStep, jump_shortcut_label};
pub use live_state::*;
pub use time::*;
pub use types::*;
use marks::*;
use navigation::SessionNavigation;
use rename::{InlineRename, elsewhere_session_key, project_session_key};
use spaces::ALL_PROJECTS;
use pressure::PressureState;
pub(crate) use groups::*;
pub(crate) use row_menu::{SessionMenuTarget, session_menu_button};
use row_menu::{background_project_path, session_actions_menu};
use row_menu::{held_elsewhere_label, session_row_tooltip, session_star_glyph, session_star_label};
use dialogs::confirm_remove_project;
use folder_summary::FolderSummary;
use sections::{SectionState, SidebarSections};
use search::{ContentSearch, SearchRow};

const STARRED_ROW_PREFIX: &str = "star:";
const GROUPED_ROW_INDENT: Pixels = px(8.);
const LIST_PAD_X: f32 = 6.0;
const LIST_PAD_Y: f32 = 8.0;
const NESTED_ROW_INDENT: Pixels = px(20.);
const PROJECT_TOP_GAP: Pixels = px(6.);
const ROW_GAP: Pixels = px(2.);
const SKELETON_VERTICAL_PADDING: Pixels = px(3.);
const VIRTUAL_ROW_WIDTH: Pixels = px(240.);
const ERROR_ROW_HEIGHT: f32 = 64.0;
const MIN_SIDEBAR_WIDTH_FOR_RELATIVE_TIMES: Pixels = px(250.);
const LOADING_SKELETON_ROWS: usize = 4;
const RECENTS_SHOWN_BEFORE_SHOW_MORE: usize = 8;
const DURATION_TICK: Duration = Duration::from_secs(15);

#[derive(Clone, Debug)]
enum VirtualRow {
    SessionRow {
        row_key: SharedString,
        session: ResolvedSession,
    },
    SkeletonRow,
    ErrorRow(SharedString),
    EmptyFiltered,
    ShowMore {
        workspace_id: String,
        hidden: usize,
        expanded: bool,
    },
    ProjectHint(SharedString),
    GroupHeader {
        group_id: String,
        name: SharedString,
        count: usize,
        is_expanded: bool,
    },
    CurrentProject {
        name: SharedString,
        path: Option<String>,
        summary: FolderSummary,
    },
    ProjectFolder {
        project: ProjectSummary,
        summary: FolderSummary,
    },
    ListedSession { session: SessionSummary, home: SessionHome },
    SectionHeader(SidebarSection, SectionState),
    ElsewhereSession(BackgroundSession),
    UnlistedWorkspace(BackgroundSession),
    ArchivedProjectsToggle(usize),
    ArchivedProject(ProjectSummary),
    Search(SearchRow),
}

impl VirtualRow {
    fn height(&self, controls: ControlHeights) -> Pixels {
        match self {
            Self::CurrentProject { .. } | Self::ProjectFolder { .. } => controls.md + PROJECT_TOP_GAP,
            Self::SectionHeader(..) => controls.sm + PROJECT_TOP_GAP,
            Self::SkeletonRow => controls.xs + SKELETON_VERTICAL_PADDING * 2.,
            Self::ErrorRow(_) => error_row_height(controls),
            Self::EmptyFiltered => controls.lg,
            Self::ShowMore { .. } | Self::GroupHeader { .. } => controls.sm,
            Self::Search(row) => row.height(controls),
            _ => controls.sm + ROW_GAP,
        }
    }
}

fn push_group_rows(
    rows: &mut Vec<VirtualRow>,
    sessions: Vec<ResolvedSession>,
    folders: &[SessionFolder],
    collapsed_groups: &HashSet<String>,
    filtered: bool,
    now_ms: i64,
) -> Vec<ResolvedSession> {
    let mut ungrouped = Vec::new();
    for group in group_sessions(&sessions, SessionGrouping::Folder, folders, |_| String::new(), filtered, now_ms) {
        if !group.folder {
            ungrouped = group.sessions;
            continue;
        }
        let is_expanded = !collapsed_groups.contains(&group.key);
        rows.push(VirtualRow::GroupHeader {
            name: group.label.unwrap_or_default().into(),
            count: group.sessions.len(),
            group_id: group.key,
            is_expanded,
        });
        if is_expanded {
            rows.extend(group.sessions.into_iter().map(session_row));
        }
    }
    ungrouped
}

fn session_row(session: ResolvedSession) -> VirtualRow {
    VirtualRow::SessionRow { row_key: SharedString::from(session.id.clone()), session }
}

fn error_row_height(controls: ControlHeights) -> Pixels {
    px(ERROR_ROW_HEIGHT).max(controls.xs + controls.lg)
}

pub struct SessionsView {
    model: Entity<Model>,
    sidebar_snapshot: SidebarSnapshot,
    search_open: bool,
    workspace_menu: Option<crate::shell::Popup>,
    query: String,
    filter: SessionFilter,
    shown_session_limits: HashMap<String, usize>,
    sections: SidebarSections,
    is_current_project_collapsed: bool,
    is_command_pending: bool,
    sessions_requested_for_workspace: Option<String>,
    sessions_error: Option<String>,
    expanded_projects: HashSet<String>,
    collapsed_groups: HashSet<String>,
    finished_elsewhere: Vec<BackgroundSession>,
    archived_projects_open: bool,
    hovered_row: Option<SharedString>,
    open_menu_row: Option<SharedString>,
    drop_project_id: Option<String>,
    row_focus: HashMap<SharedString, SessionRowFocus>,
    pressure: PressureState,
    navigation: SessionNavigation,
    rename: Option<InlineRename>,
    now_ms: i64,
    is_duration_timer_running: bool,
    rows: Vec<VirtualRow>,
    item_sizes: Rc<Vec<Size<Pixels>>>,
    item_control_heights: ControlHeights,
    scroll_handle: VirtualListScrollHandle,
    search_input: Entity<InputState>,
    content_search: ContentSearch,
    _changes: Subscription,
    _search_subscription: Subscription,
    _duration_timer: Option<Task<()>>,
}

struct SessionRowFocus {
    open: FocusHandle,
    actions: FocusHandle,
}

impl SessionsView {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let initial_snapshot = SidebarSnapshot::from_store(&model.read(cx).store);
        let placeholder = pick(
            &initial_snapshot.locale,
            "Buscar sessões",
            "Search sessions",
        );
        let search_input = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));

        let _search_subscription = cx.subscribe_in(&search_input, window, |this, input, event: &InputEvent, window, cx| {
            this.handle_search_input_event(input, event, window, cx);
        });

        let _changes = cx.subscribe_in(
            &model,
            window,
            |this, model, event: &ModelEvent, window, cx| {
                if matches!(event, ModelEvent::SessionListsChanged) {
                    this.rebuild_rows(cx);
                    cx.notify();
                    return;
                }
                let ModelEvent::Changed(changed) = event else {
                    return;
                };
                if !changed.sessions && !changed.snapshot && !changed.ui && !changed.pressure {
                    return;
                }
                let mut dirty = changed.sessions;
                if changed.pressure {
                    this.apply_pressure_change(cx);
                    dirty = true;
                }
                if changed.sessions {
                    this.sessions_error = None;
                }
                if changed.snapshot || changed.ui {
                    let next_slice = SidebarSnapshot::from_store(&model.read(cx).store);
                    if next_slice != this.sidebar_snapshot {
                        let locale_changed = this.sidebar_snapshot.locale != next_slice.locale;
                        let ws_changed =
                            this.sidebar_snapshot.workspace_id != next_slice.workspace_id;
                        let projects_changed = this.sidebar_snapshot.projects != next_slice.projects;
                        keep_finished_elsewhere(
                            &mut this.finished_elsewhere,
                            &this.sidebar_snapshot.background,
                            &next_slice.background,
                            &next_slice.failed_background_sessions,
                            next_slice.conversation_id.as_deref(),
                        );
                        let space_changed = this.sidebar_snapshot.project_spaces.selected_id != next_slice.project_spaces.selected_id;
                        if space_changed {
                            this.content_search = ContentSearch::new(&next_slice.project_spaces.selected_id);
                            this.query.clear();
                            this.search_input.update(cx, |state, cx| state.set_value("", window, cx));
                            this.filter = SessionFilter::All;
                            this.sections.expand(SidebarSection::Projects);
                            this.is_current_project_collapsed = false;
                            this.archived_projects_open = next_slice.lists_only_archived_projects();
                            this.finished_elsewhere.clear();
                        } else if projects_changed {
                            this.finished_elsewhere.retain(|session| session.workspace_id == Model::INDEPENDENT_WORKSPACE_ID
                                || next_slice.projects.iter().any(|project| project.workspace_id == session.workspace_id));
                        }
                        if ws_changed && !space_changed {
                            this.remember_project_expansion();
                        }
                        this.sidebar_snapshot = next_slice;
                        this.ensure_background_projects(cx);
                        model.update(cx, |model, cx| model.ensure_session_groups(cx));
                        dirty = true;
                        if locale_changed {
                            let search_placeholder = pick(
                                &this.sidebar_snapshot.locale,
                                "Buscar sessões",
                                "Search sessions",
                            );
                            this.search_input.update(cx, |state, cx| {
                                state.set_placeholder(search_placeholder, window, cx);
                            });
                        }
                        if ws_changed || projects_changed {
                            this.refresh_expanded_projects(cx);
                            this.schedule_content_search(cx);
                        }
                        if ws_changed {
                            this.sessions_error = None;
                            this.sessions_requested_for_workspace = None;
                        }
                    }
                }
                this.fetch_sessions_once_per_workspace(cx);
                if dirty {
                    this.now_ms = current_epoch_ms();
                    this.rebuild_rows(cx);
                    this.sync_duration_timer(cx);
                    cx.notify();
                }
            },
        );

        let mut view = Self {
            model,
            content_search: ContentSearch::new(&initial_snapshot.project_spaces.selected_id),
            sidebar_snapshot: initial_snapshot,
            search_open: false,
            workspace_menu: None,
            query: String::new(),
            filter: SessionFilter::All,
            shown_session_limits: HashMap::new(),
            sections: SidebarSections::load(),
            is_current_project_collapsed: false,
            is_command_pending: false,
            sessions_requested_for_workspace: None,
            sessions_error: None,
            expanded_projects: HashSet::new(),
            collapsed_groups: HashSet::new(),
            finished_elsewhere: Vec::new(),
            archived_projects_open: false,
            hovered_row: None,
            open_menu_row: None,
            drop_project_id: None,
            row_focus: HashMap::new(),
            pressure: PressureState::load(),
            navigation: SessionNavigation::default(),
            rename: None,
            now_ms: current_epoch_ms(),
            is_duration_timer_running: false,
            rows: Vec::new(),
            item_sizes: Rc::new(Vec::new()),
            item_control_heights: Theme::global(cx).control,
            scroll_handle: VirtualListScrollHandle::new(),
            search_input,
            _changes,
            _search_subscription,
            _duration_timer: None,
        };
        view.ensure_background_projects(cx);
        view.ensure_independent_sessions(cx);
        view.model.update(cx, |model, cx| model.ensure_session_groups(cx));
        view.fetch_sessions_once_per_workspace(cx);
        view.rebuild_rows(cx);
        view.sync_duration_timer(cx);
        view
    }

    pub(super) fn is_busy(&self) -> bool {
        self.sidebar_snapshot.switching || self.is_command_pending
    }

    pub(super) fn fetch_sessions_once_per_workspace(&mut self, cx: &mut Context<Self>) {
        let (ready, missing_sessions) = {
            let model = self.model.read(cx);
            (model.ready, model.store.sessions_here().is_none())
        };
        if !ready || !missing_sessions {
            return;
        }
        let workspace_id = self.sidebar_snapshot.workspace_id.clone();
        if workspace_id.is_empty() || self.sessions_requested_for_workspace.as_deref() == Some(workspace_id.as_str()) {
            return;
        }
        self.sessions_requested_for_workspace = Some(workspace_id.clone());
        self.request_sessions_reload(workspace_id, cx);
    }

    pub(super) fn request_sessions_reload(&mut self, workspace_id: String, cx: &mut Context<Self>) {
        let call = self.model.read(cx).call("sessions", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let outcome = call.await;
            let _ = this.update(cx, |this, cx| {
                if this.sidebar_snapshot.workspace_id != workspace_id {
                    return;
                }
                match outcome {
                    Ok(Value::Array(items)) => {
                        if let Ok(parsed) =
                            serde_json::from_value::<Vec<SessionSummary>>(Value::Array(items))
                        {
                            let ids = parsed.iter().map(|session| session.id.clone()).collect();
                            this.model.update(cx, |model, cx| {
                                if model.store.sessions_here().is_none() {
                                    model.store.apply_sessions(SessionsDelta {
                                        workspace_id: workspace_id.clone(),
                                        reset: true,
                                        ids,
                                        rows: parsed,
                                    });
                                    cx.emit(ModelEvent::Changed(crate::host::store::Changed {
                                        sessions: true,
                                        ..Default::default()
                                    }));
                                }
                            });
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        this.sessions_error = Some(error);
                        this.rebuild_rows(cx);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub(super) fn sync_duration_timer(&mut self, cx: &mut Context<Self>) {
        if !self.is_duration_timer_running {
            self._duration_timer = None;
            return;
        }
        if self._duration_timer.is_some() {
            return;
        }
        self._duration_timer = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(DURATION_TICK).await;
                let keep_going = this
                    .update(cx, |this, cx| {
                        if !this.is_duration_timer_running {
                            return false;
                        }
                        this.now_ms = current_epoch_ms();
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);
                if !keep_going {
                    break;
                }
            }
        }));
    }

    pub(super) fn rebuild_rows(&mut self, cx: &mut Context<Self>) {
        let has_sessions_list;
        let resolved = {
            let store = &self.model.read(cx).store;
            has_sessions_list = store.sessions_here().is_some();
            let raw_list: &[Arc<SessionSummary>] = store
                .sessions_here()
                .map_or(&[], |sessions| sessions.list.as_slice());
            let live_ref = if store.snapshot.is_object() {
                Some(&self.sidebar_snapshot.current_live)
            } else {
                None
            };
            merge_background_sessions(
                raw_list,
                &self.sidebar_snapshot.background,
                live_ref,
                self.sidebar_snapshot.conversation_id.as_deref(),
            )
        };

        self.is_duration_timer_running = resolved
            .here
            .iter()
            .any(|session| session.state == SessionState::Running && session.started_at.is_some())
            || resolved.elsewhere.iter().any(|session| {
                !session.waiting && session.state.as_deref() != Some("waiting") && session.started_at.is_some()
            });

        let filtered = !self.query.trim().is_empty() || self.filter != SessionFilter::All;
        let matches: Vec<ResolvedSession> = resolved
            .here
            .into_iter()
            .filter(|session| {
                matches_session(
                    session,
                    &self.query,
                    self.filter,
                    &self.sidebar_snapshot.workspace_name,
                    &self.sidebar_snapshot.agents,
                )
            })
            .collect();

        let session_rows = self.current_session_rows(&matches, has_sessions_list, filtered, cx);

        let summary = FolderSummary::from_current(&matches, has_sessions_list);
        let rows = self.sidebar_tree_rows(session_rows, summary, cx);

        self.row_focus.retain(|key, _| rows.iter().any(|row| row.focus_key().as_ref() == Some(key)));

        self.rows = self.with_search_rows(rows);
        self.resize_virtual_rows(Theme::global(cx).control);
    }

    fn current_session_rows(&self, matches: &[ResolvedSession], has_sessions_list: bool, filtered: bool, cx: &App) -> Vec<VirtualRow> {
        let (starred, recents) = partition_sidebar_sections(matches);
        let has_starred = !starred.is_empty();
        let mut rows: Vec<VirtualRow> = starred
            .into_iter()
            .map(|session| VirtualRow::SessionRow {
                row_key: SharedString::from(format!("{STARRED_ROW_PREFIX}{}", session.id)),
                session,
            })
            .collect();
        if let Some(error) = &self.sessions_error {
            rows.push(VirtualRow::ErrorRow(SharedString::from(error.clone())));
            return rows;
        }
        if !has_sessions_list {
            rows.extend(std::iter::repeat_n(VirtualRow::SkeletonRow, LOADING_SKELETON_ROWS));
            return rows;
        }
        let folders = self.current_groups(cx);
        if recents.is_empty() && !has_starred && (folders.is_empty() || filtered) {
            if filtered {
                rows.push(VirtualRow::EmptyFiltered);
            }
            return rows;
        }
        let ungrouped = push_group_rows(&mut rows, recents, folders, &self.collapsed_groups, filtered, self.now_ms);
        let (shown, hidden) = if filtered {
            (ungrouped, 0)
        } else {
            collapse_recents(ungrouped, self.shown_session_limit(&self.sidebar_snapshot.workspace_id))
        };
        let shown_count = shown.len();
        rows.extend(shown.into_iter().map(session_row));
        if !filtered {
            rows.extend(self.show_more_row(&self.sidebar_snapshot.workspace_id, shown_count, hidden));
        }
        rows
    }

    fn current_groups<'a>(&self, cx: &'a App) -> &'a [SessionFolder] {
        self.model.read(cx).session_groups(&self.sidebar_snapshot.workspace_id).unwrap_or_default()
    }

    pub(super) fn toggle_group(&mut self, group_id: String, cx: &mut Context<Self>) {
        if !self.collapsed_groups.remove(&group_id) {
            self.collapsed_groups.insert(group_id);
        }
        self.rebuild_rows(cx);
        cx.notify();
    }

    fn resize_virtual_rows(&mut self, controls: ControlHeights) {
        self.item_sizes = Rc::new(self.rows.iter().map(|row| size(VIRTUAL_ROW_WIDTH, row.height(controls))).collect());
        self.item_control_heights = controls;
    }

    pub(super) fn run_act(
        &mut self,
        command: &'static str,
        input: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.is_busy() {
            return;
        }
        self.is_command_pending = true;
        cx.notify();
        let added_section = SidebarSection::for_add_command(command, &input);
        let task = self.model.read(cx).call(command, input, cx);
        let handle = window.window_handle();
        cx.spawn(async move |this, cx| {
            let result = task.await;
            let _ = this.update(cx, |this, cx| {
                this.is_command_pending = false;
                if let Some(section) = added_section
                    && let Ok(reply) = &result
                    && reply != &Value::Bool(false)
                {
                    this.sections.expand(section);
                    if section == SidebarSection::Projects {
                        this.is_current_project_collapsed = false;
                    }
                    this.rebuild_rows(cx);
                }
                cx.notify();
                if let Err(error) = result {
                    let _ = handle.update(cx, |_, window, cx| {
                        window.push_notification(Notification::error(error), cx);
                    });
                }
            });
        })
        .detach();
    }

    pub(super) fn run_change(
        &mut self,
        command: &'static str,
        input: Value,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let task = self.model.read(cx).call(command, input, cx);
        let handle = window.window_handle();
        cx.spawn(async move |_, cx| {
            if let Err(error) = task.await {
                let _ = handle.update(cx, |_, window, cx| {
                    window.push_notification(Notification::error(error), cx);
                });
            }
        })
        .detach();
    }

    pub(super) fn toggle_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.search_open {
            self.search_open = false;
            let had_filters = !self.query.is_empty() || self.filter != SessionFilter::All;
            self.query.clear();
            self.reset_content_search();
            self.filter = SessionFilter::All;
            self.search_input.update(cx, |state, cx| {
                state.set_value("", window, cx);
            });
            if had_filters {
                self.rebuild_rows(cx);
            }
        } else {
            self.search_open = true;
            self.search_input.focus_handle(cx).focus(window, cx);
        }
        cx.notify();
    }
}

impl Render for SessionsView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx);
        if self.item_control_heights != theme.control {
            self.resize_virtual_rows(theme.control);
        }
        let entity = cx.entity();
        let item_sizes = self.item_sizes.clone();
        let scroll_handle = self.scroll_handle.clone();
        let shows_relative_times = Theme::global(cx).sidebar_width >= MIN_SIDEBAR_WIDTH_FOR_RELATIVE_TIMES;

        div()
            .size_full()
            .flex()
            .flex_col()
            .bg(theme.surface)
            .border_r_1()
            .border_color(theme.line_subtle)
            .font_family(theme.sans.clone())
            .text_size(theme.text_base.size)
            .text_color(theme.fg)
            .on_drag_move(cx.listener(|this, event: &DragMoveEvent<SessionMenuTarget>, _, cx| {
                if !event.bounds.contains(&event.event.position) {
                    this.aim_session_at(None, cx);
                }
            }))
            .child(self.render_header(cx))
            .when(self.search_open, |element| element.child(self.render_search_bar(cx)))
            .child(
                div()
                    .relative()
                    .flex_1()
                    .min_h_0()
                    .w_full()
                    .child(
                        v_virtual_list(
                            entity,
                            "sessions-virtual-list",
                            item_sizes,
                            move |view, visible_range, window, cx| {
                                visible_range
                                    .map(|row_index| {
                                        let item = view.render_virtual_item(
                                            row_index,
                                            shows_relative_times,
                                            window,
                                            cx,
                                        );
                                        let item = view.accept_dropped_session(row_index, item, cx);
                                        view.decorate_search_option(row_index, item)
                                    })
                                    .collect()
                            },
                        )
                        .track_scroll(&scroll_handle)
                        .px(px(LIST_PAD_X))
                        .py(px(LIST_PAD_Y)),
                    )
                    .child(Scrollbar::vertical(&self.scroll_handle)),
            )
            .children(self.render_pressure_notice(cx))
    }
}
