use super::*;

pub(super) fn view_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    for view in registered_views(store) {
        let mut row = command(
            CommandLabel {
                id: format!("view:{}", view.id),
                icon: view.icon,
                title: view.label.as_str(),
                group: pick(locale, "Telas", "Views"),
                keywords: view.keywords.as_str(),
            },
            RowAction::View(view.id.to_string()),
        );
        row.0.shortcut = view.shortcut;
        all.push(row);
    }
}

pub(super) fn settings_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    for (id, title_pt, title_en) in [
        ("appearance", "Aparência", "Appearance"),
        ("editor", "Editor", "Editor"),
        ("voice", "Voz e ligação", "Voice and calls"),
        ("remote", "Celular", "Phone"),
        ("memory", "Memória", "Memory"),
        ("secrets", "Segredos", "Secrets"),
        ("storage", "Armazenamento", "Storage"),
        ("about", "Sobre", "About"),
    ] {
        all.push(command(
            CommandLabel {
                id: format!("settings:{id}"),
                icon: "Settings",
                title: pick(locale, title_pt, title_en),
                group: pick(locale, "Configurações", "Settings"),
                keywords: "settings configurações preferences preferências",
            },
            RowAction::Settings(id),
        ));
    }
}

pub(super) fn action_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let snapshot = &store.snapshot;
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    let list = |key: &str| snapshot[key].as_array().cloned().unwrap_or_default();
    let actions = pick(locale, "Ações", "Actions");
    let mut action = |id: &str, icon, title_pt, title_en, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(CommandLabel { id, icon, title: pick(locale, title_pt, title_en), group: actions, keywords }, act);
        row.0.shortcut = shortcut.map(SharedString::from);
        all.push(row);
    };
    action("session:new", "Plus", "Nova sessão", "New session", "", None, RowAction::NewSession);
    action(
        "window:new",
        "AppWindow",
        "Nova janela",
        "New window",
        "new window nova janela",
        Some("Ctrl Shift N"),
        RowAction::Call("windowNew", Value::Null),
    );
    action(
        "window:reload",
        "RefreshCw",
        "Recarregar a interface",
        "Reload the interface",
        "reload recarregar refresh window janela interface",
        None,
        RowAction::Reload,
    );
    action(
        "view:zoom-in",
        "ZoomIn",
        "Aumentar zoom",
        "Zoom in",
        "zoom in aumentar ampliar maior fonte font size tamanho",
        Some("Ctrl ="),
        RowAction::Zoom(ZoomStep::In),
    );
    action(
        "view:zoom-out",
        "ZoomOut",
        "Diminuir zoom",
        "Zoom out",
        "zoom out diminuir reduzir menor fonte font size tamanho",
        Some("Ctrl -"),
        RowAction::Zoom(ZoomStep::Out),
    );
    action(
        "view:zoom-reset",
        "RotateCcw",
        "Redefinir zoom",
        "Reset zoom",
        "zoom reset redefinir restaurar 100% fonte font size tamanho",
        Some("Ctrl 0"),
        RowAction::Zoom(ZoomStep::Reset),
    );
    action(
        "agents:update",
        "RefreshCw",
        "Atualizar agentes",
        "Update agents",
        "update atualizar agentes agents claude codex antigravity cursor opencode versão version",
        None,
        RowAction::Call("agentUpdate", Value::Null),
    );
    if let Some(version) = snapshot["appUpdate"]["latest"].as_str() {
        action(
            "app:update",
            "ArrowUp",
            "Atualizar CodeBun",
            "Update CodeBun",
            "update atualizar codebun app versão version",
            None,
            RowAction::Call("appUpdate", serde_json::json!({ "version": version })),
        );
    }
    action("file:open", "FileText", "Abrir…", "Open…", "open file abrir arquivo", Some("Ctrl O"), RowAction::PickFiles);
    if let Some(project) = ProjectTarget::current(snapshot) {
        action(
            "workspace:add-folder",
            "FolderPlus",
            "Adicionar pasta ao projeto…",
            "Add folder to project…",
            "workspace projeto project folder adicionar pasta",
            None,
            RowAction::Call("projectFolderAdd", json!({ "path": project.path })),
        );
        action(
            "project:edit",
            "Pencil",
            edit_project_label("pt"),
            edit_project_label("en"),
            "workspace editar edit projeto project pastas folders",
            None,
            RowAction::EditProject(project),
        );
    }
    action(
        "workspace:open",
        "FolderOpen",
        "Abrir projeto…",
        "Open project…",
        "open folder abrir pasta workspace projeto project",
        Some("Ctrl Shift O"),
        RowAction::Call("workspacePick", Value::Null),
    );
    action(
        "workspace:recent",
        "History",
        "Abrir recente…",
        "Open recent…",
        "open recent abrir recente workspace projeto project",
        None,
        RowAction::ShowRecent,
    );
    action(
        "toggle:inspector",
        "PanelRight",
        "Mostrar ou ocultar o Orquestrador",
        "Show or hide the Orchestrator",
        "orchestrator orquestrador inspector inspetor agents agentes tasks tarefas",
        Some("F5"),
        RowAction::Inspector,
    );
    action(
        "plugins:mcps",
        "Server",
        "Gerenciar servidores MCP",
        "Manage MCP servers",
        "mcp proxy servidores servers context7",
        None,
        RowAction::McpServers,
    );
    action(
        "remote:open",
        "Smartphone",
        "Controlar pelo celular (QR Code)",
        "Control from your phone (QR code)",
        "remote remoto conexão connection celular telefone phone mobile qr code lan wifi",
        None,
        RowAction::Remote,
    );
    action(
        "toggle:terminal",
        "PanelBottom",
        "Mostrar ou ocultar o terminal",
        "Show or hide the terminal",
        "shell",
        Some("Ctrl `"),
        RowAction::Terminal,
    );
    if snapshot["principal"]["busy"] == true {
        action(
            "stop",
            "CircleStop",
            "Interromper o turno",
            "Stop the turn",
            "",
            None,
            RowAction::Call("stopSessionWork", Value::Null),
        );
    }
    action(
        "usage:refresh",
        "RefreshCw",
        "Atualizar o uso",
        "Refresh usage",
        "",
        None,
        RowAction::Call("usageRefresh", Value::Null),
    );
    for (code, name) in crate::design::i18n::LANGUAGES {
        if code == locale {
            continue;
        }
        let language = pick(locale, "Idioma da interface", "Interface language");
        all.push(command(
            CommandLabel {
                id: format!("locale:{code}"),
                icon: "Languages",
                title: format!("{language} · {name}"),
                group: actions,
                keywords: "language idioma langue sprache português english español français deutsch",
            },
            RowAction::Call("setLocale", json!({ "locale": code })),
        ));
    }
    for update in list("updates") {
        let engine = text(&update["engine"]);
        all.push(command(
            CommandLabel {
                id: format!("agents:update:{engine}"),
                icon: "ArrowUp",
                title: format!("{} {}", pick(locale, "Atualizar", "Update"), store.agents.name(&engine)),
                group: actions,
                keywords: &format!("update atualizar {engine} {} {}", text(&update["current"]), text(&update["latest"])),
            },
            RowAction::Call("agentUpdate", json!({ "engine": engine })),
        ));
    }
}

