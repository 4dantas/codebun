mod emulator;
mod keys;
mod panel_header;
pub mod links;
pub mod projects;
mod screen;

use std::cell::Cell;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

use gpui_kit::component::notification::Notification;
use gpui_kit::component::{Icon, WindowExt as _};
use gpui_kit::*;
use serde::Deserialize;
use serde_json::json;

use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::screens::settings::ui;
use crate::design::key_badge::tooltip;
use crate::host::store::Store;
use crate::design::theme::Theme;
use emulator::Size as Cells;
use screen::{CycleTab, TerminalScreen};

thread_local! {
    static LAST_FITTED_SIZE: Cell<(usize, usize)> = const { Cell::new((80, 24)) };
}

const FINISHED_LOGIN_CLOSE_DELAY: Duration = Duration::from_millis(1500);

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct TerminalInfo {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub root_id: Option<String>,
    pub cwd: Option<String>,
    pub command_id: Option<String>,
    pub command_exit_code: Option<i64>,
    pub engine: Option<String>,
    pub hidden: bool,
    pub exit_code: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Folder {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub available: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct PanelState {
    ui_locale: &'static str,
    ready: bool,
    terminals: Vec<TerminalInfo>,
    folders: Vec<Folder>,
    active_root: String,
    terminal_scope: String,
    feature_tabs: Vec<panel_header::FeaturePanelTab>,
    panel: bool,
    tab: Option<String>,
}

fn list<T: for<'de> Deserialize<'de>>(store: &Store, pointer: &str) -> Vec<T> {
    store.snapshot.pointer(pointer).cloned().and_then(|v| serde_json::from_value(v).ok()).unwrap_or_default()
}

fn read_panel_state(store: &Store, ready: bool) -> PanelState {
    let workspace = store.workspace_scope();
    PanelState {
        ui_locale: store.locale(),
        ready,
        terminals: list(store, "/terminals"),
        folders: workspace.folders_value().cloned().and_then(|folders| serde_json::from_value(folders).ok()).unwrap_or_default(),
        active_root: workspace.active_root_id().to_owned(),
        terminal_scope: workspace.terminal_scope().to_owned(),
        feature_tabs: panel_header::read_feature_tabs(&store.snapshot, store.ui.panel_tab.as_deref(), store.locale()),
        panel: store.ui.panel,
        tab: store.ui.panel_tab.clone(),
    }
}

fn tab_terminals<'a>(terminals: &'a [TerminalInfo], selected: Option<&str>) -> Vec<&'a TerminalInfo> {
    terminals.iter().filter(|terminal| !terminal.hidden || Some(terminal.id.as_str()) == selected).collect()
}

fn active_terminal<'a>(terminals: &'a [TerminalInfo], selected: Option<&str>) -> Option<&'a TerminalInfo> {
    terminals.iter().find(|terminal| Some(terminal.id.as_str()) == selected).or_else(|| terminals.iter().rev().find(|terminal| !terminal.hidden))
}

fn was_selected_terminal_closed(before: &[TerminalInfo], now: &[TerminalInfo], selected: Option<&str>) -> bool {
    let has = |list: &[TerminalInfo]| list.iter().any(|t| Some(t.id.as_str()) == selected);
    has(before) && !has(now)
}

fn can_focus_shown(shown: &str, selected: Option<&str>) -> bool {
    selected.is_none_or(|selected| selected == shown)
}

fn neighbor_tab_id(terminals: &[TerminalInfo], selected: Option<&str>, step: i32) -> Option<String> {
    let tabs = tab_terminals(terminals, selected);
    let current = active_terminal(terminals, selected)?;
    let index = tabs.iter().position(|terminal| terminal.id == current.id)? as i32;
    let len = tabs.len() as i32;
    Some(tabs[(index + step).rem_euclid(len) as usize].id.clone())
}

