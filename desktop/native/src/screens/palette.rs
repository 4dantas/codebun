#[cfg(test)]
mod chat_effect_tests;
mod commands;
use commands::ago;
pub(crate) use commands::theme_toggle;
mod files;
mod fuzzy;
mod symbols;

use std::time::Duration;

use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use self::commands::{RowAction, Command, GitRef, Input, Row, Section, Session, SessionMatches, branch_sections, commands, label, project_rows, sections};
use self::files::{Found, file_query};
use self::fuzzy::{Query, Scope, read_query};
use crate::design::fuzzy::{fold, marks};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::screens::files::{DocumentRef, EditorCommand, open_document, run_in_editor};
use crate::screens::terminal;
use crate::design::key_badge::{key_hint, keys};
use crate::shell::{navigate, new_session, open_agent, open_session, reload, run_command, toggle_inspector, toggle_panel};
use crate::shell::project_editor::open_project_editor;
use crate::design::theme::Theme;

const HINTS: [(&str, &str, &str); 6] = [
    (">", "comandos", "commands"),
    ("/", "comando do agente", "agent command"),
    ("#", "símbolos", "symbols"),
    ("%", "texto", "text"),
    ("@", "sessões", "sessions"),
    (":", "linha", "line"),
];

const LIST_PADDING: Pixels = px(6.);
const MAX_LIST_HEIGHT: Pixels = px(440.);
const MAX_LIST_SHARE_OF_WINDOW: f32 = 0.56;
const TITLE_BAR_ALLOWANCE: Pixels = px(40.);
const PANEL_TOP_SHARE_OF_WINDOW: f32 = 0.14;
const PANEL_BOTTOM_MARGIN: Pixels = px(16.);
const INPUT_ROW_VERTICAL_PADDING: Pixels = px(6.);
const DIVIDER: Pixels = px(1.);
const HEADING_TOP_PADDING: Pixels = px(10.);
const HEADING_BOTTOM_PADDING: Pixels = px(4.);

struct FilesFirst;

impl Global for FilesFirst {}

struct SymbolsFirst;

impl Global for SymbolsFirst {}

pub fn open_symbols(model: &Entity<Model>, cx: &mut App) {
    if !model.read(cx).store.ui.palette {
        cx.set_global(SymbolsFirst);
        model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true));
    }
}

struct RecentOnly;

impl Global for RecentOnly {}

pub fn open_recent(model: &Entity<Model>, cx: &mut App) {
    if !model.read(cx).store.ui.palette {
        cx.set_global(RecentOnly);
        model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true));
    }
}

pub fn open_files(model: &Entity<Model>, cx: &mut App) {
    if !model.read(cx).store.ui.palette {
        cx.set_global(FilesFirst);
        model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true));
    }
}

struct Branches;

impl Global for Branches {}

pub fn open_branches(model: &Entity<Model>, cx: &mut App) {
    cx.set_global(Branches);
    model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true));
}

pub struct Palette {
    model: Entity<Model>,
    branches: Option<Vec<GitRef>>,
    field: Entity<InputState>,
    query: String,
    only: Option<Scope>,
    index: usize,
    recent: Vec<String>,
    projects: Vec<terminal::projects::ProjectCommands>,
    recent_only: bool,
    commands: Vec<Command>,
    sessions: SessionMatches,
    asking: Option<Task<()>>,
    files: Found,
    files_first: bool,
    asking_files: [Option<Task<()>>; 2],
    scroll: ScrollHandle,
    places: Vec<usize>,
    previous: Option<FocusHandle>,
    _subscriptions: [Subscription; 3],
}

