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

fn command(
    id: impl Into<String>,
    icon: impl Into<SharedString>,
    title: impl Into<String>,
    group: &str,
    keywords: &str,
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
                format!("recent:{}", recent.path),
                icon,
                recent.name,
                pick(locale, "Abrir recente", "Open recent"),
                &format!("open recent abrir recente workspace projeto project {}", recent.path),
                RowAction::Call("workspaceOpen", json!({ "path": recent.path })),
            );
            row.0.hint = recent.place;
            row
        })
        .collect()
}

fn view_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    for view in registered_views(store) {
        let mut row = command(
            format!("view:{}", view.id),
            view.icon,
            view.label.as_str(),
            pick(locale, "Telas", "Views"),
            view.keywords.as_str(),
            RowAction::View(view.id.to_string()),
        );
        row.0.shortcut = view.shortcut;
        all.push(row);
    }
}

fn settings_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    for (id, title_pt, title_en) in [
        ("appearance", "Aparência", "Appearance"),
        ("editor", "Editor", "Editor"),
        ("voice", "Voz e ligação", "Voice and calls"),
        ("remote", "Celular", "Phone"),
        ("memory", "Memória", "Memory"),
        ("storage", "Armazenamento", "Storage"),
        ("about", "Sobre", "About"),
    ] {
        all.push(command(
            format!("settings:{id}"),
            "Settings",
            pick(locale, title_pt, title_en),
            pick(locale, "Configurações", "Settings"),
            "settings configurações preferences preferências",
            RowAction::Settings(id),
        ));
    }
}

fn action_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let snapshot = &store.snapshot;
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let list = |key: &str| snapshot[key].as_array().cloned().unwrap_or_default();
    let actions = pick(locale, "Ações", "Actions");
    let mut action = |id: &str, icon, title_pt, title_en, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(id, icon, pick(locale, title_pt, title_en), actions, keywords, act);
        row.0.shortcut = shortcut.map(SharedString::from);
        all.push(row);
    };
    action("session:new", "Plus", "Nova sessão", "New session", "", None, RowAction::NewSession);
    action("window:new", "AppWindow", "Nova janela", "New window", "new window nova janela", Some("Ctrl Shift N"), RowAction::Call("windowNew", Value::Null));
    action("window:reload", "RefreshCw", "Recarregar a interface", "Reload the interface", "reload recarregar refresh window janela interface", None, RowAction::Reload);
    action("view:zoom-in", "ZoomIn", "Aumentar zoom", "Zoom in", "zoom in aumentar ampliar maior fonte font size tamanho", Some("Ctrl ="), RowAction::Zoom(ZoomStep::In));
    action("view:zoom-out", "ZoomOut", "Diminuir zoom", "Zoom out", "zoom out diminuir reduzir menor fonte font size tamanho", Some("Ctrl -"), RowAction::Zoom(ZoomStep::Out));
    action("view:zoom-reset", "RotateCcw", "Redefinir zoom", "Reset zoom", "zoom reset redefinir restaurar 100% fonte font size tamanho", Some("Ctrl 0"), RowAction::Zoom(ZoomStep::Reset));
    action("agents:update", "RefreshCw", "Atualizar agentes", "Update agents", "update atualizar agentes agents claude codex antigravity cursor opencode versão version", None, RowAction::Call("agentUpdate", Value::Null));
    if let Some(version) = snapshot["appUpdate"]["latest"].as_str() {
        action("app:update", "ArrowUp", "Atualizar CodeBun", "Update CodeBun", "update atualizar codebun app versão version", None, RowAction::Call("appUpdate", serde_json::json!({ "version": version })));
    }
    action("file:open", "FileText", "Abrir…", "Open…", "open file abrir arquivo", Some("Ctrl O"), RowAction::PickFiles);
    if let Some(project) = ProjectTarget::current(snapshot) {
        action("workspace:add-folder", "FolderPlus", "Adicionar pasta ao projeto…", "Add folder to project…", "workspace projeto project folder adicionar pasta", None, RowAction::Call("projectFolderAdd", json!({ "path": project.path })));
        action("project:edit", "Pencil", edit_project_label("pt"), edit_project_label("en"), "workspace editar edit projeto project pastas folders", None, RowAction::EditProject(project));
    }
    action("workspace:open", "FolderOpen", "Abrir projeto…", "Open project…", "open folder abrir pasta workspace projeto project", Some("Ctrl Shift O"), RowAction::Call("workspacePick", Value::Null));
    action("workspace:recent", "History", "Abrir recente…", "Open recent…", "open recent abrir recente workspace projeto project", None, RowAction::ShowRecent);
    action("toggle:inspector", "PanelRight", "Mostrar ou ocultar o Orquestrador", "Show or hide the Orchestrator", "orchestrator orquestrador inspector inspetor agents agentes tasks tarefas", Some("F5"), RowAction::Inspector);
    action("plugins:mcps", "Server", "Gerenciar servidores MCP", "Manage MCP servers", "mcp proxy servidores servers context7", None, RowAction::McpServers);
    action("remote:open", "Smartphone", "Controlar pelo celular (QR Code)", "Control from your phone (QR code)", "remote remoto conexão connection celular telefone phone mobile qr code lan wifi", None, RowAction::Remote);
    action("toggle:terminal", "PanelBottom", "Mostrar ou ocultar o terminal", "Show or hide the terminal", "shell", Some("Ctrl `"), RowAction::Terminal);
    if snapshot["principal"]["busy"] == true {
        action("stop", "CircleStop", "Interromper o turno", "Stop the turn", "", None, RowAction::Call("stopSessionWork", Value::Null));
    }
    action("usage:refresh", "RefreshCw", "Atualizar o uso", "Refresh usage", "", None, RowAction::Call("usageRefresh", Value::Null));
    for (code, name) in crate::design::i18n::LANGUAGES {
        if code == locale { continue; }
        let language = pick(locale, "Idioma da interface", "Interface language");
        all.push(command(
            format!("locale:{code}"), "Languages", format!("{language} · {name}"), actions,
            "language idioma langue sprache português english español français deutsch",
            RowAction::Call("setLocale", json!({ "locale": code })),
        ));
    }
    for update in list("updates") {
        let engine = text(&update["engine"]);
        all.push(command(
            format!("agents:update:{engine}"),
            "ArrowUp",
            format!("{} {}", pick(locale, "Atualizar", "Update"), store.agents.name(&engine)),
            actions,
            &format!("update atualizar {engine} {} {}", text(&update["current"]), text(&update["latest"])),
            RowAction::Call("agentUpdate", json!({ "engine": engine })),
        ));
    }
}

