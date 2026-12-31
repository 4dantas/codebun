mod workspace;
mod filters;
mod listing;


use crate::conversation::sessions::{SessionGroups, SessionQuery};
use crate::design::{ViewStyle, WindowScope};
use crate::design::art::EmptyState;
use crate::screens::settings::ui::{SelectOptions, SettingsRequest};
use std::path::Path;
use std::rc::Rc;
use std::time::Duration;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{Disableable as _, Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::settings::ui;
use super::usage::format::date_time;
use crate::shell::abbreviate_home_under;
use crate::shell::project_editor::{missing_project_badge, missing_project_tooltip};
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::conversation::sessions::BackgroundSession;
use crate::conversation::sessions::{
    ResolvedSession, SessionFilter, SessionFolder, SessionGroup, SessionGrouping, SessionState, SidebarSnapshot,
    GroupCommand, NamePrompt, SessionMenuTarget, ask_name, change_group, session_menu_button, snooze_tooltip, elapsed_label, format_relative, group_sessions, matches_session, merge_background_sessions,
};
use crate::host::store::{Changed, SessionSummary, SessionsDelta};
use crate::design::theme::Theme;

const VIRTUAL_OVER: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq)]
enum Line {
    Header(usize),
    Empty(usize),
    Row(usize, usize),
}

fn lines(sizes: &[usize]) -> Vec<Line> {
    sizes
        .iter()
        .enumerate()
        .flat_map(|(group, &size)| {
            let body = match size {
                0 => vec![Line::Empty(group)],
                _ => (0..size).map(|row| Line::Row(group, row)).collect(),
            };
            std::iter::once(Line::Header(group)).chain(body)
        })
        .collect()
}

fn grouping_of(chosen: Option<SessionGrouping>, folders: usize) -> SessionGrouping {
    chosen.unwrap_or(if folders > 0 { SessionGrouping::Folder } else { SessionGrouping::Date })
}

fn group_label(key: &str, label: Option<&str>, locale: &str) -> String {
    if let Some(label) = label {
        return label.to_owned();
    }
    match key {
        "none" => pick(locale, "Sem grupo", "No group"),
        "today" => pick(locale, "Hoje", "Today"),
        "yesterday" => pick(locale, "Ontem", "Yesterday"),
        "week" => pick(locale, "Últimos 7 dias", "Last 7 days"),
        "older" => pick(locale, "Mais antigas", "Older"),
        _ => pick(locale, "Sem pasta", "No folder"),
    }
    .to_owned()
}

struct SessionPageListing<'a> {
    sessions: Option<usize>,
    matches: &'a [ResolvedSession],
    groups: &'a [SessionFolder],
    grouping: SessionGrouping,
    is_filtered: bool,
    is_busy: bool,
    snapshot: &'a SidebarSnapshot,
}

pub struct SessionsPage {
    model: Entity<Model>,
    search: Entity<InputState>,
    search_locale: String,
    filter: SessionFilter,
    grouping: Option<SessionGrouping>,
    recent: Option<Result<Vec<String>, String>>,
    error: Option<String>,
    loaded: Option<(String, String)>,
    workspaces_open: bool,
    pending: bool,
    tick: Option<Task<()>>,
    scroll: ListState,
    _subscriptions: [Subscription; 2],
}

struct GroupDisplay<'a> {
    by: SessionGrouping,
    workspace: &'a str,
    busy: bool,
    locale: &'a str,
}

struct GroupRowState<'a> {
    position: usize,
    by: SessionGrouping,
    workspace: &'a str,
    busy: bool,
    locale: &'a str,
}

struct RecentProject<'a> {
    index: usize,
    path: &'a str,
}

struct SessionEntry<'a> {
    index: usize,
    session: &'a ResolvedSession,
    subproject: Option<String>,
}

struct SessionGroupingOptions {
    by: SessionGrouping,
    workspace: String,
    busy: bool,
    locale: String,
}