pub struct TerminalPanel {
    model: Entity<Model>,
    state: PanelState,
    selected: Option<String>,
    tabs_scroll: ScrollHandle,
    revealed_tab: Option<String>,
    pending_shell: Option<Task<()>>,
    error: Option<String>,
    is_focus_requested: bool,
    was_open_at_window_start: bool,
    has_requested_shell: bool,
    new_terminal_root: Option<String>,
    screens: HashMap<String, Entity<TerminalScreen>>,
    fixed: HashMap<String, AnyView>,
    known_tab_ids: HashSet<String>,
    closing_login_ids: HashSet<String>,
    _subscriptions: Vec<Subscription>,
}

struct MountedPanels(HashMap<EntityId, AnyView>);
impl Global for MountedPanels {}

pub fn mount(model: &Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    let key = model.entity_id();
    if let Some(view) = cx.try_global::<MountedPanels>().and_then(|panels| panels.0.get(&key)) {
        return view.clone();
    }
    if cx.try_global::<MountedPanels>().is_none() {
        screen::bind_keys(cx);
    }
    let panel: AnyView = cx.new(|cx| TerminalPanel::new(model.clone(), window, cx)).into();
    cx.default_global::<MountedPanels>().0.insert(key, panel.clone());
    cx.observe_release(model, move |_, cx| {
        cx.default_global::<MountedPanels>().0.remove(&key);
    })
    .detach();
    panel
}

impl Default for MountedPanels {
    fn default() -> Self {
        Self(HashMap::new())
    }
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    mount(&model, window, cx)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum PanelCommand {
    New,
    Next,
    Close,
    Clear,
}

pub fn active_tab_and_count(model: &Entity<Model>, cx: &App) -> (Option<(String, String)>, usize) {
    let terminals: Vec<TerminalInfo> = list(&model.read(cx).store, "/terminals");
    let selected = panel_of(model, cx).and_then(|panel| panel.read(cx).selected.clone());
    let active = active_terminal(&terminals, selected.as_deref()).map(|terminal| (terminal.id.clone(), terminal.title.clone()));
    (active, tab_terminals(&terminals, selected.as_deref()).len())
}

fn panel_of(model: &Entity<Model>, cx: &App) -> Option<Entity<TerminalPanel>> {
    let view = cx.try_global::<MountedPanels>()?.0.get(&model.entity_id())?.clone();
    view.downcast::<TerminalPanel>().ok()
}

pub fn run_panel_command(model: &Entity<Model>, command: PanelCommand, window: &mut Window, cx: &mut App) {
    let Ok(panel) = mount(model, window, cx).downcast::<TerminalPanel>() else { return };
    panel.update(cx, |panel, cx| {
        let selected = panel.selected.clone();
        let current = active_terminal(&panel.state.terminals, selected.as_deref()).map(|t| t.id.clone());
        match command {
            PanelCommand::New => {
                let root = panel.new_terminal_root_id();
                panel.open_shell(true, Some(root), cx);
            }
            PanelCommand::Next => {
                if let Some(id) = neighbor_tab_id(&panel.state.terminals, selected.as_deref(), 1) {
                    panel.select(id, cx);
                }
            }
            PanelCommand::Close => {
                if let Some(id) = current {
                    panel.close_terminal(&id, cx);
                }
            }
            PanelCommand::Clear => {
                if let Some(id) = current {
                    let screen = panel.screen(&id, window, cx);
                    screen.update(cx, |screen, cx| screen.clear(cx));
                    panel.select(id, cx);
                }
            }
        }
    });
}

pub fn run_project_command(model: &Entity<Model>, root_id: String, id: String, window: &mut Window, cx: &mut App) {
    let terminal_scope = model.read(cx).store.workspace_scope().terminal_scope().to_owned();
    let answer = model.read(cx).call("projectCommandRun", json!({ "rootId": root_id, "id": id }), cx);
    let model = model.clone();
    window
        .spawn(cx, async move |cx| {
            let result = answer.await;
            let _ = cx.update(|window, cx| match result {
                _ if model.read(cx).store.workspace_scope().terminal_scope() != terminal_scope => {}
                Ok(info) => {
                    model.update(cx, |model, cx| {
                        model.set_ui(cx, |ui| {
                            ui.panel = true;
                            ui.panel_tab = None;
                        })
                    });
                    if let Some(id) = info["id"].as_str() {
                        select_terminal(&model, id.to_owned(), cx);
                    }
                }
                Err(error) => window.push_notification(Notification::error(error), cx),
            });
        })
        .detach();
}

pub(crate) fn select_terminal(model: &Entity<Model>, id: String, cx: &mut App) {
    let panel = cx.try_global::<MountedPanels>().and_then(|panels| panels.0.get(&model.entity_id())).cloned();
    if let Some(panel) = panel.and_then(|view| view.downcast::<TerminalPanel>().ok()) {
        panel.update(cx, |panel, cx| panel.select(id, cx));
    }
}

impl TerminalPanel {
    fn new(model: Entity<Model>, _window: &mut Window, cx: &mut Context<Self>) -> Self {
        let events = cx.subscribe(&model, |this: &mut Self, model, event: &ModelEvent, cx| {
            let ModelEvent::Changed(changed) = event else { return };
            if !(changed.snapshot || changed.ui) {
                return;
            }
            let next = {
                let model = model.read(cx);
                read_panel_state(&model.store, model.ready)
            };
            if next != this.state {
                let before = std::mem::replace(&mut this.state, next);
                this.apply_state_change(&before, cx);
                cx.notify();
            }
        });
        let initial = {
            let model = model.read(cx);
            read_panel_state(&model.store, model.ready)
        };
        let mut panel = Self {
            was_open_at_window_start: initial.panel,
            state: PanelState::default(),
            model,
            selected: None,
            tabs_scroll: ScrollHandle::new(),
            revealed_tab: None,
            pending_shell: None,
            error: None,
            is_focus_requested: false,
            has_requested_shell: false,
            new_terminal_root: None,
            screens: HashMap::new(),
            fixed: HashMap::new(),
            known_tab_ids: HashSet::new(),
            closing_login_ids: HashSet::new(),
            _subscriptions: vec![events],
        };
        let before = std::mem::replace(&mut panel.state, initial);
        panel.apply_state_change(&before, cx);
        panel
    }