pub(super) fn search_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let mut push = |id: String, icon, title: String, group: &str, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(CommandLabel { id, icon, title, group, keywords }, act);
        row.0.shortcut = shortcut.map(SharedString::from);
        all.push(row);
    };
    let words = |pt_text, en_text| pick(locale, pt_text, en_text).to_owned();
    push(
        "search:files".into(),
        "Search",
        words("Ir para arquivo…", "Go to file…"),
        pick(locale, "Arquivos", "Files"),
        "quick open abrir go to file",
        Some("Ctrl P"),
        RowAction::Files,
    );
    push(
        "search:symbols".into(),
        "Hash",
        words("Ir para símbolo no projeto…", "Go to symbol in project…"),
        pick(locale, "Arquivos", "Files"),
        "symbols símbolos workspace projeto project",
        Some("Ctrl T"),
        RowAction::Type("#".into()),
    );
    push(
        "editor:references".into(),
        "Search",
        words("Referências do símbolo (no editor)", "Symbol references (in the editor)"),
        "Editor",
        "references referências usos usages",
        Some("Shift F12"),
        RowAction::Editor(EditorCommand::FindReferences),
    );
    push(
        "editor:call-hierarchy".into(),
        "Network",
        crate::screens::files::call_hierarchy_label(locale).to_owned(),
        "Editor",
        "call hierarchy callers callees hierarquia chamadas",
        None,
        RowAction::Editor(EditorCommand::CallHierarchy),
    );
    push(
        "editor:rename".into(),
        "Pencil",
        words("Renomear símbolo (no editor)", "Rename symbol (in the editor)"),
        "Editor",
        "rename renomear refactor",
        Some("F2"),
        RowAction::Editor(EditorCommand::RenameSymbol),
    );
    push(
        "files:recent".into(),
        "History",
        words("Arquivos recentes", "Recent files"),
        pick(locale, "Arquivos", "Files"),
        "recent recentes ultimos",
        Some("Ctrl E"),
        RowAction::Recent(false),
    );
    push(
        "files:places".into(),
        "History",
        words("Lugares recentes", "Recent locations"),
        pick(locale, "Arquivos", "Files"),
        "recent locations lugares editados",
        Some("Ctrl Shift E"),
        RowAction::Recent(true),
    );
    all.extend(feature_commands(store));
    let mut round_changes = command(
        CommandLabel {
            id: "round:changes",
            icon: "FileDiff",
            title: words("Mudanças da rodada", "Round changes"),
            group: "Editor",
            keywords: "review revisar agent agente hunk trecho manter keep desfazer undo diff checkpoint",
        },
        RowAction::RoundChanges,
    );
    round_changes.0.shortcut = Some("Ctrl Shift R".into());
    all.push(round_changes);
}