impl SessionsPage {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let placeholder = search_placeholder(&locale);
        let search = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        let _subscriptions = [
            cx.subscribe_in(&model, window, |this, _, event: &ModelEvent, window, cx| {
                if matches!(event, ModelEvent::SessionListsChanged) {
                    cx.notify();
                }
                if let ModelEvent::Changed(changed) = event
                    && (changed.snapshot || changed.ui || changed.sessions)
                {
                    this.load(window, cx);
                    cx.notify();
                }
            }),
            cx.subscribe(&search, |_, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            }),
        ];
        let mut this = Self {
            model,
            search,
            search_locale: locale,
            filter: SessionFilter::All,
            grouping: None,
            recent: None,
            error: None,
            loaded: None,
            workspaces_open: false,
            pending: false,
            tick: None,
            scroll: ListState::new(0, ListAlignment::Top, px(200.)),
            _subscriptions,
        };
        this.load(window, cx);
        this
    }

    fn load(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let model = self.model.read(cx);
        if model.store.ui.view != "sessions" || !model.ready {
            self.loaded = None;
            self.tick = None;
            return;
        }
        let locale = model.store.locale();
        if self.search_locale != locale {
            self.search_locale = locale.to_owned();
            let placeholder = search_placeholder(locale);
            self.search.update(cx, |search, cx| search.set_placeholder(placeholder, window, cx));
        }
        let workspace = self.model.read(cx).current_workspace_id().to_owned();
        let space = self.model.read(cx).store.snapshot.pointer("/projectSpaces/selectedId")
            .and_then(Value::as_str).unwrap_or_default().to_owned();
        let scope = (workspace.clone(), space);
        if self.loaded.as_ref() == Some(&scope) {
            return;
        }
        let missing = self.model.read(cx).store.sessions_here().is_none();
        if self.loaded.as_ref().is_some_and(|previous| previous.1 != scope.1) {
            self.search.update(cx, |search, cx| search.set_value("", window, cx));
        }
        self.loaded = Some(scope);
        self.error = None;
        self.recent = None;
        self.model.update(cx, |model, cx| model.ensure_session_groups(cx));
        self.load_recent_projects(window, cx);
        if missing {
            self.load_sessions(workspace, window, cx);
        }
    }

    fn load_recent_projects(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let requested = self.loaded.clone();
        ui::request(
            SettingsRequest { model: &self.model, command: "workspaces", input: Value::Null },
            window,
            cx,
            move |this, answer, _, _| {
                if this.loaded != requested {
                    return;
                }
                this.recent = Some(answer.map(|list| {
                    list.as_array().into_iter().flatten().filter_map(|path| path.as_str().map(str::to_owned)).collect()
                }));
            },
        );
    }

    fn load_sessions(&mut self, workspace: String, window: &mut Window, cx: &mut Context<Self>) {
        self.error = None;
        ui::request(
            SettingsRequest { model: &self.model, command: "sessions", input: Value::Null },
            window,
            cx,
            move |this, answer, _, cx| match answer {
                Ok(list) => {
                    let Ok(rows) = serde_json::from_value::<Vec<SessionSummary>>(list) else { return };
                    this.model.update(cx, |model, cx| {
                        let here = model.store.snapshot.pointer("/conversation/workspace/id").and_then(Value::as_str)
                            == Some(workspace.as_str());
                        if here && model.store.sessions_here().is_none() {
                            let ids = rows.iter().map(|session| session.id.clone()).collect();
                            model.store.apply_sessions(SessionsDelta { workspace_id: workspace, reset: true, ids, rows });
                            cx.emit(ModelEvent::Changed(Changed { sessions: true, ..Changed::default() }));
                        }
                    });
                }
                Err(error) => this.error = Some(error),
            },
        );
    }

    fn act(
        &mut self,
        command: &'static str,
        input: Value,
        leave: bool,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        self.pending = true;
        ui::request(SettingsRequest { model: &self.model, command, input }, window, cx, move |this, answer, window, cx| {
            this.pending = false;
            match answer {
                Ok(done) if command == "projectRelocate" && done["path"].is_string() => this.load_recent_projects(window, cx),
                Ok(done) if leave && done != Value::Bool(false) => this.model.update(cx, |model, cx| model.navigate("agent", cx)),
                Ok(_) => {}
                Err(error) => ui::toast_error(error, window, cx),
            }
        });
        cx.notify();
    }

    fn ask_group_name(&self, group: Option<(String, String)>, window: &mut Window, cx: &mut App) {
        let model = self.model.clone();
        let model_state = model.read(cx);
        let workspace_id = model_state.current_workspace_id().to_owned();
        let locale = model_state.store.locale().to_owned();
        let heading = if group.is_some() {
            pick(&locale, "Renomear grupo", "Rename group")
        } else {
            pick(&locale, "Novo grupo", "New group")
        };
        let prompt = NamePrompt {
            heading,
            placeholder: pick(&locale, "Nome do grupo", "Group name"),
            current: group.as_ref().map_or_else(String::new, |(_, name)| name.clone()),
            locale,
        };
        ask_name(prompt, window, cx, move |name, window, cx| {
            if model.read(cx).current_workspace_id() != workspace_id {
                return;
            }
            let command = match &group {
                Some((group_id, _)) => GroupCommand::rename(group_id, name),
                None => GroupCommand::create(name),
            };
            change_group(&model, command, WindowScope { window, cx }, |_, _, _| {});
        });
    }

}

