mod rows;

use crate::design::glyph::Glyph;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Folder, TerminalInfo};
use crate::design::kit;
use crate::design::scope_select::{ScopeChoice, ScopeSelect};
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Command {
    pub id: String,
    pub name: String,
    pub source: String,
    pub command: Vec<String>,
    pub description: String,
    pub pid: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ProjectCommands {
    pub root_id: String,
    pub name: String,
    pub path: String,
    pub commands: Vec<Command>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Container {
    pub id: String,
    pub engine: String,
    pub name: String,
    pub image: String,
    pub running: bool,
    pub project: Option<String>,
    pub root_id: Option<String>,
    pub ports: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Engine {
    pub engine: String,
    #[serde(default)]
    pub available: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Inventory {
    pub containers: Vec<Container>,
    pub engines: Vec<Engine>,
}

enum LoadedInventory {
    Commands(Vec<ProjectCommands>),
    Containers(Inventory),
}

fn latest_and_running_terminal<'a>(terminals: &'a [TerminalInfo], path: &str, command: &str) -> (Option<&'a TerminalInfo>, Option<&'a TerminalInfo>) {
    let latest = terminals
        .iter()
        .rev()
        .find(|terminal| terminal.cwd.as_deref() == Some(path) && terminal.command_id.as_deref() == Some(command));
    (latest, latest.filter(|terminal| terminal.command_exit_code.or(terminal.exit_code).is_none()))
}

fn command_matches_query(command: &Command, query: &str) -> bool {
    format!("{} {}", command.name, command.description).to_lowercase().contains(&query.to_lowercase())
}

pub struct ProjectsTab {
    shows_commands: bool,
    model: Entity<Model>,
    data: Option<LoadedInventory>,
    error: String,
    loading: bool,
    inventory_revision: u64,
    terminal_scope: String,
    project: String,
    query: Option<Entity<InputState>>,
    busy: Option<String>,
    _subscriptions: Vec<Subscription>,
}

pub fn commands(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| ProjectsTab::new(true, model, window, cx)).into()
}

pub fn containers(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| ProjectsTab::new(false, model, window, cx)).into()
}

struct HostAction<'a> {
    key: String,
    name: &'a str,
    input: Value,
    then_refresh: bool,
}