pub(super) fn feature_action(id: &str, action: &str) -> Option<RowAction> {
    match action {
        "view" => find_feature_screen(id)?.view.map(|_| RowAction::View(id.to_owned())),
        "panel" => find_feature_screen(id).filter(|screen| screen.panel.is_some()).map(|screen| RowAction::Panel(screen.id)),
        "whiteboard" => Some(RowAction::Whiteboard),
        "toggleBlame" => Some(RowAction::ToggleBlame),
        "clearTestRuns" => Some(RowAction::ClearTestRuns),
        _ => None,
    }
}

pub(super) fn read_feature_command(id: &str, entry: &Value, locale: &str) -> Option<Command> {
    Some(command(
        CommandLabel {
            id: entry["id"].as_str()?,
            icon: entry["icon"].as_str()?,
            title: localized_feature_text(&entry["title"], locale)?,
            group: localized_feature_text(&entry["group"], locale)?,
            keywords: entry["keywords"].as_str().unwrap_or_default(),
        },
        feature_action(id, entry["action"].as_str()?)?,
    ))
}

pub(super) fn feature_commands(store: &Store) -> impl Iterator<Item = Command> {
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

pub(super) fn orchestrator_commands(all: &mut Vec<Command>, store: &Store) {
    let locale = store.locale();
    let snapshot = &store.snapshot;
    let mut push = |id: String, icon, title: String, group: &str, keywords: &str, shortcut: Option<&'static str>, act| {
        let mut row = command(CommandLabel { id, icon, title, group, keywords }, act);
        row.0.shortcut = shortcut.map(SharedString::from);
        all.push(row);
    };
    let words = |pt_text, en_text| pick(locale, pt_text, en_text).to_owned();
    let orchestrator = pick(locale, "Orquestrador", "Orchestrator");
    push(
        "orchestrator:open".into(),
        "Network",
        words("Orquestrador: ver os agentes", "Orchestrator: show the agents"),
        orchestrator,
        "agents agentes tasks tarefas work trabalho",
        Some("F4"),
        RowAction::OpenAgents,
    );
    push(
        "orchestrator:execution".into(),
        "ShieldCheck",
        words("Execução e ambientes", "Execution and environments"),
        orchestrator,
        "execution execução ambientes environments virtual remote remoto ssh podman vps",
        None,
        RowAction::OpenExecution,
    );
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
        push(
            format!("orchestrator:limit:{delta}"),
            icon,
            title,
            orchestrator,
            "agents agentes limit limite max",
            None,
            RowAction::Call("setLimits", json!({ "maxActors": count })),
        );
    }
    let auto = snapshot["autoDelegate"] == true;
    let title = match auto {
        true => words("Desligar a delegação automática", "Turn automatic delegation off"),
        false => words("Ligar a delegação automática", "Turn automatic delegation on"),
    };
    push(
        "orchestrator:auto".into(),
        "Split",
        title,
        orchestrator,
        "delegation delegação subagents subagentes",
        None,
        RowAction::Call("setAutoDelegate", json!({ "enabled": !auto })),
    );
    push(
        "plugins:refresh".into(),
        "RefreshCw",
        words("Verificar agentes de novo", "Check agents again"),
        pick(locale, "Extensões", "Extensions"),
        "refresh atualizar agents agentes probe",
        None,
        RowAction::Call("pluginsRefresh", Value::Null),
    );
}