struct WorkspaceLabel<'a> {
    glyph: &'a str,
    color: Hsla,
    name: String,
    path: String,
}

fn workspace_line(theme: &Theme, WorkspaceLabel { glyph, color, name, path }: WorkspaceLabel<'_>) -> Div {
    div()
        .w_full()
        .px(px(8.))
        .py(px(6.))
        .flex()
        .items_center()
        .gap(px(8.))
        .rounded(theme.radius)
        .child(kit::icon(glyph, theme.icon.md, color))
        .child(
            div().flex_1().min_w_0()
                .child(div().truncate().font_weight(FontWeight::MEDIUM).child(name))
                .child(ui::mono(path, theme).truncate()),
        )
}

fn search_placeholder(locale: &str) -> &'static str {
    pick(locale, "Buscar por título, agente ou projeto", "Search by title, agent or project")
}

fn actions_dropdown(id: impl Into<ElementId>, label: impl Into<SharedString>, theme: &Theme) -> Button {
    let label: SharedString = label.into();
    Button::new(id)
        .ghost()
        .small()
        .p_0()
        .size(theme.control.xs)
        .rounded(theme.radius_md)
        .accessibility_label(label.clone())
        .tooltip(label)
        .child(Icon::default().path(kit::icon_path("Ellipsis")).with_size(theme.icon.sm))
}

fn agent_badge(engine: &str, dimmed: bool, theme: &Theme) -> Div {
    div()
        .size(theme.control.sm)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .rounded(theme.radius)
        .border_1()
        .border_color(theme.line_subtle)
        .bg(theme.raised)
        .when(dimmed, |badge| badge.opacity(0.45))
        .child(ui::engine(engine, f32::from(theme.icon.md), theme))
}

struct SessionStatus<'a> {
    index: usize,
    state: SessionState,
    unseen: bool,
    started_at: Option<&'a str>,
    now: i64,
}

fn status_badges(
    SessionStatus { index, state, unseen, started_at, now }: SessionStatus<'_>,
    locale: &str,
    theme: &Theme,
) -> Stateful<Div> {
    let row = div().id(("session-status", index)).flex().flex_shrink_0().items_center().gap(px(4.));
    match state {
        SessionState::Idle => row,
        SessionState::Waiting => row
            .child(kit::icon("CircleHelp", theme.icon.sm, theme.warning))
            .tooltip(crate::design::key_badge::tooltip(pick(locale, "Aguardando você", "Waiting for you"))),
        SessionState::Running => {
            let time = elapsed_label(started_at, now).to_string();
            row.child(div().size(px(6.)).rounded_full().bg(theme.info))
                .when(!time.is_empty(), |row| row.child(ui::mono(time, theme).text_color(theme.info)))
                .tooltip(crate::design::key_badge::tooltip(pick(locale, "Trabalhando", "Working")))
        }
        SessionState::Failed => {
            let label = if unseen {
                pick(locale, "Falhou · nova", "Failed · new")
            } else {
                pick(locale, "Falhou", "Failed")
            };
            row.child(kit::icon("CircleAlert", theme.icon.sm, theme.error))
                .when(unseen, |row| row.child(div().size(px(6.)).rounded_full().bg(theme.accent)))
                .tooltip(crate::design::key_badge::tooltip(label))
        }
        SessionState::Finished => {
            let label = match unseen {
                true => pick(locale, "Concluída · nova", "Done · new"),
                false => pick(locale, "Concluída", "Done"),
            };
            row.child(kit::icon("CheckCircle2", theme.icon.sm, theme.success))
                .when(unseen, |row| row.child(div().size(px(6.)).rounded_full().bg(theme.accent)))
                .tooltip(crate::design::key_badge::tooltip(label))
        }
    }
}

