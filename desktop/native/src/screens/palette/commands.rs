mod sources;
use sources::{view_commands, settings_commands, action_commands, search_commands, orchestrator_commands};
#[cfg(test)]
use sources::feature_commands;
mod results;

pub use results::sections;
mod themes;
use themes::theme_commands;

use gpui_kit::SharedString;
use serde_json::{Value, json};

use super::files::{Found, file_query};
use super::fuzzy::{Query, Scope, read_query};
use crate::design::fuzzy::{closeness, fold, rank};
use crate::design::format::{basename, dirname};
use crate::design::i18n::pick;
use crate::screens::files::EditorCommand;
use crate::screens::settings::ZoomStep;
use crate::screens::terminal::PanelCommand;
use crate::screens::terminal::projects::ProjectCommands;
use crate::shell::{open_paths, recent_entries};
use crate::shell::project_editor::{ProjectTarget, edit_project_label};
use crate::shell::views::{feature_manifests, is_feature_on, localized_feature_text};
use crate::screens::{find_feature_screen, registered_views};
use crate::host::model::SlashCommandCatalog;
use crate::host::store::Store;

const ROWS_PER_GROUP: usize = 6;
const ROWS_IN_FIRST_GROUP: usize = 10;
const COMMANDS_BEFORE_TYPING: [&str; 6] = ["session:new", "search:files", "file:open", "workspace:open", "view:settings", "toggle:terminal"];

#[derive(Clone, Debug, PartialEq)]
pub enum RowAction {
    View(String),
    Settings(&'static str),
    Call(&'static str, Value),
    NewSession,
    OpenSession(String),
    MoreSessions,
    EditProject(ProjectTarget),
    Task(String),
    Terminal,
    Inspector,
    Reload,
    Open(String, Option<u32>),
    Files,
    Editor(EditorCommand),
    OpenAgents,
    Whiteboard,
    RoundChanges,
    PickFiles,
    Recent(bool),
    McpServers,
    OpenExecution,
    Panel(&'static str),
    Terminals(PanelCommand),
    ShowRecent,
    Type(String),
    Narrow(Scope),
    RunCommand(String, String),
    ToggleBlame,
    ClearTestRuns,
    Remote,
    Zoom(ZoomStep),
}

#[derive(Clone, Debug)]
pub struct Row {
    pub id: String,
    pub icon: SharedString,
    pub title: String,
    pub hint: String,
    pub detail: String,
    pub keywords: String,
    pub shortcut: Option<SharedString>,
    pub mono: bool,
    pub loose: bool,
    pub heading: String,
    pub act: RowAction,
}

impl Row {
    pub(super) fn new(id: impl Into<String>, icon: impl Into<SharedString>, title: impl Into<String>, act: RowAction) -> Self {
        Self {
            id: id.into(),
            icon: icon.into(),
            title: title.into(),
            hint: String::new(),
            detail: String::new(),
            keywords: String::new(),
            shortcut: None,
            mono: false,
            loose: false,
            heading: String::new(),
            act,
        }
    }
}

#[derive(Clone, Debug)]
pub struct Command(pub Row);

struct CommandLabel<'a, Id, Icon, Title> {
    id: Id,
    icon: Icon,
    title: Title,
    group: &'a str,
    keywords: &'a str,
}

fn command(
    CommandLabel { id, icon, title, group, keywords }: CommandLabel<
        '_,
        impl Into<String>,
        impl Into<SharedString>,
        impl Into<String>,
    >,
    act: RowAction,
) -> Command {
    let mut row = Row::new(id, icon, title, act);
    row.heading = group.to_owned();
    row.keywords = keywords.to_owned();
    row.loose = true;
    Command(row)
}

const THEMES: &[(&str, &str, bool)] = &[
    ("codebun", "CodeBun", false),
    ("codebun-light", "CodeBun Light", true),
    ("github-light", "GitHub Light", true),
    ("solarized-light", "Solarized Light", true),
    ("catppuccin-latte", "Catppuccin Latte", true),
    ("quiet-light", "Quiet Light", true),
    ("one-dark", "One Dark Pro", false),
    ("tokyo-night", "Tokyo Night", false),
    ("catppuccin-mocha", "Catppuccin Mocha", false),
    ("github-dark", "GitHub Dark", false),
    ("dracula", "Dracula", false),
];

fn paired_theme(active: &str) -> &'static str {
    match active {
        "codebun" => "codebun-light",
        "codebun-light" => "codebun",
        "github-dark" => "github-light",
        "github-light" => "github-dark",
        "catppuccin-mocha" => "catppuccin-latte",
        "catppuccin-latte" => "catppuccin-mocha",
        id if THEMES.iter().any(|theme| theme.0 == id && theme.2) => "codebun",
        _ => "codebun-light",
    }
}

pub(crate) fn theme_toggle(store: &Store) -> Value {
    let scope = if store.snapshot["themes"]["space"].is_string() { "space" } else { "global" };
    json!({ "id": paired_theme(store.active_theme().unwrap_or("codebun")), "scope": scope })
}

pub type Terminals = (Option<(String, String)>, usize);

fn recent_commands(store: &Store, recent: &[String]) -> Vec<Command> {
    let locale = store.locale();
    let snapshot = &store.snapshot;
    recent_entries(recent, &open_paths(snapshot))
        .into_iter()
        .map(|recent| {
            let icon = if recent.path.ends_with(".code-workspace") { "Layers" } else { "Folder" };
            let mut row = command(
                CommandLabel {
                    id: format!("recent:{}", recent.path),
                    icon,
                    title: recent.name,
                    group: pick(locale, "Abrir recente", "Open recent"),
                    keywords: &format!("open recent abrir recente workspace projeto project {}", recent.path),
                },
                RowAction::Call("workspaceOpen", json!({ "path": recent.path })),
            );
            row.0.hint = recent.place;
            row
        })
        .collect()
}

fn terminal_commands(all: &mut Vec<Command>, store: &Store, terminals: &Terminals) {
    let locale = store.locale();
    let mut push = |id: String, icon, title: String, group: &str, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(CommandLabel { id, icon, title, group, keywords }, act);
        row.0.shortcut = shortcut.map(SharedString::from);
        all.push(row);
    };
    let words = |pt_text, en_text| pick(locale, pt_text, en_text).to_owned();
    let (active, count) = terminals;
    push("terminal:new".into(), "Plus", words("Novo terminal", "New terminal"), "Terminal", "shell console", None, RowAction::Terminals(PanelCommand::New));
    if *count > 1 {
        push("terminal:next".into(), "ArrowRightLeft", words("Próximo terminal", "Next terminal"), "Terminal", "", Some("Ctrl PageDown"), RowAction::Terminals(PanelCommand::Next));
    }
    if let Some((_, name)) = active {
        let title = words("Fechar {title}", "Close {title}").replace("{title}", name);
        push("terminal:close".into(), "X", title, "Terminal", "", None, RowAction::Terminals(PanelCommand::Close));
        push("terminal:clear".into(), "Eraser", words("Limpar o terminal", "Clear the terminal"), "Terminal", "limpar clear scrollback", None, RowAction::Terminals(PanelCommand::Clear));
    }
}