    fn update_selection(&mut self, before: &PanelState, has_scope_changed: bool) {
        if self.state.panel != before.panel || has_scope_changed {
            self.revealed_tab = None;
        }
        if !self.state.panel || has_scope_changed {
            self.has_requested_shell = false;
        }
        if has_scope_changed {
            self.selected = None;
            self.new_terminal_root = None;
            self.pending_shell = None;
            self.error = None;
            self.is_focus_requested = false;
        } else if was_selected_terminal_closed(&before.terminals, &self.state.terminals, self.selected.as_deref()) {
            self.selected = None;
            self.is_focus_requested = true;
        }
    }

    fn apply_state_change(&mut self, before: &PanelState, cx: &mut Context<Self>) {
        let has_scope_changed = self.state.terminal_scope != before.terminal_scope;
        self.update_selection(before, has_scope_changed);
        let visible: Vec<TerminalInfo> = tab_terminals(&self.state.terminals, self.selected.as_deref()).into_iter().cloned().collect();
        let should_follow_login = !has_scope_changed || before.terminal_scope.is_empty();
        self.follow_login_terminals(&visible, should_follow_login, cx);
        let emptied = !has_scope_changed && !self.known_tab_ids.is_empty() && visible.is_empty();
        if emptied && self.state.tab.is_none() {
            self.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.panel = false));
        }
        self.known_tab_ids = visible.iter().map(|terminal| terminal.id.clone()).collect();
        let terminals = &self.state.terminals;
        self.screens.retain(|id, _| terminals.iter().any(|terminal| &terminal.id == id));
        for terminal in terminals.iter().filter(|terminal| !terminal.hidden && terminal.exit_code.is_some()) {
            if let Some(screen) = self.screens.get(&terminal.id) {
                screen.update(cx, |screen, cx| screen.mark_exited(cx));
            }
        }
        if !self.state.panel || self.state.tab != before.tab {
            self.fixed.remove("commands");
            self.fixed.remove("containers");
        }
        let shown = self.state.ready && self.state.panel && self.state.tab.is_none();
        let none = self.selected.is_none() && active_terminal(terminals, None).is_none();
        if shown && !emptied && !self.has_requested_shell && self.pending_shell.is_none() && none {
            self.has_requested_shell = true;
            let focus = !std::mem::take(&mut self.was_open_at_window_start);
            self.open_shell(focus, None, cx);
        }
    }

    fn follow_login_terminals(&mut self, terminals: &[TerminalInfo], should_select: bool, cx: &mut Context<Self>) {
        for terminal in terminals.iter().filter(|terminal| terminal.kind == "login") {
            if should_select && !self.known_tab_ids.contains(&terminal.id) && terminal.exit_code.is_none() {
                self.select(terminal.id.clone(), cx);
            }
            if terminal.exit_code == Some(0) && self.closing_login_ids.insert(terminal.id.clone()) {
                let id = terminal.id.clone();
                cx.spawn(async move |this, cx| {
                    cx.background_executor().timer(FINISHED_LOGIN_CLOSE_DELAY).await;
                    let _ = this.update(cx, |this, cx| {
                        this.closing_login_ids.remove(&id);
                        this.close_terminal(&id, cx);
                    });
                })
                .detach();
            }
        }
    }

    fn select(&mut self, id: String, cx: &mut Context<Self>) {
        self.was_open_at_window_start = false;
        self.revealed_tab = None;
        self.selected = Some(id);
        self.is_focus_requested = true;
        self.model.update(cx, |m, cx| {
            m.set_ui(cx, |ui| {
                ui.panel = true;
                ui.panel_tab = None;
            })
        });
        cx.notify();
    }

    fn open_shell(&mut self, focus: bool, root: Option<String>, cx: &mut Context<Self>) {
        if self.pending_shell.is_some() {
            return;
        }
        self.error = None;
        self.has_requested_shell = true;
        self.model.update(cx, |m, cx| {
            m.set_ui(cx, |ui| {
                ui.panel = true;
                ui.panel_tab = None;
            })
        });
        let (cols, rows) = LAST_FITTED_SIZE.get();
        let call = self.model.read(cx).call("terminalOpen", json!({ "cols": cols, "rows": rows, "rootId": root }), cx);
        self.pending_shell = Some(cx.spawn(async move |this, cx| {
            let info = call.await;
            let _ = this.update(cx, |this, cx| {
                this.pending_shell = None;
                match info {
                    Ok(value) => {
                        if let Some(id) = value["id"].as_str() {
                            this.selected = Some(id.to_owned());
                        }
                        this.is_focus_requested |= focus;
                    }
                    Err(error) => this.error = Some(error),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn close_terminal(&self, id: &str, cx: &mut Context<Self>) {
        self.model.read(cx).call("terminalClose", json!({ "id": id }), cx).detach();
    }

    fn screen(&mut self, id: &str, window: &mut Window, cx: &mut Context<Self>) -> Entity<TerminalScreen> {
        if let Some(screen) = self.screens.get(id) {
            return screen.clone();
        }
        let (cols, rows) = LAST_FITTED_SIZE.get();
        let model = self.model.clone();
        let screen = cx.new(|cx| TerminalScreen::new(id.to_owned(), model, Cells { cols, rows }, window, cx));
        let exited = self.state.terminals.iter().any(|t| t.id == id && !t.hidden && t.exit_code.is_some());
        if exited {
            screen.update(cx, |screen, cx| screen.mark_exited(cx));
        }
        self._subscriptions.push(cx.subscribe(&screen, |this: &mut Self, _, CycleTab(step), cx| {
            if let Some(id) = neighbor_tab_id(&this.state.terminals, this.selected.as_deref(), *step) {
                this.select(id, cx);
            }
        }));
        self.screens.insert(id.to_owned(), screen.clone());
        screen
    }

    fn new_terminal_root_id(&self) -> String {
        let folders = &self.state.folders;
        self.new_terminal_root
            .clone()
            .filter(|id| folders.iter().any(|folder| &folder.id == id && folder.available))
            .unwrap_or_else(|| self.state.active_root.clone())
    }
}

fn login_notice(terminal: &TerminalInfo, ui_locale: &'static str, theme: &Theme) -> Stateful<Div> {
    let name = terminal.engine.as_deref().map(|engine| theme.agents.name(engine)).unwrap_or(&terminal.title).to_owned();
    let (text, hint) = if ui_locale == "es" {
        (format!("Inicio de sesión oficial de {name}"), "CodeBun no lee ni guarda lo que escribes aquí.")
    } else if ui_locale == "de" {
        (format!("Offizielle Anmeldung bei {name}"), "CodeBun liest und speichert deine Eingaben hier nicht.")
    } else if ui_locale == "fr" {
        (format!("Connexion officielle à {name}"), "CodeBun ne lit ni ne conserve ce que vous saisissez ici.")
    } else if ui_locale == "pt" {
        (
            format!("Login oficial do {name}"),
            "O CodeBun não lê nem guarda o que você digita aqui.",
        )
    } else {
        (format!("Official {name} sign-in"), "CodeBun does not read or store what you type here.")
    };
    div()
        .id("terminal-login-notice")
        .tooltip(tooltip(hint))
        .min_h(theme.control.sm)
        .flex_shrink_0()
        .flex()
        .items_center()
        .gap(px(8.))
        .px(px(12.))
        .py(px(4.))
        .border_b_1()
        .border_color(theme.info.opacity(0.25))
        .bg(theme.info.opacity(0.1))
        .text_size(theme.text_sm.size)
        .text_color(theme.muted)
        .child(kit::icon("ShieldCheck", theme.icon.sm, theme.info))
        .child(text)
}

impl Render for TerminalPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let ui_locale = self.state.ui_locale;
        let tab = self.state.tab.clone();
        let fixed_tab = tab.as_ref().map(|tab| {
            let model = self.model.clone();
            self.fixed.entry(tab.clone()).or_insert_with(|| crate::screens::panel_tab(tab, model, window, cx)).clone()
        });
        let active_terminal_info = active_terminal(&self.state.terminals, self.selected.as_deref()).cloned();
        let screen = active_terminal_info.as_ref().map(|terminal| self.screen(&terminal.id, window, cx));
        if self.is_focus_requested
            && fixed_tab.is_none()
            && active_terminal_info.as_ref().is_some_and(|terminal| can_focus_shown(&terminal.id, self.selected.as_deref()))
            && let Some(screen) = screen.clone()
        {
            self.is_focus_requested = false;
            cx.on_next_frame(window, move |_, window, cx| {
                let handle = screen.read(cx).focus.clone();
                window.focus(&handle, cx);
            });
        }

        let shows_fixed_tab = fixed_tab.is_some();
        let shown_terminal_id = active_terminal_info.as_ref().filter(|_| !shows_fixed_tab).map(|terminal| terminal.id.clone());
        self.reveal_terminal_tab(shown_terminal_id.as_deref());
        let header = self.header(shows_fixed_tab, shown_terminal_id.as_deref(), &theme, cx);
        let notice = active_terminal_info.as_ref().filter(|terminal| terminal.kind == "login").map(|terminal| login_notice(terminal, ui_locale, &theme));
        let new_label = crate::design::i18n::pick(ui_locale, "Novo terminal", "New terminal");
        let body = match (fixed_tab, screen) {
            (Some(fixed_tab), _) => div().flex_1().min_h_0().overflow_hidden().child(fixed_tab),
            (None, Some(screen)) => div()
                .flex_1()
                .min_h_0()
                .flex()
                .flex_col()
                .children(notice)
                .child(div().flex_1().min_h_0().pt(px(8.)).pb(px(4.)).pl(px(12.)).child(screen)),
            (None, None) if self.pending_shell.is_some() => div().flex_1(),
            (None, None) => empty_panel(ui_locale, &theme).child(
                ui::primary("terminal-empty-new", new_label).icon(Icon::default().path(kit::icon_path("Plus"))).on_click(cx.listener(|this, _, _, cx| {
                    let root = this.new_terminal_root_id();
                    this.open_shell(true, Some(root), cx);
                })),
            ),
        };
        div().size_full().flex().flex_col().bg(theme.surface).child(header).child(body)
    }
}

fn empty_panel(ui_locale: &'static str, theme: &Theme) -> Div {
    div()
        .flex_1()
        .min_h_0()
        .flex()
        .flex_col()
        .items_center()
        .justify_center()
        .gap(px(12.))
        .p(px(16.))
        .child(kit::icon("SquareTerminal", theme.icon.lg, theme.subtle))
        .child(div().text_color(theme.muted).child(crate::design::i18n::pick(ui_locale, "Nenhum terminal aberto", "No terminal open")))
}

#[cfg(test)]
mod tests {
    use super::{TerminalInfo, active_terminal, was_selected_terminal_closed, neighbor_tab_id, can_focus_shown, read_panel_state, tab_terminals};
    use crate::host::store::Store;
    use core::prelude::rust_2024::test;
    use serde_json::json;

    fn info(id: &str, hidden: bool) -> TerminalInfo {
        TerminalInfo { id: id.into(), title: id.into(), kind: "shell".into(), hidden, ..TerminalInfo::default() }
    }

    #[test]
    fn reads_terminals_from_the_snapshot() {
        let mut store = Store::default();
        store.snapshot = json!({
            "locale": "pt",
            "terminals": [
                { "id": "t1", "title": "bash", "kind": "shell", "cwd": "/w" },
                { "id": "t2", "title": "Login", "kind": "login", "engine": "codex", "exitCode": 1, "hidden": false },
            ],
            "conversation": { "workspace": { "id": "w", "activeRootId": "r1",
                "folders": [{ "id": "r1", "name": "a", "path": "/a", "available": true }] } },
            "features": { "lsp": false },
        });
        let state = read_panel_state(&store, true);
        assert_eq!(state.terminals.len(), 2);
        assert_eq!(state.terminals[1].exit_code, Some(1));
        assert_eq!(state.terminals[1].engine.as_deref(), Some("codex"));
        assert_eq!(state.terminals[0].cwd.as_deref(), Some("/w"));
        assert_eq!((state.active_root.as_str(), state.folders[0].name.as_str(), state.feature_tabs.is_empty(), state.ui_locale), ("r1", "a", true, "pt"));
    }

    #[test]
    fn a_closed_or_pending_selection_falls_back_to_a_visible_tab() {
        let (a, b) = (info("a", false), info("b", false));
        assert!(was_selected_terminal_closed(&[a.clone(), b.clone()], &[a.clone()], Some("b")));
        assert!(!was_selected_terminal_closed(&[a.clone()], &[a.clone()], Some("b")));
        assert!(!was_selected_terminal_closed(&[a.clone()], &[], None));
        assert!(!can_focus_shown("a", Some("b")));
        assert!(can_focus_shown("b", Some("b")) && can_focus_shown("a", None));
    }

    #[test]
    fn hidden_tabs_stay_out_of_selection_and_cycling() {
        let terminals = vec![info("a", false), info("b", false), info("bg", true)];
        assert_eq!(tab_terminals(&terminals, None).len(), 2);
        assert_eq!(tab_terminals(&terminals, Some("bg")).len(), 3);
        assert_eq!(active_terminal(&terminals, None).unwrap().id, "b");
        assert_eq!(active_terminal(&terminals, Some("gone")).unwrap().id, "b");
        assert_eq!(active_terminal(&terminals, Some("a")).unwrap().id, "a");
        assert_eq!(neighbor_tab_id(&terminals, Some("b"), 1).as_deref(), Some("a"));
        assert_eq!(neighbor_tab_id(&terminals, Some("a"), -1).as_deref(), Some("b"));
        assert_eq!(neighbor_tab_id(&[], None, 1), None);
    }
}
