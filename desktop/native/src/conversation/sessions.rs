mod updates;
mod refresh;
mod listing_rows;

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
    Disableable as _, Icon, Side, Sizable as _, VirtualListScrollHandle, WindowExt as _, v_virtual_list,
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
pub(crate) use projects::project_row;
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

pub(crate) struct GroupDisplay<'a> {
    pub(crate) folders: &'a [SessionFolder],
    pub(crate) collapsed_groups: &'a HashSet<String>,
    pub(crate) filtered: bool,
    pub(crate) now_ms: i64,
}

fn push_group_rows(
    rows: &mut Vec<VirtualRow>,
    sessions: Vec<ResolvedSession>,
    GroupDisplay { folders, collapsed_groups, filtered, now_ms }: GroupDisplay<'_>,
) -> Vec<ResolvedSession> {
    let mut ungrouped = Vec::new();
    for group in group_sessions(
        &sessions,
        SessionGroups {
            grouping: SessionGrouping::Folder,
            folders,
            agent_name: |_: &str| String::new(),
            hide_empty: filtered,
            now_ms,
        },
    ) {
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

        let _changes = cx.subscribe_in(&model, window, Self::on_model_event);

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
