mod requests;
mod results;

#[cfg(test)]
mod chat_effect_tests;
mod commands;
use crate::design::WindowScope;
use crate::screens::palette::commands::RecentCommands;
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
        let commands = commands(
            &native_model.store,
            &native_model.slash_commands,
            RecentCommands { recent: &[], recent_only },
            &terminal::active_tab_and_count(&model, cx),
        );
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
        self.commands = commands(
            &native_model.store,
            &native_model.slash_commands,
            RecentCommands { recent: &self.recent, recent_only: self.recent_only },
            &terminals,
        );
        if !self.recent_only {
            self.commands.extend(project_rows(&self.projects, native_model.store.locale()));
        }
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
        RowAction::Call(name, input) => run_command(&model, name, input, WindowScope { window, cx }),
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
        RowAction::RunCommand(root_id, id) => terminal::run_project_command(&model, root_id, id, WindowScope { window, cx }),
        RowAction::Recent(places) => crate::screens::files::show_recent(places, &model, cx),
        RowAction::Type(_) | RowAction::Narrow(_) | RowAction::ShowRecent | RowAction::Files | RowAction::MoreSessions => {}
    }
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

struct SessionSearch<'a> {
    search: bool,
    text: &'a str,
}

fn read_sessions(found: &Value, SessionSearch { search, text }: SessionSearch<'_>, now: i64, locale: &str) -> Vec<Session> {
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

struct ResultFocus {
    here: usize,
    selected: bool,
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