impl Render for SessionsPage {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let model = self.model.read(cx);
        let slice = SidebarSnapshot::from_store(&model.store);
        let sessions = model.store.sessions_here().map(|s| s.list.clone());
        let locale = slice.locale.clone();
        let locale = locale.as_str();
        let busy = slice.switching || self.pending;
        let query = self.search.read(cx).value().to_string();
        let filtered = !query.trim().is_empty() || self.filter != SessionFilter::All;
        let folders = self.model.read(cx).session_groups(&slice.workspace_id).unwrap_or_default().to_vec();
        let by = grouping_of(self.grouping, folders.len());
        let lists = merge_background_sessions(
            sessions.as_deref().unwrap_or_default(),
            &slice.background,
            Some(&slice.current_live),
            slice.conversation_id.as_deref(),
        );
        let matches = self.matching_here(lists.here, &query, &slice.workspace_name, &slice.agents);
        let elsewhere = self.matching_elsewhere(lists.elsewhere, &query, &slice.agents);
        let running = self.loaded.is_some() && (matches.iter().any(|session| session.running) || !elsewhere.is_empty());
        self.keep_elapsed_times_fresh(running, cx);

        let header = self.page_header(&slice.workspace_name, busy, ViewStyle { locale, theme }, cx);
        let toolbar = self
            .toolbar(by, busy, ViewStyle { locale, theme }, cx)
            .when(filtered, |toolbar| toolbar.child(self.clear_filters(locale, theme, cx)));
        let listing = SessionPageListing {
            sessions: sessions.as_ref().map(Vec::len),
            matches: &matches,
            groups: &folders,
            grouping: by,
            is_filtered: filtered,
            is_busy: busy,
            snapshot: &slice,
        };
        let here = self.sessions_here(listing, cx);
        let mut column = div().flex().flex_col().gap(px(16.)).child(header).child(toolbar).child(here);
        if sessions.is_some() && !elsewhere.is_empty() {
            column = column.child(self.sessions_elsewhere(&elsewhere, busy, ViewStyle { locale, theme }, cx));
        }
        let manage = self.manage_workspaces(&slice, busy, ViewStyle { locale, theme }, cx);
        kit::page("sessions-page", kit::WIDE_PAGE_WIDTH, column.child(manage))
    }
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| SessionsPage::new(model, window, cx)).into()
}

#[cfg(test)]
mod tests {
    use super::{Line, group_label, grouping_of, lines};
    use crate::conversation::sessions::valid_name;
    use crate::shell::abbreviate_home_under;
    use crate::conversation::sessions::SessionGrouping;

    #[test]
    fn groups_by_folder_only_when_folders_exist_and_names_the_rest() {
        assert_eq!(grouping_of(None, 0), SessionGrouping::Date);
        assert_eq!(grouping_of(None, 2), SessionGrouping::Folder);
        assert_eq!(grouping_of(Some(SessionGrouping::Agent), 2), SessionGrouping::Agent);
        assert_eq!(group_label("yesterday", None, "pt"), "Ontem");
        assert_eq!(group_label("project:", None, "en"), "No folder");
        assert_eq!(group_label("f1", Some("Bugs"), "en"), "Bugs");
    }

    #[test]
    fn names_are_trimmed_and_cut_and_paths_shortened() {
        assert_eq!(valid_name("   "), None);
        assert_eq!(valid_name(&"á".repeat(80)).unwrap().chars().count(), 60);
        assert_eq!(abbreviate_home_under("/home/a/code", "/home/a"), "~/code");
        assert_eq!(abbreviate_home_under("/home/ab", "/home/a"), "/home/ab");
    }

    #[test]
    fn groups_flatten_into_headers_rows_and_empty_notes() {
        assert_eq!(lines(&[2, 0]), [Line::Header(0), Line::Row(0, 0), Line::Row(0, 1), Line::Header(1), Line::Empty(1)]);
    }
}