fn search_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let mut push = |id: String, icon, title: String, group: &str, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(id, icon, title, group, keywords, act);
        row.0.shortcut = shortcut.map(SharedString::from);
        all.push(row);
    };
    let words = |pt_text, en_text| pick(locale, pt_text, en_text).to_owned();
    push("search:files".into(), "Search", words("Ir para arquivo…", "Go to file…"), pick(locale, "Arquivos", "Files"), "quick open abrir go to file", Some("Ctrl P"), RowAction::Files);
    push("search:symbols".into(), "Hash", words("Ir para símbolo no projeto…", "Go to symbol in project…"), pick(locale, "Arquivos", "Files"), "symbols símbolos workspace projeto project", Some("Ctrl T"), RowAction::Type("#".into()));
    push("editor:references".into(), "Search", words("Referências do símbolo (no editor)", "Symbol references (in the editor)"), "Editor", "references referências usos usages", Some("Shift F12"), RowAction::Editor(EditorCommand::FindReferences));
    push("editor:call-hierarchy".into(), "Network", crate::screens::files::call_hierarchy_label(locale).to_owned(), "Editor", "call hierarchy callers callees hierarquia chamadas", None, RowAction::Editor(EditorCommand::CallHierarchy));
    push("editor:rename".into(), "Pencil", words("Renomear símbolo (no editor)", "Rename symbol (in the editor)"), "Editor", "rename renomear refactor", Some("F2"), RowAction::Editor(EditorCommand::RenameSymbol));
    push("files:recent".into(), "History", words("Arquivos recentes", "Recent files"), pick(locale, "Arquivos", "Files"), "recent recentes ultimos", Some("Ctrl E"), RowAction::Recent(false));
    push("files:places".into(), "History", words("Lugares recentes", "Recent locations"), pick(locale, "Arquivos", "Files"), "recent locations lugares editados", Some("Ctrl Shift E"), RowAction::Recent(true));
    all.extend(feature_commands(store));
    let mut round_changes = command("round:changes", "FileDiff", words("Mudanças da rodada", "Round changes"), "Editor", "review revisar agent agente hunk trecho manter keep desfazer undo diff checkpoint", RowAction::RoundChanges);
    round_changes.0.shortcut = Some("Ctrl Shift R".into());
    all.push(round_changes);
}

fn feature_action(id: &str, action: &str) -> Option<RowAction> {
    match action {
        "view" => find_feature_screen(id)?.view.map(|_| RowAction::View(id.to_owned())),
        "panel" => find_feature_screen(id).filter(|screen| screen.panel.is_some()).map(|screen| RowAction::Panel(screen.id)),
        "whiteboard" => Some(RowAction::Whiteboard),
        "toggleBlame" => Some(RowAction::ToggleBlame),
        "clearTestRuns" => Some(RowAction::ClearTestRuns),
        _ => None,
    }
}

fn read_feature_command(id: &str, entry: &Value, locale: &str) -> Option<Command> {
    Some(command(
        entry["id"].as_str()?,
        entry["icon"].as_str()?,
        localized_feature_text(&entry["title"], locale)?,
        localized_feature_text(&entry["group"], locale)?,
        entry["keywords"].as_str().unwrap_or_default(),
        feature_action(id, entry["action"].as_str()?)?,
    ))
}

fn feature_commands(store: &Store) -> impl Iterator<Item = Command> {
    let snapshot = &store.snapshot;
    let mut rows: Vec<_> = feature_manifests(snapshot)
        .flat_map(|(id, manifest)| manifest["commands"].as_array().into_iter().flatten().filter_map(move |entry| {
            let requires_enabled_flag = manifest["requiresEnabledFlag"] == true || entry["requiresEnabledFlag"] == true;
            if !is_feature_on(snapshot, id, requires_enabled_flag) {
                return None;
            }
            let order = entry["order"].as_i64().unwrap_or_default();
            Some((order, read_feature_command(id, entry, store.locale())?))
        }))
        .collect();
    rows.sort_by_key(|(order, _)| *order);
    rows.into_iter().map(|(_, row)| row)
}