impl Palette {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let previously_focused = window.focused(cx);
        let branches = Self::take_launch_flag::<Branches>(cx).then(Vec::new);
        let placeholder = match branches {
            Some(_) => pick(&locale, "Selecione uma branch ou digite o nome de uma nova", "Select a branch or type a new one's name"),
            None => pick(&locale, "Buscar", "Search"),
        };
        let field = cx.new(|cx| InputState::new(window, cx).placeholder(placeholder));
        field.update(cx, |field, cx| field.focus(window, cx));
        let query_subscription = Self::observe_query_input(&field, window, cx);
        let snapshot_subscription = Self::observe_snapshot(&model, cx);
        let shortcuts_subscription = Self::intercept_palette_keys(window, cx);
        let recent_only = Self::take_launch_flag::<RecentOnly>(cx);
        let native_model = model.read(cx);
        let commands = commands(&native_model.store, &native_model.slash_commands, &[], recent_only, &terminal::active_tab_and_count(&model, cx));
        let files_first = Self::take_launch_flag::<FilesFirst>(cx);
        let files = Found::stored(&model.read(cx).store.snapshot);
        let symbols_first = Self::take_launch_flag::<SymbolsFirst>(cx);
        let mut palette = Self {
            model,
            branches,
            field,
            query: String::new(),
            only: symbols_first.then_some(Scope::Symbols).or(recent_only.then_some(Scope::Commands)),
            index: 0,
            recent: Vec::new(),
            projects: Vec::new(),
            recent_only,
            commands,
            sessions: Default::default(),
            asking: None,
            files,
            files_first,
            asking_files: Default::default(),
            scroll: ScrollHandle::new(),
            places: Vec::new(),
            previous: previously_focused,
            _subscriptions: [query_subscription, snapshot_subscription, shortcuts_subscription],
        };
        if palette.branches.is_some() {
            palette.ask_branches(cx);
        } else {
            palette.ask_sessions(cx);
            palette.ask_recent(cx);
            palette.ask_projects(cx);
        }
        palette
    }

    fn take_launch_flag<T: Global>(cx: &mut App) -> bool {
        let is_requested = cx.has_global::<T>();
        if is_requested {
            cx.remove_global::<T>();
        }
        is_requested
    }

    fn observe_query_input(field: &Entity<InputState>, window: &mut Window, cx: &mut Context<Self>) -> Subscription {
        cx.subscribe_in(field, window, |this: &mut Self, field, event: &InputEvent, window, cx| match event {
            InputEvent::Change => {
                let query = field.read(cx).value().to_string();
                if query != this.query {
                    this.query = query;
                    this.index = 0;
                    this.ask_sessions(cx);
                    cx.notify();
                }
            }
            InputEvent::PressEnter { .. } => this.choose(this.index, window, cx),
            _ => {}
        })
    }

    fn observe_snapshot(model: &Entity<Model>, cx: &mut Context<Self>) -> Subscription {
        cx.subscribe(model, |this: &mut Self, _, event: &ModelEvent, cx| {
            if matches!(event, ModelEvent::Changed(changed) if changed.snapshot) {
                this.rebuild(cx);
                cx.notify();
            }
        })
    }

    fn intercept_palette_keys(window: &mut Window, cx: &mut Context<Self>) -> Subscription {
        let window_id = window.window_handle().window_id();
        let weak_palette = cx.entity().downgrade();
        cx.intercept_keystrokes(move |event, window, cx| {
            if window.window_handle().window_id() != window_id || event.keystroke.modifiers.modified() {
                return;
            }
            let key = event.keystroke.key.as_str();
            let _ = weak_palette.update(cx, |this, cx| {
                if this.model.read(cx).store.ui.palette && this.handle_key(key, window, cx) {
                    cx.stop_propagation();
                }
            });
        })
    }

    fn ask_branches(&mut self, cx: &mut Context<Self>) {
        let call = |name: &str| self.model.read(cx).call("plugin", json!({ "id": "git", "name": name }), cx);
        let (local, remote) = (call("branches"), call("remoteBranches"));
        cx.spawn(async move |this, cx| {
            let local: Vec<Value> = local.await.ok().and_then(|value| serde_json::from_value(value).ok()).unwrap_or_default();
            let remote: Vec<String> = remote.await.ok().and_then(|value| serde_json::from_value(value).ok()).unwrap_or_default();
            let mut refs: Vec<GitRef> = local
                .iter()
                .filter_map(|branch| {
                    let name = branch["name"].as_str()?.to_owned();
                    Some(GitRef { name, current: branch["current"] == true, remote: false })
                })
                .collect();
            refs.sort_by_key(|branch| !branch.current);
            refs.extend(remote.into_iter().map(|name| GitRef { name, current: false, remote: true }));
            let _ = this.update(cx, |this, cx| {
                this.branches = Some(refs);
                cx.notify();
            });
        })
        .detach();
    }

    fn rebuild(&mut self, cx: &App) {
        let terminals = terminal::active_tab_and_count(&self.model, cx);
        let native_model = self.model.read(cx);
        self.commands = commands(&native_model.store, &native_model.slash_commands, &self.recent, self.recent_only, &terminals);
        if !self.recent_only {
            self.commands.extend(project_rows(&self.projects, native_model.store.locale()));
        }
    }

    fn ask_projects(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("projectCommands", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let Ok(value) = answer.await else { return };
            let Ok(projects) = serde_json::from_value(value) else { return };
            let _ = this.update(cx, |this, cx| {
                this.projects = projects;
                this.rebuild(cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn ask_files(&mut self, cx: &mut Context<Self>) {
        let (scope, text) = match self.read_query() {
            Query::Search(scope, text) => (scope.or(self.only), text.to_owned()),
            _ => return,
        };
        if scope == Some(Scope::Symbols) {
            return self.ask_symbols(text, cx);
        }
        let name = file_query(&text).0.to_owned();
        let files = scope == Some(Scope::Files) || scope.is_none() && (!name.is_empty() || self.files_first);
        let lines = scope.is_none_or(|scope| scope == Scope::Text) && text.chars().count() >= 2;
        if !files {
            self.files.paths = (name.clone(), Vec::new());
        }
        if !lines {
            self.files.text = (text.clone(), Vec::new());
        }
        let wanted = [files.then(|| ("fileSearch", name)), lines.then(|| ("searchText", text))];
        for (slot, wanted) in wanted.into_iter().enumerate() {
            let model = self.model.clone();
            self.asking_files[slot] = wanted.map(|(command, query)| {
                cx.spawn(async move |this, cx| {
                    if !query.is_empty() {
                        cx.background_executor().timer(Duration::from_millis(120)).await;
                    }
                    let answer = cx.update(|cx| model.read(cx).call(command, json!({ "query": query }), cx));
                    let found = answer.await.unwrap_or_default();
                    let _ = this.update(cx, |this, cx| {
                        match command {
                            "fileSearch" => this.files.paths = (query, serde_json::from_value(found).unwrap_or_default()),
                            _ => this.files.text = (query, serde_json::from_value(found).unwrap_or_default()),
                        }
                        cx.notify();
                    });
                })
            });
        }
    }

    fn ask_recent(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("workspaces", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let Ok(value) = answer.await else { return };
            let Ok(recent) = serde_json::from_value::<Vec<String>>(value) else { return };
            let _ = this.update(cx, |this, cx| {
                this.recent = recent;
                this.rebuild(cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn ask_sessions(&mut self, cx: &mut Context<Self>) {
        if self.branches.is_some() {
            return;
        }
        self.ask_files(cx);
        let text = match self.read_query() {
            Query::Search(None | Some(Scope::Sessions), text) => text.to_owned(),
            _ => return,
        };
        self.request_session_page(text, 0, cx);
    }

    fn request_session_page(&mut self, text: String, offset: usize, cx: &mut Context<Self>) {
        let model = self.model.clone();
        self.asking = Some(cx.spawn(async move |this, cx| {
            if !text.is_empty() && offset == 0 {
                cx.background_executor().timer(Duration::from_millis(120)).await;
            }
            let search = text.chars().count() >= 2;
            let answer = cx.update(|cx| match search {
                true => model.read(cx).call("searchSessions", json!({ "query": text, "offset": offset }), cx),
                false => model.read(cx).call("sessions", Value::Null, cx),
            });
            let Ok(found) = answer.await else { return };
            let _ = this.update(cx, |this, cx| {
                let locale = this.model.read(cx).store.locale();
                let page = if search { &found["results"] } else { &found };
                let results = read_sessions(page, search, &text, now(), locale);
                let total = found.get("total").and_then(Value::as_u64).map_or(results.len(), |count| count as usize);
                if offset == 0 {
                    this.sessions = SessionMatches { query: text, results, total };
                } else if this.sessions.query == text && this.sessions.results.len() == offset {
                    this.sessions.results.extend(results);
                    this.sessions.total = total;
                }
                cx.notify();
            });
        }));
    }

    fn read_query(&self) -> Query<'_> {
        read_query(&self.query, self.recent_only)
    }

    fn build(&self, cx: &App) -> Vec<Section> {
        let store = &self.model.read(cx).store;
        if let Some(refs) = &self.branches {
            return branch_sections(refs, &self.query, store.locale());
        }
        sections(&Input {
            query: &self.query,
            only: self.only,
            commands: &self.commands,
            sessions: &self.sessions,
            tasks: store.snapshot["tasks"].as_array().map_or(&[], Vec::as_slice),
            files: &self.files,
            files_first: self.files_first,
            is_literal: self.recent_only,
            locale: store.locale(),
        })
    }

    fn handle_key(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let count: usize = self.build(cx).iter().map(|section| section.rows.len()).sum();
        let last = count.saturating_sub(1);
        let active = self.index.min(last);
        let next = match key {
            "down" => if active >= last { 0 } else { active + 1 },
            "up" => if active == 0 { last } else { active - 1 },
            "pagedown" => (active + 8).min(last),
            "pageup" => active.saturating_sub(8),
            "escape" => {
                self.close(window, cx);
                return true;
            }
            "backspace" if self.query.is_empty() && self.only.is_some() => {
                self.widen(cx);
                0
            }
            _ => return false,
        };
        self.index = next;
        if let Some(&place) = self.places.get(next) {
            self.scroll.scroll_to_item(place);
        }
        cx.notify();
        true
    }

    fn widen(&mut self, cx: &mut Context<Self>) {
        self.only = None;
        if std::mem::take(&mut self.recent_only) {
            self.rebuild(cx);
        }
        self.ask_sessions(cx);
    }

    pub fn close(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(previous) = self.previous.take() {
            previous.focus(window, cx);
        }
        self.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = false));
    }

    fn type_in(&mut self, text: String, window: &mut Window, cx: &mut Context<Self>) {
        self.query = text.clone();
        self.index = 0;
        self.field.update(cx, |field, cx| field.set_value(text, window, cx));
        cx.notify();
    }

    fn choose(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let rows: Vec<Row> = self.build(cx).into_iter().flat_map(|section| section.rows).collect();
        let Some(row) = rows.into_iter().nth(index.min(self.places.len().saturating_sub(1))) else { return };
        let Some(action) = self.refine(row.act, window, cx) else { return };
        self.close(window, cx);
        run_action(action, self.model.clone(), window, cx);
    }

    fn refine(&mut self, action: RowAction, window: &mut Window, cx: &mut Context<Self>) -> Option<RowAction> {
        match action {
            RowAction::Type(text) => {
                self.type_in(text, window, cx);
                self.ask_sessions(cx);
            }
            RowAction::MoreSessions => {
                self.request_session_page(self.sessions.query.clone(), self.sessions.results.len(), cx);
            }
            RowAction::Narrow(scope) => {
                self.only = Some(scope);
                self.index = 0;
                self.ask_sessions(cx);
                cx.notify();
            }
            RowAction::Files => {
                self.files_first = true;
                self.only = None;
                self.type_in(String::new(), window, cx);
                self.ask_sessions(cx);
            }
            RowAction::ShowRecent => {
                self.recent_only = true;
                self.rebuild(cx);
                self.only = Some(Scope::Commands);
                self.type_in(String::new(), window, cx);
            }
            other => return Some(other),
        }
        None
    }
}

fn run_action(action: RowAction, model: Entity<Model>, window: &mut Window, cx: &mut App) {
    match action {
        RowAction::View(view) => navigate(&model, &view, cx),
        RowAction::Settings(section) if section == "execution" => crate::screens::orchestrator::show_execution(&model, cx),
        RowAction::Settings(section) => model.update(cx, |model, cx| {
            model.set_ui(cx, |ui| {
                ui.view = "settings".into();
                ui.settings_section = Some(section.into());
            })
        }),
        RowAction::OpenExecution => crate::screens::orchestrator::show_execution(&model, cx),
        RowAction::Call(name, input) => run_command(&model, name, input, window, cx),
        RowAction::EditProject(project) => open_project_editor(model, project, window, cx),
        RowAction::NewSession => new_session(&model, window, cx),
        RowAction::OpenSession(id) => match model.read(cx).store.conversation_id() == Some(id.as_str()) {
            true => navigate(&model, "agent", cx),
            false => open_session(&model, &id, window, cx),
        },
        RowAction::Task(id) => open_agent(&model, Some(id), cx),
        RowAction::Terminal => toggle_panel(&model, cx),
        RowAction::Inspector => toggle_inspector(&model, cx),
        RowAction::Reload => reload(&model, window, cx),
        RowAction::Open(path, line) => open_document(DocumentRef { path, line, reveal: false }, &model, cx),
        RowAction::OpenAgents => open_agent(&model, None, cx),
        RowAction::Editor(command) => run_in_editor(command, &model, cx),
        RowAction::PickFiles => crate::screens::files::pick_and_open(&model, window, cx).detach(),
        RowAction::Whiteboard => crate::screens::whiteboard::open_dock(&model, cx),
        RowAction::RoundChanges => crate::screens::files::open_round_changes(&model, window, cx),
        RowAction::McpServers => crate::screens::extensions::show_mcp_servers(&model, cx),
        RowAction::Panel(tab) => model.update(cx, |model, cx| {
            model.set_ui(cx, |ui| {
                ui.panel = true;
                ui.panel_tab = Some(tab.into());
            })
        }),
        RowAction::Terminals(command) => terminal::run_panel_command(&model, command, window, cx),
        RowAction::ToggleBlame => run_in_editor(EditorCommand::ToggleBlame, &model, cx),
        RowAction::ClearTestRuns => run_in_editor(EditorCommand::ClearTestRuns, &model, cx),
        RowAction::Remote => crate::screens::settings::open_remote(&model, window, cx),
        RowAction::Zoom(step) => crate::screens::settings::zoom(&model, step, cx),
        RowAction::RunCommand(root_id, id) => terminal::run_project_command(&model, root_id, id, window, cx),
        RowAction::Recent(places) => crate::screens::files::show_recent(places, &model, cx),
        RowAction::Type(_) | RowAction::Narrow(_) | RowAction::ShowRecent | RowAction::Files | RowAction::MoreSessions => {}
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

fn read_sessions(found: &Value, search: bool, text: &str, now: i64, locale: &str) -> Vec<Session> {
    let field = |value: &Value, key: &str| value[key].as_str().unwrap_or_default().to_owned();
    found
        .as_array()
        .into_iter()
        .flatten()
        .filter(|item| search || item["current"] != true && fold(&field(item, "title")).contains(&fold(text)))
        .map(|item| {
            let at = field(item, if search { "at" } else { "createdAt" });
            let when = chrono::DateTime::parse_from_rfc3339(&at).map(|at| ago(now - at.timestamp(), locale)).unwrap_or_default();
            Session { id: field(item, "id"), title: field(item, "title"), snippet: field(item, "snippet"), when }
        })
        .collect()
}

fn highlighted_matches(text: &str, query: &str, loose: bool, theme: &Theme) -> StyledText {
    let byte = |at: usize| text.char_indices().nth(at).map_or(text.len(), |(index, _)| index);
    let style = HighlightStyle { color: Some(theme.accent), font_weight: Some(FontWeight::SEMIBOLD), ..Default::default() };
    let ranges: Vec<_> = marks(query, text, loose).into_iter().map(|(from, to)| (byte(from)..byte(to), style)).collect();
    StyledText::new(text.to_owned()).with_highlights(ranges)
}

impl Palette {
    fn section_heading(title: String, theme: &Theme) -> Div {
        div()
            .flex_shrink_0()
            .px(px(8.))
            .pt(HEADING_TOP_PADDING)
            .pb(HEADING_BOTTOM_PADDING)
            .truncate()
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.muted)
            .child(title)
    }

    fn result_row(&self, here: usize, selected: bool, row: &Row, text: &str, cx: &mut Context<Self>) -> Stateful<Div> {
        let theme = Theme::global(cx);
        let more = matches!(row.act, RowAction::Narrow(_));
        let color = if selected { theme.fg } else { theme.muted };
        div()
                .id(("palette-row", here))
                .h(theme.control.md)
                .flex_shrink_0()
                .px(px(8.))
                .flex()
                .items_center()
                .gap(px(10.))
                .rounded(theme.radius_md)
                .when(selected, |el| el.bg(theme.hover))
                .on_mouse_move(cx.listener(move |this, _, _, cx| {
                    if this.index != here {
                        this.index = here;
                        cx.notify();
                    }
                }))
                .on_click(cx.listener(move |this, _, window, cx| this.choose(here, window, cx)))
                .child(kit::icon(&row.icon, theme.icon.md, color))
                .child(
                    div()
                        .truncate()
                        .map(|el| match !row.detail.is_empty() && row.hint.is_empty() {
                            true => el.min_w_0().flex_1(),
                            false => el.flex_shrink_0().max_w(px(430.)),
                        })
                        .when(row.mono, |el| el.font_family(theme.mono.clone()).text_size(theme.text_sm.size))
                        .when(more, |el| el.text_color(theme.muted))
                        .child(highlighted_matches(&row.title, &text, row.loose, theme)),
                )
                .when(!row.hint.is_empty() || row.detail.is_empty(), |el| {
                    el.child(
                        div()
                            .min_w_0()
                            .flex_1()
                            .truncate()
                            .text_color(theme.muted)
                            .text_size(theme.text_sm.size)
                            .child(highlighted_matches(&row.hint.replace('\n', " "), &text, false, theme)),
                    )
                })
                .when(!row.detail.is_empty(), |el| {
                    el.child(
                        div()
                            .flex_shrink_0()
                            .max_w(px(250.))
                            .truncate()
                            .when(row.mono, |el| el.font_family(theme.mono.clone()))
                            .text_size(theme.text_xs.size)
                            .text_color(theme.muted)
                            .child(row.detail.clone()),
                    )
                })
                .when_some(row.shortcut.as_deref(), |el, shortcut| el.child(keys(shortcut, theme)))
    }

    fn result_list(&mut self, sections: &[Section], text: &str, locale: &str, cx: &mut Context<Self>) -> (Vec<AnyElement>, Vec<Pixels>) {
        let theme = Theme::global(cx).clone();
        let heading_height = HEADING_TOP_PADDING + HEADING_BOTTOM_PADDING + theme.text_xs.line;
        let mut content_height = px(0.);
        let mut row_bottoms = Vec::new();
        let count: usize = sections.iter().map(|section| section.rows.len()).sum();
        let active = self.index.min(count.saturating_sub(1));
        let mut children: Vec<AnyElement> = Vec::new();
        let mut places = Vec::with_capacity(count);
        let mut position = 0;
        for section in sections {
            if section.labelled && section.rows.first().is_some_and(|row| row.heading.is_empty()) {
                children.push(Self::section_heading(label(section.scope, locale).to_owned(), &theme).into_any_element());
                content_height += heading_height;
            }
            let mut last = "";
            for row in &section.rows {
                if !row.heading.is_empty() && row.heading != last {
                    children.push(Self::section_heading(row.heading.clone(), &theme).into_any_element());
                    content_height += heading_height;
                }
                last = &row.heading;
                places.push(children.len());
                children.push(self.result_row(position, position == active, row, text, cx).into_any_element());
                content_height += theme.control.md;
                row_bottoms.push(content_height);
                position += 1;
            }
        }
        self.places = places;
        (children, row_bottoms)
    }

    fn empty_message(&self, text: &str, locale: &str) -> String {
        match text.is_empty() {
            _ if matches!(self.read_query(), Query::Line(_)) => match self.files.active {
                Some(_) => pick(locale, "Digite o número da linha.", "Type the line number.").to_owned(),
                None => pick(locale, "Nenhum arquivo aberto.", "No file open.").to_owned(),
            },
            _ if matches!(self.read_query(), Query::Search(Some(Scope::Text), _)) && text.chars().count() < 2 => {
                pick(locale, "Digite pelo menos 2 caracteres.", "Type at least 2 characters.").to_owned()
            }
            true if self.recent_only => pick(locale, "Nenhum projeto recente.", "No recent projects.").to_owned(),
            true => pick(locale, "Nada para mostrar.", "Nothing to show.").to_owned(),
            false => format!("{} “{text}”.", pick(locale, "Nada encontrado para", "Nothing found for")),
        }
    }

    fn narrowed_chip(&self, scope: Scope, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        div()
            .id("palette-narrowed")
            .h(theme.control.xs)
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(4.))
            .rounded(theme.radius_pill)
            .bg(theme.hover)
            .text_size(theme.text_xs.size)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .on_click(cx.listener(|this, _, _, cx| {
                this.widen(cx);
                cx.notify();
            }))
            .child(label(scope, locale))
            .child(kit::icon("X", theme.icon.xs, theme.muted))
    }

    fn input_row(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let narrowed = match self.read_query() {
            Query::Search(None, _) => self.only,
            _ => None,
        };
        let input = Styled::h(kit::search_input(&self.field, theme).appearance(false), theme.control.lg);
        let input = input.when_some(narrowed, |input, scope| {
            input.prefix(
                div().flex().items_center().gap(px(10.))
                    .child(kit::icon("Search", theme.icon.md, theme.subtle))
                    .child(self.narrowed_chip(scope, locale, theme, cx)),
            )
        });
        div()
            .min_h(theme.control.lg)
            .py(INPUT_ROW_VERTICAL_PADDING)
            .flex_shrink_0()
            .px(px(16.))
            .flex()
            .items_center()
            .gap(px(10.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                div().flex_1().min_w_0().text_size(theme.text_md.size).child(input),
            )
    }
}

fn panel_top(viewport_height: Pixels) -> Pixels {
    (viewport_height - TITLE_BAR_ALLOWANCE) * PANEL_TOP_SHARE_OF_WINDOW
}

fn list_height_limit(viewport_height: Pixels, shows_prefix_hints: bool, theme: &Theme) -> Pixels {
    let input_row = theme.control.lg + INPUT_ROW_VERTICAL_PADDING * 2. + DIVIDER;
    let prefix_hints = if shows_prefix_hints { theme.control.md } else { px(0.) };
    let chrome = input_row + prefix_hints + theme.control.md + DIVIDER * 2.;
    let room_below_top = viewport_height - panel_top(viewport_height) - PANEL_BOTTOM_MARGIN - chrome;
    MAX_LIST_HEIGHT
        .min(viewport_height * MAX_LIST_SHARE_OF_WINDOW)
        .min(room_below_top)
        .max(theme.control.md + LIST_PADDING * 2.)
}

fn list_height_ending_on_a_row(row_bottoms: &[Pixels], limit: Pixels) -> Pixels {
    let room = limit - LIST_PADDING * 2.;
    row_bottoms.iter().rev().copied().find(|bottom| *bottom <= room).unwrap_or(room) + LIST_PADDING * 2.
}

fn hint_bar(theme: &Theme) -> Div {
    div()
        .h(theme.control.md)
        .flex_shrink_0()
        .px(px(16.))
        .flex()
        .items_center()
        .gap(px(16.))
        .overflow_hidden()
        .whitespace_nowrap()
        .text_size(theme.text_xs.size)
        .text_color(theme.muted)
}

impl Render for Palette {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let built = self.build(cx);
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale = locale.as_str();
        let text = match self.read_query() {
            _ if self.branches.is_some() => self.query.trim().to_owned(),
            Query::Search(_, text) | Query::Slash(text) | Query::Line(text) => text.to_owned(),
        };
        let count: usize = built.iter().map(|section| section.rows.len()).sum();
        let (children, row_bottoms) = self.result_list(&built, &text, locale, cx);
        let empty = self.empty_message(&text, locale);
        let viewport = window.viewport_size();
        let shows_prefix_hints = self.query.is_empty() && self.only.is_none() && self.branches.is_none();
        let bar = || hint_bar(theme);
        let hint = |key: &'static str, text: &'static str| key_hint(key, text, theme);
        let prefix_hints = HINTS.map(|(prefix, hint_pt, hint_en)| {
            div()
                .id(prefix)
                .cursor_pointer()
                .hover(|el| el.text_color(theme.fg))
                .on_click(cx.listener(move |this, _, window, cx| {
                    this.type_in(prefix.to_owned(), window, cx);
                    this.ask_sessions(cx);
                }))
                .child(hint(prefix, pick(locale, hint_pt, hint_en)))
        });
        let panel = div()
            .id("palette")
            .occlude()
            .w(px(640.).min(viewport.width - px(32.)))
            .flex()
            .flex_col()
            .overflow_hidden()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line)
            .bg(theme.overlay)
            .shadow_2xl()
            .on_mouse_down(MouseButton::Left, |_, window, cx| {
                window.prevent_default();
                cx.stop_propagation();
            })
            .child(self.input_row(locale, theme, cx))
            .when(shows_prefix_hints, |el| {
                el.child(bar().border_b_1().border_color(theme.line_subtle).child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .h(theme.text_md.line)
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap_x(px(12.))
                        .gap_y(theme.control.md)
                        .overflow_hidden()
                        .children(prefix_hints),
                ))
            })
            .child(
                div()
                    .id("palette-list")
                    .flex_shrink_0()
                    .max_h(list_height_ending_on_a_row(&row_bottoms, list_height_limit(viewport.height, shows_prefix_hints, theme)))
                    .flex()
                    .flex_col()
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .p(LIST_PADDING)
                    .when(count == 0, |el| {
                        el.child(div().px(px(12.)).py(px(24.)).text_center().text_color(theme.muted).child(empty))
                    })
                    .children(children),
            )
            .child(bar().border_t_1().border_color(theme.line_subtle).children([
                hint("↑ ↓", pick(locale, "navegar", "navigate")),
                hint("Enter", pick(locale, "abrir", "open")),
                hint("Esc", pick(locale, "fechar", "close")),
            ]));
        div()
            .id("palette-scrim")
            .size_full()
            .occlude()
            .flex()
            .flex_col()
            .items_center()
            .pt(panel_top(viewport.height))
            .bg(theme.scrim)
            .text_color(theme.fg)
            .on_mouse_down(MouseButton::Left, cx.listener(|this, _, window, cx| this.close(window, cx)))
            .child(panel)
    }
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| Palette::new(model, window, cx)).into()
}

#[cfg(test)]
mod tests {
    use super::{LIST_PADDING, list_height_ending_on_a_row};
    use gpui_kit::px;

    #[test]
    fn list_height_stops_at_the_last_row_that_fits() {
        let row_bottoms = [px(30.), px(62.), px(94.), px(126.)];
        assert_eq!(list_height_ending_on_a_row(&row_bottoms, px(120.)), px(94.) + LIST_PADDING * 2.);
        assert_eq!(list_height_ending_on_a_row(&row_bottoms, px(400.)), px(126.) + LIST_PADDING * 2.);
        assert_eq!(list_height_ending_on_a_row(&[], px(200.)), px(200.));
    }
}