fn background_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let snapshot = &store.snapshot;
    let list = |key: &str| snapshot[key].as_array().cloned().unwrap_or_default();
    for session in list("background") {
        let id = text(&session["id"]);
        let title = match text(&session["title"]) {
            title if title.is_empty() => pick(locale, "Sem título", "Untitled").to_owned(),
            title => title,
        };
        let mut row = command(
            CommandLabel {
                id: format!("background:{id}"),
                icon: "MessagesSquare",
                title: format!("{} {title}", pick(locale, "Ir para", "Go to")),
                group: pick(locale, "Sessões em segundo plano", "Background sessions"),
                keywords: "background segundo plano session sessão",
            },
            RowAction::OpenSession(id),
        );
        row.0.hint = text(&session["workspace"]);
        all.push(row);
    }
}

fn slash_commands(all: &mut Vec<Command>, catalog: &SlashCommandCatalog, locale: &str) {
    let group = catalog.group.for_locale(locale);
    for slash_command in catalog.commands.iter().filter(|command| command.show_in_palette) {
        let name = &slash_command.name;
        let act = if slash_command.opens_menu {
            RowAction::Call("submit", json!({ "text": name }))
        } else {
            RowAction::Type(format!("{name} "))
        };
        let mut row = command(CommandLabel { id: name, icon: "SquareSlash", title: name, group, keywords: "" }, act);
        row.0.hint = slash_command.description.for_locale(locale).to_owned();
        row.0.mono = true;
        all.push(row);
    }
}

pub(crate) struct RecentCommands<'a> {
    pub(crate) recent: &'a [String],
    pub(crate) recent_only: bool,
}

pub fn commands(
    store: &Store,
    catalog: &SlashCommandCatalog,
    RecentCommands { recent, recent_only }: RecentCommands<'_>,
    terminals: &Terminals,
) -> Vec<Command> {
    let recents = recent_commands(store, recent);
    if recent_only {
        return recents;
    }
    let mut all = Vec::new();
    view_commands(&mut all, store);
    action_commands(&mut all, store);
    settings_commands(&mut all, store);
    search_commands(&mut all, store);
    orchestrator_commands(&mut all, store);
    terminal_commands(&mut all, store, terminals);
    theme_commands(&mut all, store);
    background_commands(&mut all, store);
    all.extend(recents);
    slash_commands(&mut all, catalog, store.locale());
    all
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Session {
    pub id: String,
    pub title: String,
    pub snippet: String,
    pub when: String,
}

#[derive(Debug)]
pub struct Section {
    pub scope: Scope,
    pub labelled: bool,
    pub rows: Vec<Row>,
    score: usize,
}

#[derive(Default)]
pub struct SessionMatches {
    pub query: String,
    pub results: Vec<Session>,
    pub total: usize,
}

pub struct Input<'a> {
    pub query: &'a str,
    pub only: Option<Scope>,
    pub commands: &'a [Command],
    pub sessions: &'a SessionMatches,
    pub tasks: &'a [Value],
    pub files: &'a Found,
    pub files_first: bool,
    pub is_literal: bool,
    pub locale: &'a str,
}