fn orchestrator_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let snapshot = &store.snapshot;
    let mut push = |id: String, icon, title: String, group: &str, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(id, icon, title, group, keywords, act);
        row.0.shortcut = shortcut.map(SharedString::from);
        all.push(row);
    };
    let words = |pt_text, en_text| pick(locale, pt_text, en_text).to_owned();
    let orchestrator = pick(locale, "Orquestrador", "Orchestrator");
    push("orchestrator:open".into(), "Network", words("Orquestrador: ver os agentes", "Orchestrator: show the agents"), orchestrator, "agents agentes tasks tarefas work trabalho", Some("F4"), RowAction::OpenAgents);
    push("orchestrator:execution".into(), "ShieldCheck", words("Execução e ambientes", "Execution and environments"), orchestrator, "execution execução ambientes environments virtual remote remoto ssh podman vps", None, RowAction::OpenExecution);
    let max = snapshot.pointer("/limits/maxActors").and_then(Value::as_i64);
    let range = &snapshot["limitRange"]["maxActors"];
    for (delta, icon) in [(1, "Plus"), (-1, "Minus")] {
        let Some(count) = max.map(|max| max + delta) else { continue };
        if range["min"].as_i64().is_some_and(|min| count < min) || range["max"].as_i64().is_some_and(|max| count > max) {
            continue;
        }
        let title = match delta {
            1 => words("Aumentar o limite de agentes para {count}", "Raise the agent limit to {count}"),
            _ => words("Diminuir o limite de agentes para {count}", "Lower the agent limit to {count}"),
        };
        let title = title.replace("{count}", &count.to_string());
        push(format!("orchestrator:limit:{delta}"), icon, title, orchestrator, "agents agentes limit limite max", None, RowAction::Call("setLimits", json!({ "maxActors": count })));
    }
    let auto = snapshot["autoDelegate"] == true;
    let title = match auto {
        true => words("Desligar a delegação automática", "Turn automatic delegation off"),
        false => words("Ligar a delegação automática", "Turn automatic delegation on"),
    };
    push("orchestrator:auto".into(), "Split", title, orchestrator, "delegation delegação subagents subagentes", None, RowAction::Call("setAutoDelegate", json!({ "enabled": !auto })));
    push("plugins:refresh".into(), "RefreshCw", words("Verificar agentes de novo", "Check agents again"), pick(locale, "Extensões", "Extensions"), "refresh atualizar agents agentes probe", None, RowAction::Call("pluginsRefresh", Value::Null));
}

fn terminal_commands(all: &mut Vec<Command>, store: &Store, terminals: &Terminals) {
    let locale = store.locale();
    let mut push = |id: String, icon, title: String, group: &str, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(id, icon, title, group, keywords, act);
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

fn theme_commands(commands: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let snapshot = &store.snapshot;
    let theme_group = pick(locale, "Tema", "Theme");
    let active_theme_id = store.active_theme().unwrap_or("codebun").to_owned();
    let theme_settings = &snapshot["themes"];
    commands.push(command(
        "theme:toggle",
        "Palette",
        pick(locale, "Alternar tema claro / escuro", "Toggle light / dark theme"),
        theme_group,
        "theme tema light dark claro escuro toggle alternar appearance aparência",
        RowAction::Call("setTheme", theme_toggle(store)),
    ));
    let global_theme_id = theme_settings["global"].as_str().unwrap_or(&active_theme_id);
    let is_onboarding = snapshot["welcome"] == true;
    let is_theme_available = |id: &str, selected_theme_id: &str| {
        id != "dracula" || selected_theme_id == id || theme_settings["installed"].as_array().is_some_and(|list| list.iter().any(|installed_id| installed_id == id))
    };
    for &(id, name, is_light) in THEMES.iter().filter(|theme| is_theme_available(theme.0, &active_theme_id)) {
        let scheme = if is_light { pick(locale, "Claro", "Light") } else { pick(locale, "Escuro", "Dark") };
        let mut row = command(
            format!("theme:{id}"),
            "Palette",
            format!("{}: {name}", pick(locale, "Tema", "Theme")),
            theme_group,
            &format!("theme tema global {} {}", if is_light { "light claro" } else { "dark escuro" }, name.to_lowercase()),
            set_theme(id.into(), "global"),
        );
        row.0.hint = format!("{scheme}{}", if id == global_theme_id { " · ✓" } else { "" });
        commands.push(row);
    }
    if !is_onboarding {
        append_space_theme_commands(commands, snapshot, locale, is_theme_available);
    }
}

fn append_space_theme_commands(
    commands: &mut Vec<Command>,
    snapshot: &Value,
    locale: &str,
    is_theme_available: impl Fn(&str, &str) -> bool,
) {
    let theme_settings = &snapshot["themes"];
    let theme_group = pick(locale, "Tema", "Theme");
    if theme_settings["space"].is_string() {
        commands.push(command(
            "theme:space:reset",
            "RotateCcw",
            pick(locale, "Tema do espaço: usar padrão global", "Space theme: inherit global"),
            theme_group,
            "theme tema space espaço reset global padrão inherit",
            set_theme(Value::Null, "space"),
        ));
    }
    let space_theme_id = theme_settings["space"].as_str().unwrap_or_default();
    for &(id, name, is_light) in THEMES.iter().filter(|theme| is_theme_available(theme.0, space_theme_id)) {
        let mut row = command(
            format!("theme:space:{id}"),
            "Palette",
            format!("{}: {name}", pick(locale, "Tema do espaço", "Space theme")),
            theme_group,
            &format!("theme tema space espaço {} {}", if is_light { "light claro" } else { "dark escuro" }, name.to_lowercase()),
            set_theme(id.into(), "space"),
        );
        if theme_settings["space"] == id { row.0.hint = "✓".into(); }
        commands.push(row);
    }
}

fn set_theme(id: Value, scope: &str) -> RowAction {
    RowAction::Call("setTheme", json!({ "id": id, "scope": scope }))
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
            format!("background:{id}"),
            "MessagesSquare",
            format!("{} {title}", pick(locale, "Ir para", "Go to")),
            pick(locale, "Sessões em segundo plano", "Background sessions"),
            "background segundo plano session sessão",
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
        let mut row = command(name, "SquareSlash", name, group, "", act);
        row.0.hint = slash_command.description.for_locale(locale).to_owned();
        row.0.mono = true;
        all.push(row);
    }
}

