use crate::design::glyph::Glyph;
use gpui_kit::component::button::Button;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::Sizable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Value, json};

use super::{Folder, TerminalInfo};
use crate::design::kit;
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

    fn run_host_action(&mut self, key: String, name: &str, input: Value, then_refresh: bool, cx: &mut Context<Self>) {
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

impl ProjectsTab {
    fn toolbar(&self, folders: &[Folder], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let ui_locale = self.model.read(cx).store.locale();
        let localized = |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let selected = folders.iter().find(|f| f.id == self.project).map(|f| f.name.clone());
        let this = cx.entity().downgrade();
        let filter_folders = folders.to_vec();
        let current = self.project.clone();
        let all = localized("Todos os projetos", "All projects");
        let filter = Button::new("projects-filter")
            .outline()
            .small()
            .dropdown_caret(true)
            .w(px(224.))
            .label(selected.unwrap_or_else(|| all.to_owned()))
            .tooltip(localized("Projeto", "Project"))
            .dropdown_menu(move |mut menu, _, _| {
                for (id, name) in std::iter::once((String::new(), all.to_owned()))
                    .chain(filter_folders.iter().map(|f| (f.id.clone(), f.name.clone())))
                {
                    let this = this.clone();
                    menu = menu.item(PopupMenuItem::new(name).checked(id == current).on_click(move |_, _, cx| {
                        let _ = this.update(cx, |this, cx| {
                            this.project = id.clone();
                            cx.notify();
                        });
                    }));
                }
                menu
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

    fn command_sections(&self, mut body: Div, roots: &[ProjectCommands], terminals: &[TerminalInfo], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let ui_locale = self.model.read(cx).store.locale();
        let localized = |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let query = self.query.as_ref().map(|q| q.read(cx).value().to_string()).unwrap_or_default();
        for root in roots.iter().filter(|project| self.project.is_empty() || project.root_id == self.project) {
            let mut section = div()
                .mb(px(12.))
                .flex()
                .flex_col()
                .child(div().mb(px(4.)).text_size(theme.text_sm.size).font_weight(FontWeight::MEDIUM).child(root.name.clone()));
            if let Some(error) = &root.error {
                section = section.child(div().text_size(theme.text_sm.size).text_color(theme.error).child(error.clone()));
            }
            if root.commands.is_empty() {
                section = section.child(
                    div().py(px(8.)).text_size(theme.text_sm.size).text_color(theme.muted).child(localized(
                        "Nenhum comando encontrado em package.json ou pyproject.toml.",
                        "No commands found in package.json or pyproject.toml.",
                    )),
                );
            }
            for command in root.commands.iter().filter(|command| command_matches_query(command, &query)) {
                section = section.child(self.command_row(root, command, terminals, theme, cx));
            }
            body = body.child(section);
        }
        body
    }

    fn command_row(&self, root: &ProjectCommands, command: &Command, terminals: &[TerminalInfo], theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let ui_locale = self.model.read(cx).store.locale();
        let localized = |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let (latest, running) = latest_and_running_terminal(terminals, &root.path, &command.id);
        let key = format!("{}:{}", root.root_id, command.id);
        let mut line = row(SharedString::from(format!("command-{key}")), &theme).child(
            div()
                .flex_1()
                .min_w_0()
                .font_family(theme.mono.clone())
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .gap(px(4.))
                        .overflow_hidden()
                        .child(div().flex_shrink_0().text_size(theme.text_sm.size).child(command.name.clone()))
                        .child(div().truncate().text_size(theme.text_xs.size).text_color(theme.subtle).child(command.source.clone())),
                )
                .child(div().truncate().text_size(theme.text_xs.size).text_color(theme.muted).child(command.description.clone())),
        );
        if running.is_some() || command.pid.is_some() {
            let hint = localized("Em execução", "Running").to_owned();
            let id = SharedString::from(format!("running-{key}"));
            line = line.child(state_icon(id, kit::icon("CircleDashed", theme.icon.sm, theme.success), hint));
        }
        if let Some(code) = latest.and_then(|terminal| terminal.command_exit_code.or(terminal.exit_code)).filter(|_| command.pid.is_none()) {
            let text = format!("{} {code}", crate::design::i18n::pick(ui_locale, "saiu com", "exited"));
            let (name, color) = if code != 0 { ("CircleAlert", theme.error) } else { ("CheckCircle2", theme.muted) };
            line = line.child(state_icon(SharedString::from(format!("exit-{key}")), kit::icon(name, theme.icon.sm, color), text));
        }
        if let Some(latest) = latest {
            let id = latest.id.clone();
            let label = format!("{} {}", localized("Ver o terminal de", "Show the terminal of"), command.name);
            line = line.child(
                kit::icon_button(SharedString::from(format!("show-{key}")), "SquareTerminal", label, theme)
                    .on_click(cx.listener(move |this, _, _, cx| this.show_terminal(id.clone(), cx))),
            );
        }
        line.child(self.command_execution_button(root, command, running, &key, theme, cx))
    }

    fn command_execution_button(
        &self, root: &ProjectCommands, command: &Command, running: Option<&TerminalInfo>, key: &str,
        theme: &Theme, cx: &mut Context<Self>,
    ) -> AnyElement {
        let ui_locale = self.model.read(cx).store.locale();
        match running {
            Some(running) => {
                let id = running.id.clone();
                let label = format!("{} {}", crate::design::i18n::pick(ui_locale, "Parar", "Stop"), command.name);
                kit::icon_button(SharedString::from(format!("stop-{key}")), "Square", label, theme)
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.model.read(cx).call("terminalClose", json!({ "id": id }), cx).detach();
                    }))
                    .into_any_element()
            }
            None => {
                let label = match command.pid {
                    Some(pid) if ui_locale == "es" => format!("Ya se está ejecutando fuera de CodeBun (PID {pid})"),
                    Some(pid) if ui_locale == "fr" => format!("Déjà en cours d’exécution hors de CodeBun (PID {pid})"),
                    Some(pid) if ui_locale == "de" => format!("Läuft bereits außerhalb von CodeBun (PID {pid})"),
                    Some(pid) if ui_locale == "pt" => format!("Já em execução fora do CodeBun (PID {pid})"),
                    Some(pid) => format!("Already running outside CodeBun (PID {pid})"),
                    None => format!("{} {}", crate::design::i18n::pick(ui_locale, "Executar", "Run"), command.name),
                };
                let is_disabled = self.busy.is_some() || command.pid.is_some();
                let (root_id, id) = (root.root_id.clone(), command.id.clone());
                kit::disabled_icon_button(
                    kit::IconButton::new(SharedString::from(format!("run-{key}")), "Play", label, theme),
                    is_disabled,
                    cx.listener(move |this, _, _, cx| {
                        let input = json!({ "rootId": root_id, "id": id });
                        this.run_host_action(format!("{root_id}:{id}"), "projectCommandRun", input, false, cx);
                    }),
                )
                .into_any_element()
            }
        }
    }

    fn container_rows(&self, mut body: Div, inventory: &Inventory, folders: &[Folder], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let ui_locale = self.model.read(cx).store.locale();
        let localized = |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        for engine in &inventory.engines {
            if let Some(error) = &engine.error {
                body = body.child(div().mb(px(8.)).text_size(theme.text_sm.size).text_color(theme.error).child(format!("{}: {error}", engine.engine)));
            }
        }
        let rows: Vec<&Container> = inventory
            .containers
            .iter()
            .filter(|container| self.project.is_empty() || container.root_id.as_deref() == Some(self.project.as_str()))
            .collect();
        if !inventory.engines.iter().any(|engine| engine.available) {
            body = body.child(div().text_color(theme.muted).child(localized(
                "Docker e Podman não foram encontrados nesta máquina.",
                "Docker and Podman were not found on this machine.",
            )));
        } else if rows.is_empty() {
            body = body.child(div().text_color(theme.muted).child(localized(
                "Nenhum container das pastas deste projeto.",
                "No containers from this project's folders.",
            )));
        }
        for container in rows {
            body = body.child(self.container_row(container, folders, theme, cx));
        }
        body
    }

    fn container_row(&self, container: &Container, folders: &[Folder], theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let ui_locale = self.model.read(cx).store.locale();
        let localized = |portuguese: &'static str, english: &'static str| crate::design::i18n::pick(ui_locale, portuguese, english);
        let busy = self.busy.clone();
        let key = format!("{}:{}", container.engine, container.id);
        let project = container
            .root_id
            .as_ref()
            .and_then(|id| folders.iter().find(|folder| &folder.id == id))
            .map(|folder| folder.name.clone())
            .or_else(|| container.project.clone())
            .unwrap_or_default();
        let mut detail = format!("{} · {} · {}", container.engine, project, container.image);
        if !container.ports.is_empty() {
            detail.push_str(&format!(" · {}", container.ports));
        }
        let (mark, state, tone) = if container.running {
            ("Circle", localized("Em execução", "Running"), theme.success)
        } else {
            ("CircleStop", localized("Parado", "Stopped"), theme.muted)
        };
        let action = if container.running { localized("Parar", "Stop") } else { localized("Iniciar", "Start") };
        let label = format!("{action} {}", container.name);
        let input = json!({
            "engine": container.engine,
            "id": container.id,
            "rootId": container.root_id,
            "action": if container.running { "stop" } else { "start" },
        });
        let disabled = busy.is_some();
        let action_key = key.clone();
        row(SharedString::from(format!("container-{key}")), &theme)
            .py(px(8.))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .child(div().truncate().font_family(theme.mono.clone()).text_size(theme.text_sm.size).child(container.name.clone()))
                    .child(div().truncate().text_size(theme.text_xs.size).text_color(theme.muted).child(detail)),
            )
            .child(state_icon(SharedString::from(format!("state-{key}")), kit::icon(mark, theme.icon.sm, tone), state.to_owned()))
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new(SharedString::from(format!("toggle-{key}")), if container.running { "Square" } else { "Play" }, label, theme),
                    disabled,
                    cx.listener(move |this, _, _, cx| {
                        this.run_host_action(action_key.clone(), "containerAction", input.clone(), true, cx);
                    }),
                ),
            )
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
            Some(LoadedInventory::Commands(roots)) => body = self.command_sections(body, roots, &terminals, &theme, cx),
            Some(LoadedInventory::Containers(inventory)) => body = self.container_rows(body, inventory, &folders, &theme, cx),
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