impl ProjectsTab {
    fn new(shows_commands: bool, model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let mut subscriptions = vec![cx.subscribe(&model, |this: &mut Self, model, event: &ModelEvent, cx| {
            let ModelEvent::Changed(changed) = event else { return };
            if !changed.snapshot {
                return;
            }
            let workspace = model.read(cx).store.workspace_scope();
            if workspace.terminal_scope() != this.terminal_scope {
                this.terminal_scope = workspace.terminal_scope().to_owned();
                this.project.clear();
                this.data = None;
                this.refresh(cx);
            }
            cx.notify();
        })];
        let query = shows_commands.then(|| {
            let ui_locale = model.read(cx).store.locale();
            let input = cx.new(|cx| InputState::new(window, cx).placeholder(crate::design::i18n::pick(ui_locale, "Filtrar comandos", "Filter commands")));
            subscriptions.push(cx.subscribe(&input, |_, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            }));
            input
        });
        let terminal_scope = model.read(cx).store.workspace_scope().terminal_scope().to_owned();
        let mut this = Self {
            shows_commands,
            model,
            data: None,
            error: String::new(),
            loading: false,
            inventory_revision: 0,
            terminal_scope,
            project: String::new(),
            query,
            busy: None,
            _subscriptions: subscriptions,
        };
        this.refresh(cx);
        this
    }

    fn refresh(&mut self, cx: &mut Context<Self>) {
        self.inventory_revision += 1;
        let revision = self.inventory_revision;
        self.loading = true;
        self.error.clear();
        let call = self.model.read(cx).call(if self.shows_commands { "projectCommands" } else { "containers" }, Value::Null, cx);
        let commands = self.shows_commands;
        cx.spawn(async move |this, cx| {
            let answer = call.await;
            let _ = this.update(cx, |this, cx| {
                if revision != this.inventory_revision {
                    return;
                }
                this.loading = false;
                match answer {
                    Ok(value) if commands => match serde_json::from_value(value) {
                        Ok(list) => this.data = Some(LoadedInventory::Commands(list)),
                        Err(error) => this.error = error.to_string(),
                    },
                    Ok(value) => match serde_json::from_value(value) {
                        Ok(inventory) => this.data = Some(LoadedInventory::Containers(inventory)),
                        Err(error) => this.error = error.to_string(),
                    },
                    Err(error) => this.error = error,
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn run_host_action(&mut self, HostAction { key, name, input, then_refresh }: HostAction<'_>, cx: &mut Context<Self>) {
        if self.busy.is_some() {
            return;
        }
        self.busy = Some(key);
        self.error.clear();
        let call = self.model.read(cx).call(name, input, cx);
        cx.spawn(async move |this, cx| {
            let answer = call.await;
            let _ = this.update(cx, |this, cx| {
                this.busy = None;
                match answer {
                    Err(error) => this.error = error,
                    Ok(_) if then_refresh => this.refresh(cx),
                    Ok(_) => {}
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn show_terminal(&self, id: String, cx: &mut Context<Self>) {
        let call = self.model.read(cx).call("terminalReveal", json!({ "id": id }), cx);
        let (model, terminal_scope) = (self.model.clone(), self.terminal_scope.clone());
        cx.spawn(async move |_, cx| {
            if call.await.ok().and_then(|v| v.as_bool()) == Some(true) {
                let _ = cx.update(|cx| {
                    if model.read(cx).store.workspace_scope().terminal_scope() == terminal_scope {
                        super::select_terminal(&model, id, cx);
                    }
                });
            }
        })
        .detach();
    }
}

fn state_icon(id: SharedString, glyph: Glyph, hint: String) -> Stateful<Div> {
    div()
        .id(id)
        .flex_shrink_0()
        .tooltip(crate::design::key_badge::tooltip(hint))
        .child(glyph)
}

fn row(id: impl Into<ElementId>, theme: &Theme) -> Stateful<Div> {
    let hover = theme.hover;
    div()
        .id(id.into())
        .mx(px(-8.))
        .px(px(8.))
        .py(px(6.))
        .flex()
        .items_center()
        .gap(px(12.))
        .rounded(theme.radius_md)
        .border_b_1()
        .border_color(theme.line_subtle)
        .hover(move |s| s.bg(hover).border_color(transparent_black()))
}

struct CommandSources<'a> {
    roots: &'a [ProjectCommands],
    terminals: &'a [TerminalInfo],
}

struct ContainerSources<'a> {
    inventory: &'a Inventory,
    folders: &'a [Folder],
}

struct ExecutionButton<'a> {
    root: &'a ProjectCommands,
    command: &'a Command,
    running: Option<&'a TerminalInfo>,
    key: &'a str,
}

struct ProjectCommandRow<'a> {
    root: &'a ProjectCommands,
    command: &'a Command,
}

impl ProjectsTab {
    fn toolbar(&self, folders: &[Folder], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let ui_locale = self.model.read(cx).store.locale();
        let localized = |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let view = cx.weak_entity();
        let choices = std::iter::once(ScopeChoice::all_folders(String::new(), ui_locale))
            .chain(folders.iter().map(|folder| ScopeChoice::folder(folder.id.clone(), folder.name.clone(), folder.path.clone())))
            .collect();
        let filter = ScopeSelect::new("projects-filter", localized("Pasta", "Folder"), choices, Some(self.project.clone()))
            .render(theme, move |folder_id, _, cx| {
                let _ = view.update(cx, |view, cx| {
                    view.project = folder_id;
                    cx.notify();
                });
            });
        let refresh = kit::icon_button("projects-refresh", "RefreshCw", localized("Atualizar", "Refresh"), theme)
            .when(self.loading, |el| el.opacity(0.5))
            .on_click(cx.listener(|this, _, _, cx| this.refresh(cx)));
        div()
            .flex()
            .flex_wrap()
            .items_center()
            .gap(px(8.))
            .px(px(12.))
            .py(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(filter)
            .when_some(self.query.clone(), |el, query| el.child(div().flex_1().min_w(px(128.)).child(kit::search_input(&query, theme))))
            .when(!self.shows_commands, |el| el.child(div().flex_1()))
            .child(refresh)
    }

}

impl Render for ProjectsTab {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let folders: Vec<Folder> = super::list(store, "/conversation/workspace/folders");
        let terminals: Vec<TerminalInfo> = super::list(store, "/terminals");

        let header = self.toolbar(&folders, &theme, cx);
        let mut body = div().flex().flex_col();
        if !self.error.is_empty() {
            body = body.child(div().mb(px(8.)).text_color(theme.error).child(self.error.clone()));
        }
        if self.data.is_none() && self.loading {
            body = body.child(div().h(px(48.)).w_full().rounded(theme.radius_md).bg(theme.raised));
        }
        match &self.data {
            Some(LoadedInventory::Commands(roots)) => body = self.command_sections(body, CommandSources { roots, terminals: &terminals }, &theme, cx),
            Some(LoadedInventory::Containers(inventory)) => body = self.container_rows(body, ContainerSources { inventory, folders: &folders }, &theme, cx),
            None => {}
        }
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(header)
            .child(div().id("projects-body").flex_1().min_h_0().overflow_y_scroll().p(px(12.)).child(body))
    }
}

#[cfg(test)]
mod tests {
    use super::{Inventory, ProjectCommands, latest_and_running_terminal, command_matches_query};
    use crate::screens::terminal::TerminalInfo;
    use core::prelude::rust_2024::test;
    use serde_json::json;

    #[test]
    fn reads_commands_and_containers_and_filters_by_query() {
        let roots: Vec<ProjectCommands> = serde_json::from_value(json!([{
            "rootId": "r", "name": "web", "path": "/w",
            "commands": [{ "id": "dev", "name": "dev", "source": "package.json", "command": ["bun", "dev"], "description": "vite", "pid": 42 }],
        }]))
        .unwrap();
        assert_eq!(roots[0].commands[0].pid, Some(42));
        assert!(command_matches_query(&roots[0].commands[0], "VITE") && !command_matches_query(&roots[0].commands[0], "test"));
        let inventory: Inventory = serde_json::from_value(json!({
            "containers": [{ "id": "c", "engine": "docker", "name": "db", "image": "pg", "state": "up", "running": true, "rootId": "r", "ports": "" }],
            "engines": [{ "engine": "docker", "available": true }],
        }))
        .unwrap();
        assert!(inventory.containers[0].running && inventory.engines[0].available);
    }

    #[test]
    fn latest_terminal_of_a_command() {
        let command_terminal = |id: &str, exit: Option<i64>| TerminalInfo {
            id: id.into(),
            cwd: Some("/w".into()),
            command_id: Some("dev".into()),
            command_exit_code: exit,
            ..TerminalInfo::default()
        };
        let terminals = vec![command_terminal("old", Some(1)), command_terminal("new", None)];
        let (latest_one, running) = latest_and_running_terminal(&terminals, "/w", "dev");
        assert_eq!((latest_one.unwrap().id.as_str(), running.unwrap().id.as_str()), ("new", "new"));
        let terminals = vec![command_terminal("done", Some(0))];
        assert!(latest_and_running_terminal(&terminals, "/w", "dev").1.is_none());
        assert!(latest_and_running_terminal(&terminals, "/x", "dev").0.is_none());
    }
}