pub fn commands(
    store: &Store,
    catalog: &SlashCommandCatalog,
    recent: &[String],
    recent_only: bool,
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

fn slash_sections(input: &Input, line: &str) -> Vec<Section> {
    let locale = input.locale;
        let name = line.split_whitespace().next().unwrap_or(line);
        let mut send = Row::new("run", "CornerDownLeft", line, RowAction::Call("submit", json!({ "text": line })));
        send.hint = pick(locale, "Enviar", "Send").into();
        send.mono = true;
        let mut rows = vec![send];
        if !input.query.contains(' ') {
            rows.extend(
                input.commands.iter().map(|command| &command.0).filter(|row| row.id.starts_with(name) && row.id != line).map(without_heading),
            );
        }
        vec![Section { scope: Scope::Commands, labelled: false, rows, score: 0 }]
}

fn line_sections(input: &Input, line: &str) -> Vec<Section> {
    let locale = input.locale;
    let active = input.files.active.as_deref();
    let rows = match (active, line.parse::<u32>()) {
        (Some(path), Ok(line)) if line > 0 => {
            let title = pick(locale, "Ir para a linha {line} de {name}", "Go to line {line} of {name}")
                .replace("{line}", &line.to_string())
                .replace("{name}", basename(path));
            vec![Row::new("line", "CornerDownLeft", title, RowAction::Open(path.to_owned(), Some(line)))]
        }
        _ => Vec::new(),
    };
    if rows.is_empty() {
        return Vec::new();
    }
    vec![Section { scope: Scope::Files, labelled: false, rows, score: 0 }]
}

fn file_section(input: &Input, text: &str) -> Section {
    let (name, line) = file_query(text);
    let (asked, found) = &input.files.paths;
    let paths = found.iter().filter(|path| asked == name || fold(path).contains(&fold(name)));
    let recent = input.files.recent.iter().filter(|_| name.is_empty());
    let mut seen = std::collections::HashSet::new();
    let rows: Vec<Row> = recent
        .chain(paths)
        .filter(|path| seen.insert(path.as_str()))
        .map(|path| {
            let folder = path.ends_with('/');
            let mut row = Row::new(format!("file:{path}"), if folder { "Folder" } else { "File" }, basename(path), RowAction::Open(path.clone(), line));
            row.hint = dirname(path).into();
            row.mono = true;
            row
        })
        .collect();
    let score = closeness(name, found.first().map_or("", |path| basename(path))).max(1);
    Section { scope: Scope::Files, labelled: true, rows, score }
}

fn text_section(input: &Input, text: &str, scope: Option<Scope>) -> Section {
    let (asked, found) = &input.files.text;
    let rows = found
        .iter()
        .filter(|hit| asked == text || contains(text, &hit.text))
        .map(|hit| {
            let id = format!("text:{}:{}:{}", hit.path, hit.line, hit.column);
            let mut row = Row::new(id, "TextSearch", hit.text.trim(), RowAction::Open(hit.path.clone(), Some(hit.line)));
            row.mono = true;
            match scope {
                Some(_) => {
                    row.detail = format!(":{}", hit.line);
                    row.heading = hit.path.clone();
                }
                None => row.detail = format!("{}:{}", basename(&hit.path), hit.line),
            }
            row
        })
        .collect();
    Section { scope: Scope::Text, labelled: true, rows, score: 1 }
}

fn session_section(input: &Input, text: &str) -> Section {
    let locale = input.locale;
    let SessionMatches { query: asked, results: found, total } = input.sessions;
    let sessions: Vec<&Session> = found
        .iter()
        .filter(|session| asked == text || contains(text, &format!("{} {}", session.title, session.snippet)))
        .collect();
    let mut rows: Vec<_> = sessions
        .iter()
        .map(|session| {
            let title = match session.title.is_empty() {
                true => pick(locale, "Sem título", "Untitled").to_owned(),
                false => session.title.clone(),
            };
            let mut row = Row::new(format!("session:{}", session.id), "MessagesSquare", title, RowAction::OpenSession(session.id.clone()));
            row.hint = session.snippet.clone();
            row.detail = session.when.clone();
            row
        })
        .collect();
    if asked == text && sessions.len() < *total {
        let label = format!("{} ({}/{total})", pick(locale, "Carregar mais", "Load more"), sessions.len());
        rows.push(Row::new("more-sessions", "Ellipsis", label, RowAction::MoreSessions));
    }
    let score = closeness(text, sessions.first().map_or("", |session| &session.title)).max(1);
    Section { scope: Scope::Sessions, labelled: true, rows, score }
}

fn task_section(input: &Input, text: &str) -> Section {
    let locale = input.locale;
    let field = |task: &Value, key: &str| task[key].as_str().unwrap_or_default().to_owned();
    let rows: Vec<Row> = input
        .tasks
        .iter()
        .rev()
        .filter(|task| contains(text, &format!("{} {}", field(task, "prompt"), field(task, "result"))))
        .map(|task| {
            let prompt = field(task, "prompt");
            let name = prompt.trim().lines().next().unwrap_or_default().to_owned();
            let id = field(task, "id");
            let mut row = Row::new(format!("task:{id}"), "Bot", name, RowAction::Task(id));
            row.detail = task_state(&field(task, "state"), locale).into();
            row
        })
        .collect();
    let score = closeness(text, rows.first().map_or("", |row| &row.title)).max(1);
    Section { scope: Scope::Tasks, labelled: true, rows, score }
}

fn command_sections(input: &Input, text: &str, scope: Option<Scope>) -> Vec<Section> {
    let mut sections = Vec::new();
    let is_view = |row: &Row| row.id.starts_with("view:");
    let mut ranked: Vec<(&Row, usize)> = input
        .commands
        .iter()
        .map(|command| &command.0)
        .map(|row| (row, if text.is_empty() { 1 } else { rank(text, &row.title, &row.hint, &row.keywords) }))
        .collect();
    ranked.sort_by_key(|(_, score)| std::cmp::Reverse(*score));
    let best = ranked.first().map_or(0, |(_, score)| *score);
    ranked.retain(|(_, score)| *score > 0 && *score * 2 >= best);
    if let Some(narrowed) = scope {
        if matches!(narrowed, Scope::Commands | Scope::Views) {
            let rows = ranked
                .iter()
                .map(|(row, _)| {
                    let mut row = (*row).clone();
                    if !text.is_empty() {
                        row.heading.clear();
                    }
                    row
                })
                .collect();
            sections.push(Section { scope: Scope::Commands, labelled: true, rows, score: 0 });
        }
    } else if text.is_empty() {
        let rows = COMMANDS_BEFORE_TYPING
            .iter()
            .filter_map(|id| input.commands.iter().find(|command| command.0.id == *id))
            .map(|command| without_heading(&command.0))
            .collect();
        sections.push(Section { scope: Scope::Commands, labelled: true, rows, score: 0 });
    } else {
        for (group, views) in [(Scope::Commands, false), (Scope::Views, true)] {
            let rows: Vec<Row> = ranked.iter().filter(|(row, _)| is_view(row) == views).map(|(row, _)| without_heading(row)).collect();
            let first = rows.first().map(|row| format!("{} {}", row.title, row.keywords)).unwrap_or_default();
            sections.push(Section { scope: group, labelled: true, rows, score: closeness(text, &first).max(1) });
        }
    }
    sections
}

fn limit_each_group(sections: &mut [Section], input: &Input, text: &str, first: Option<Scope>) {
    let locale = input.locale;
    for section in sections {
        let total = match section.scope {
            Scope::Commands if text.is_empty() => input.commands.len(),
            Scope::Sessions if input.sessions.query == text => input.sessions.total,
            _ => section.rows.len(),
        };
        let limit = if Some(section.scope) == first { ROWS_IN_FIRST_GROUP } else { ROWS_PER_GROUP };
        if total <= limit && total == section.rows.len() {
            continue;
        }
        let to = if section.scope == Scope::Views { Scope::Commands } else { section.scope };
        section.rows.truncate(limit);
        let label = format!("{} ({total})", pick(locale, "Ver todos", "See all"));
        let id = format!("more:{:?}", section.scope);
        section.rows.push(Row::new(id, "Ellipsis", label, RowAction::Narrow(to)));
    }
}

pub fn sections(input: &Input) -> Vec<Section> {
    let locale = input.locale;
    let (scope, text) = match read_query(input.query, input.is_literal) {
        Query::Slash(line) => return slash_sections(input, line),
        Query::Line(line) => return line_sections(input, line),
        Query::Search(scope, text) => (scope.or(input.only), text),
    };
    if scope == Some(Scope::Symbols) {
        return input.files.symbols.section(text, locale).into_iter().map(|rows| Section { scope: Scope::Symbols, labelled: true, rows, score: 0 }).collect();
    }
    let wants = |group| scope.is_none_or(|scope| scope == group);
    let mut all = Vec::new();
    if wants(Scope::Files) {
        all.push(file_section(input, text));
    }
    if wants(Scope::Text) {
        all.push(text_section(input, text, scope));
    }
    if wants(Scope::Sessions) {
        all.push(session_section(input, text));
    }
    if wants(Scope::Tasks) && (!text.is_empty() || scope.is_some()) {
        all.push(task_section(input, text));
    }
    all.extend(command_sections(input, text, scope));

    all.retain(|section| !section.rows.is_empty());
    let first = input.files_first.then_some(Scope::Files);
    all.sort_by_key(|section| {
        (Some(section.scope) != first, std::cmp::Reverse(if text.is_empty() { 0 } else { section.score }))
    });
    if scope.is_none() {
        limit_each_group(&mut all, input, text, first);
    }
    all
}

fn without_heading(row: &Row) -> Row {
    Row { heading: String::new(), ..row.clone() }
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
mod tests {
    use super::{RowAction, GitRef, Input, Scope, Session, SessionMatches, action_commands, ago, branch_sections, commands, project_rows, sections};
    use crate::screens::terminal::projects::{Command as ProjectCommand, ProjectCommands};
    use crate::shell::project_editor::ProjectTarget;

    #[test]
    fn branch_picker_creates_the_typed_name_and_filters_the_rest() {
        let refs = [
            GitRef { name: "main".into(), current: true, remote: false },
            GitRef { name: "feat/login".into(), current: false, remote: false },
            GitRef { name: "origin/feat/pay".into(), current: false, remote: true },
        ];
        let ids = |query: &str| -> Vec<String> {
            branch_sections(&refs, query, "en").remove(0).rows.into_iter().map(|row| row.id).collect()
        };
        assert_eq!(ids(""), ["branch:new", "branch:main", "branch:feat/login", "branch:origin/feat/pay"]);
        assert_eq!(ids("feat"), ["branch:new", "branch:feat/login", "branch:origin/feat/pay"]);
        assert_eq!(ids("main"), ["branch:main"]);
        let rows = branch_sections(&refs, "pay", "en").remove(0).rows;
        let switch = |name: &str| serde_json::json!({ "id": "git", "name": "branch", "input": { "action": "switch", "name": name } });
        assert_eq!(rows[1].act, RowAction::Call("plugin", switch("origin/feat/pay")));
        assert!(matches!(&rows[0].act, RowAction::Call(_, input) if input["input"]["action"] == "create" && input["input"]["name"] == "pay"));
        assert_eq!(branch_sections(&refs, "", "en").remove(0).rows[0].act, RowAction::Type(String::new()));
    }

    #[test]
    fn the_app_update_command_carries_the_advertised_version() {
        let app_update_action = |app_update: serde_json::Value| {
            let mut store = crate::host::store::Store::default();
            store.ready(serde_json::json!({"snapshot": {"version": "1", "appUpdate": app_update}})).unwrap();
            commands(&store, &SlashCommandCatalog::default(), &[], false, &Default::default())
                .into_iter()
                .find(|command| command.0.id == "app:update")
                .map(|command| command.0.act)
        };
        assert_eq!(app_update_action(serde_json::Value::Null), None);
        assert_eq!(
            app_update_action(serde_json::json!({"current": "0.1.0", "latest": "0.2.0", "url": "u"})),
            Some(RowAction::Call("appUpdate", serde_json::json!({"version": "0.2.0"})))
        );
    }

    #[test]
    fn project_folder_actions_carry_the_current_project_path() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"locale": "pt", "conversation": {"workspace": {
            "name": "Loja", "source": "/loja.code-workspace", "folders": [{"path": "/app"}]
        }}}})).unwrap();
        let mut rows = Vec::new();
        action_commands(&mut rows, &store);

        let edit = &rows.iter().find(|row| row.0.id == "project:edit").unwrap().0;
        assert_eq!(edit.title, "Editar projeto…");
        assert_eq!(edit.act, RowAction::EditProject(ProjectTarget { path: "/loja.code-workspace".into(), name: "Loja".into() }));
        let add = &rows.iter().find(|row| row.0.id == "workspace:add-folder").unwrap().0;
        assert_eq!(add.title, "Adicionar pasta ao projeto…");
        assert_eq!(add.act, RowAction::Call("projectFolderAdd", json!({"path": "/loja.code-workspace"})));
    }

    #[test]
    fn a_path_pasted_into_open_recent_finds_the_project_instead_of_a_slash_command() {
        let recents = commands(&store(), &SlashCommandCatalog::default(), &["/home/a/shop".into(), "/home/a/other".into()], true, &Default::default());
        let found = sections(&Input { query: "/home/a/shop", only: Some(Scope::Commands), commands: &recents, sessions: &SessionMatches::default(), tasks: &[], files: &Found::default(), files_first: false, is_literal: true, locale: "pt" });
        let actions: Vec<_> = found.into_iter().flat_map(|section| section.rows).map(|row| row.act).collect();
        assert_eq!(actions, [RowAction::Call("workspaceOpen", json!({ "path": "/home/a/shop" }))]);
    }

    #[test]
    fn a_theme_not_installed_is_not_offered() {
        let ids = |installed: serde_json::Value| {
            let mut store = crate::host::store::Store::default();
            store.ready(serde_json::json!({"snapshot": {"version": "1", "themes": {"installed": installed}}})).unwrap();
            commands(&store, &SlashCommandCatalog::default(), &[], false, &Default::default()).iter().filter(|c| c.0.id.ends_with(":dracula")).count()
        };
        assert_eq!(ids(serde_json::json!([])), 0);
        assert_eq!(ids(serde_json::json!(["dracula"])), 2);
    }

    #[test]
    fn project_commands_become_rows_that_run_in_their_folder() {
        let test = ProjectCommand { id: ".codebun/actions.json:test".into(), name: "test".into(), source: ".codebun/actions.json".into(), ..Default::default() };
        let project = |root: &str, name: &str| ProjectCommands { root_id: root.into(), name: name.into(), commands: vec![test.clone()], ..Default::default() };
        let one = project_rows(&[project("r1", "api")], "en");
        assert_eq!(one[0].0.heading, "Commands");
        assert_eq!(one[0].0.hint, ".codebun/actions.json");
        assert!(matches!(&one[0].0.act, RowAction::RunCommand(root, id) if root == "r1" && id == ".codebun/actions.json:test"));
        let two = project_rows(&[project("r1", "api"), project("r2", "web")], "pt");
        assert_eq!(two.iter().map(|row| row.0.heading.as_str()).collect::<Vec<_>>(), ["Comandos · api", "Comandos · web"]);
    }
    use crate::screens::palette::files::{Found, TextMatch};
    use crate::shell::views::feature_flag_cases;
    use crate::host::model::SlashCommandCatalog;
    use crate::host::store::Store;
    use serde_json::json;

    fn store() -> Store {
        let mut store = Store::default();
        store
            .ready(json!({"snapshot": {"version": "1", "locale": "pt", "features": {},
                "featureManifests": [
                    {"id": "git", "commands": [{"id": "editor:blame", "action": "toggleBlame",
                        "title": {"pt": "Alternar blame", "en": "Toggle blame"}, "group": {"pt": "Editor", "en": "Editor"},
                        "icon": "GitBranch", "keywords": "git blame autor author linha line", "requiresEnabledFlag": true, "order": 2}]},
                    {"id": "lsp", "commands": [{"id": "lsp:panel", "action": "panel",
                        "title": {"pt": "Mostrar problemas", "en": "Show problems"}, "group": {"pt": "Servidores de linguagem", "en": "Language servers"},
                        "icon": "CircleAlert", "keywords": "problems diagnostics erros lsp"}]},
                    {"id": "excalidraw", "commands": [{"id": "excalidraw:open", "action": "whiteboard",
                        "title": {"pt": "Abrir quadro", "en": "Open whiteboard"}, "group": {"pt": "Quadro", "en": "Whiteboard"},
                        "icon": "PenTool", "keywords": "excalidraw desenho draw quadro whiteboard sketch diagrama diagram", "order": 1}]}
                ],
                "conversation": {"id": "c", "workspace": {"name": "w", "folders": [{"path": "/w"}]}}}}))
            .unwrap();
        store
    }

    #[test]
    fn language_actions_offer_every_other_language_and_older_features_fall_back_to_english() {
        let mut store = store();
        for (active, _) in crate::design::i18n::LANGUAGES {
            store.snapshot["locale"] = json!(active);
            let mut commands = Vec::new();
            super::action_commands(&mut commands, &store);
            let choices = commands.iter().filter(|entry| entry.0.id.starts_with("locale:")).collect::<Vec<_>>();
            assert_eq!(choices.len(), crate::design::i18n::LANGUAGES.len() - 1);
            for (code, name) in crate::design::i18n::LANGUAGES {
                let action = RowAction::Call("setLocale", json!({"locale": code}));
                assert_eq!(choices.iter().any(|entry| entry.0.act == action && entry.0.title.contains(name)), code != active);
            }
            if matches!(active, "es" | "fr" | "de") {
                assert_eq!(super::feature_commands(&store).next().unwrap().0.title, "Show problems");
            }
        }
    }

    #[test]
    fn feature_commands_preserve_their_order_actions_and_flag_defaults() {
        let mut store = store();
        let rows = |store: &Store| super::feature_commands(store).map(|command| command.0).collect::<Vec<_>>();
        let defaults = rows(&store);
        assert_eq!(defaults.len(), 2);
        let problems = &defaults[0];
        assert_eq!(problems.act, RowAction::Panel("lsp"));
        assert_eq!((problems.title.as_str(), problems.heading.as_str(), problems.icon.as_str(), problems.keywords.as_str()),
            ("Mostrar problemas", "Servidores de linguagem", "CircleAlert", "problems diagnostics erros lsp"));
        assert_eq!(defaults[1].act, RowAction::Whiteboard);
        for (flags, default_on, requires_true) in feature_flag_cases() {
            store.snapshot["features"] = flags.get("flag").map_or_else(|| json!({}), |flag| json!({"git": flag, "lsp": flag, "excalidraw": flag}));
            let commands = rows(&store);
            for (id, expected) in [("lsp:panel", default_on), ("excalidraw:open", default_on), ("editor:blame", requires_true)] {
                assert_eq!(commands.iter().any(|command| command.id == id), expected, "{id}: {flags}");
            }
        }
        store.snapshot["features"] = json!({"git": true, "lsp": false});
        store.snapshot["locale"] = json!("en");
        let enabled = rows(&store);
        assert_eq!(enabled.len(), 2);
        assert_eq!((enabled[0].title.as_str(), enabled[1].title.as_str()), ("Open whiteboard", "Toggle blame"));
        assert_eq!(enabled[1].act, RowAction::ToggleBlame);
    }

    #[test]
    fn session_scope_exposes_the_next_page_and_the_unfiltered_palette_shows_the_total() {
        let sessions = SessionMatches {
            query: "cupom".into(),
            results: (0..20).map(|index| Session { id: index.to_string(), ..Session::default() }).collect(),
            total: 221,
        };
        let files = Found::default();
        let mut input = Input { query: "cupom", only: None, commands: &[], sessions: &sessions, tasks: &[], files: &files, files_first: false, is_literal: false, locale: "pt" };
        assert_eq!(sections(&input)[0].rows.last().unwrap().title, "Ver todos (221)");
        input.only = Some(Scope::Sessions);
        let groups = sections(&input);
        let last = groups[0].rows.last().unwrap();
        assert_eq!(last.title, "Carregar mais (20/221)");
        assert_eq!(last.act, RowAction::MoreSessions);
    }

    #[test]
    fn nothing_typed_offers_sessions_and_a_few_commands() {
        let commands = commands(&store(), &SlashCommandCatalog::default(), &["/w".into(), "/other".into()], false, &(None, 0));
        assert_eq!(commands.iter().filter(|c| c.0.id.starts_with("recent:")).count(), 1);
        let sessions = SessionMatches { results: vec![Session { id: "s".into(), title: "Checkout".into(), ..Session::default() }], total: 1, ..Default::default() };
        let found = sections(&Input { query: "", only: None, commands: &commands, sessions: &sessions, tasks: &[], files: &Found::default(), files_first: false, is_literal: false, locale: "pt" });
        assert_eq!(found.iter().map(|s| s.scope).collect::<Vec<_>>(), [Scope::Sessions, Scope::Commands]);
        let ids: Vec<_> = found[1].rows.iter().map(|row| row.id.as_str()).collect();
        assert_eq!(ids, ["session:new", "search:files", "file:open", "workspace:open", "view:settings", "toggle:terminal", "more:Commands"]);
    }

    #[test]
    fn typing_ranks_views_actions_sessions_and_tasks() {
        let catalog = serde_json::from_value(json!({
            "group": {"pt": "Comandos", "en": "Commands"},
            "commands": [
                {"name": "/model", "description": {"pt": "Escolher modelo nativo", "en": "Choose a native model"},
                    "argumentHint": {"pt": "modelo", "en": "model"}, "opensMenu": true, "showInPalette": true},
                {"name": "/mode", "description": {"pt": "", "en": ""},
                    "argumentHint": {"pt": "", "en": ""}, "opensMenu": true, "showInPalette": false},
                {"name": "/skills", "description": {"pt": "Buscar uma skill para usar no chat", "en": "Search for a skill to use in the chat"},
                    "argumentHint": {"pt": "busca", "en": "search"}, "opensMenu": false, "showInPalette": true},
            ],
        })).unwrap();
        let commands = commands(&store(), &catalog, &[], false, &(None, 0));
        let sessions = SessionMatches { results: vec![Session { id: "s".into(), title: "Painel de uso".into(), ..Session::default() }], total: 1, ..Default::default() };
        let tasks = [json!({"id": "t", "prompt": "usar o painel\nmais", "state": "running"})];
        let ask = |query| sections(&Input { query, only: None, commands: &commands, sessions: &sessions, tasks: &tasks, files: &Found::default(), files_first: false, is_literal: false, locale: "pt" });
        let uso = ask("uso");
        let views = uso.iter().find(|s| s.scope == Scope::Views).unwrap();
        assert_eq!(views.rows[0].act, RowAction::View("usage".into()));
        assert!(ask("zzzz").is_empty());
        assert_eq!(ask("painel").iter().find(|s| s.scope == Scope::Tasks).unwrap().rows[0].title, "usar o painel");
        let slash = ask("/mod");
        assert!(!slash[0].labelled);
        assert_eq!(slash[0].rows[0].act, RowAction::Call("submit", json!({"text": "/mod"})));
        let model = slash[0].rows.iter().find(|row| row.id == "/model").unwrap();
        assert_eq!(model.act, RowAction::Call("submit", json!({"text": "/model"})));
        assert_eq!(model.hint, "Escolher modelo nativo");
        let model_command = commands.iter().find(|command| command.0.id == "/model").unwrap();
        assert_eq!(model_command.0.heading, "Comandos");
        assert!(!slash[0].rows.iter().any(|row| row.id == "/mode"));
        let skills = commands.iter().find(|command| command.0.id == "/skills").unwrap();
        assert_eq!(skills.0.act, RowAction::Type("/skills ".to_owned()));
        assert_eq!(ask("> ")[0].rows.len(), commands.len());
        for query in ["celular", "qr", "remoto"] {
            assert_eq!(ask(query)[0].rows[0].act, RowAction::Remote, "{query}");
        }
    }

    #[test]
    fn files_text_and_lines_open_documents() {
        let commands = commands(&store(), &SlashCommandCatalog::default(), &[], false, &(Some(("t".into(), "bash".into())), 2));
        for id in ["orchestrator:open", "orchestrator:execution", "plugins:refresh", "terminal:new", "terminal:next", "terminal:close", "terminal:clear", "lsp:panel"] {
            assert!(commands.iter().any(|c| c.0.id == id), "{id}");
        }
        let files = Found {
            active: Some("/w/src/a.ts".into()),
            recent: vec!["src/a.ts".into()],
            paths: (String::new(), vec!["src/a.ts".into(), "b.ts".into()]),
            text: ("totals".into(), vec![TextMatch { path: "c.ts".into(), line: 7, column: 1, text: "  totals()".into() }]),
            symbols: Default::default(),
        };
        let sessions = SessionMatches::default();
        let ask = |query, files_first| {
            sections(&Input { query, only: None, commands: &commands, sessions: &sessions, tasks: &[], files: &files, files_first, is_literal: false, locale: "pt" })
        };
        let opened = ask("", true);
        assert_eq!(opened[0].scope, Scope::Files);
        assert_eq!(opened[0].rows.iter().map(|row| row.title.as_str()).collect::<Vec<_>>(), ["a.ts", "b.ts"]);
        assert_eq!(opened[0].rows[0].hint, "src");
        let at = ask("a.ts:12", false);
        assert_eq!(at[0].rows[0].act, RowAction::Open("src/a.ts".into(), Some(12)));
        let text = ask("%totals", false);
        assert_eq!(text[0].rows[0].act, RowAction::Open("c.ts".into(), Some(7)));
        assert_eq!((text[0].rows[0].heading.as_str(), text[0].rows[0].detail.as_str()), ("c.ts", ":7"));
        assert_eq!(ask(":9", false)[0].rows[0].act, RowAction::Open("/w/src/a.ts".into(), Some(9)));
        assert!(ask(":", false).is_empty());
    }

    #[test]
    fn ago_words_the_distance() {
        assert_eq!(ago(10, "en"), "now");
        assert_eq!(ago(300, "pt"), "há 5 minutos");
        assert_eq!(ago(3600, "en"), "1 hour ago");
        assert_eq!(ago(90_000, "pt"), "ontem");
    }
}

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
                    format!("project:{}:{}", project.root_id, item.id),
                    "Play",
                    item.name.clone(),
                    &heading,
                    &keywords,
                    RowAction::RunCommand(project.root_id.clone(), item.id.clone()),
                );
                row.0.hint = item.source.clone();
                row
            })
        })
        .collect()
}