#[derive(Clone, Debug, PartialEq)]
pub struct GitRef {
    pub name: String,
    pub current: bool,
    pub remote: bool,
}

pub fn branch_sections(refs: &[GitRef], query: &str, locale: &str) -> Vec<Section> {
    let typed = query.trim();
    let plugin = |action: &str, name: &str| {
        RowAction::Call("plugin", json!({ "id": "git", "name": "branch", "input": { "action": action, "name": name } }))
    };
    let mut rows = Vec::new();
    let mut create = match typed.is_empty() {
        true => Row::new("branch:new", "Plus", pick(locale, "Criar nova branch…", "Create new branch…"), RowAction::Type(String::new())),
        false => Row::new("branch:new", "Plus", format!("{} “{typed}”", pick(locale, "Criar branch", "Create branch")), plugin("create", typed)),
    };
    if typed.is_empty() {
        create.hint = pick(locale, "digite o nome", "type its name").into();
    }
    if !refs.iter().any(|branch| !branch.remote && branch.name == typed) {
        rows.push(create);
    }
    for branch in refs.iter().filter(|branch| typed.is_empty() || rank(typed, &branch.name, "", "") > 0) {
        let icon = if branch.remote { "Globe" } else { "GitBranch" };
        let mut row = Row::new(format!("branch:{}", branch.name), icon, branch.name.clone(), plugin("switch", &branch.name));
        row.mono = true;
        row.heading = match branch.remote {
            true => pick(locale, "Branches remotas", "Remote branches").into(),
            false => "Branches".into(),
        };
        if branch.current {
            row.detail = pick(locale, "atual", "current").into();
        }
        rows.push(row);
    }
    vec![Section { scope: Scope::Commands, labelled: false, rows, score: 0 }]
}

fn task_state(state: &str, locale: &str) -> &'static str {
    match state {
        "queued" => pick(locale, "Na fila", "Queued"),
        "starting" => pick(locale, "Conectando", "Connecting"),
        "running" => pick(locale, "Trabalhando", "Working"),
        "waiting" => pick(locale, "Aguardando", "Waiting"),
        "cancelling" => pick(locale, "Interrompendo", "Stopping"),
        "completed" | "done" => pick(locale, "Concluída", "Done"),
        "failed" => pick(locale, "Falhou", "Failed"),
        "cancelled" => pick(locale, "Interrompida", "Stopped"),
        _ => "",
    }
}

fn contains(typed: &str, candidate: &str) -> bool {
    fold(candidate).contains(&fold(typed))
}

pub fn label(scope: Scope, locale: &str) -> &'static str {
    match scope {
        Scope::Files => pick(locale, "Arquivos", "Files"),
        Scope::Text => pick(locale, "Texto nos arquivos", "Text in files"),
        Scope::Symbols => pick(locale, "Símbolos", "Symbols"),
        Scope::Sessions => pick(locale, "Sessões", "Sessions"),
        Scope::Tasks => pick(locale, "Agentes e tarefas", "Agents and tasks"),
        Scope::Commands => pick(locale, "Comandos", "Commands"),
        Scope::Views => pick(locale, "Telas", "Views"),
    }
}

pub use crate::design::format::format_past_age as ago;

#[cfg(test)]
mod tests;

pub fn project_rows(projects: &[ProjectCommands], locale: &str) -> Vec<Command> {
    let several = projects.len() > 1;
    projects
        .iter()
        .flat_map(|project| {
            project.commands.iter().map(move |item| {
                let heading = match several {
                    true => format!("{} · {}", pick(locale, "Comandos", "Commands"), project.name),
                    false => pick(locale, "Comandos", "Commands").to_owned(),
                };
                let keywords = format!("run executar rodar script action ação {} {}", item.source, item.description);
                let mut row = command(
                    CommandLabel {
                        id: format!("project:{}:{}", project.root_id, item.id),
                        icon: "Play",
                        title: item.name.clone(),
                        group: &heading,
                        keywords: &keywords,
                    },
                    RowAction::RunCommand(project.root_id.clone(), item.id.clone()),
                );
                row.0.hint = item.source.clone();
                row
            })
        })
        .collect()
}
