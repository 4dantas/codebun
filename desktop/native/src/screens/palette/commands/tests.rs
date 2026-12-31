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
    assert!(
        matches!(&rows[0].act, RowAction::Call(_, input) if input["input"]["action"] == "create" && input["input"]["name"] == "pay")
    );
    assert_eq!(branch_sections(&refs, "", "en").remove(0).rows[0].act, RowAction::Type(String::new()));
}

#[test]
fn the_app_update_command_carries_the_advertised_version() {
    let app_update_action = |app_update: serde_json::Value| {
        let mut store = crate::host::store::Store::default();
        store.ready(serde_json::json!({"snapshot": {"version": "1", "appUpdate": app_update}})).unwrap();
        commands(
            &store,
            &SlashCommandCatalog::default(),
            super::RecentCommands { recent: &[], recent_only: false },
            &Default::default(),
        )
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
    store
        .ready(json!({"snapshot": {"locale": "pt", "conversation": {"workspace": {
            "name": "Loja", "source": "/loja.code-workspace", "folders": [{"path": "/app"}]
        }}}}))
        .unwrap();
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
    let recents = commands(
        &store(),
        &SlashCommandCatalog::default(),
        super::RecentCommands { recent: &["/home/a/shop".into(), "/home/a/other".into()], recent_only: true },
        &Default::default(),
    );
    let found = sections(&Input {
        query: "/home/a/shop",
        only: Some(Scope::Commands),
        commands: &recents,
        sessions: &SessionMatches::default(),
        tasks: &[],
        files: &Found::default(),
        files_first: false,
        is_literal: true,
        locale: "pt",
    });
    let actions: Vec<_> = found.into_iter().flat_map(|section| section.rows).map(|row| row.act).collect();
    assert_eq!(actions, [RowAction::Call("workspaceOpen", json!({ "path": "/home/a/shop" }))]);
}

#[test]
fn a_theme_not_installed_is_not_offered() {
    let ids = |installed: serde_json::Value| {
        let mut store = crate::host::store::Store::default();
        store.ready(serde_json::json!({"snapshot": {"version": "1", "themes": {"installed": installed}}})).unwrap();
        commands(
            &store,
            &SlashCommandCatalog::default(),
            super::RecentCommands { recent: &[], recent_only: false },
            &Default::default(),
        )
        .iter()
        .filter(|c| c.0.id.ends_with(":dracula"))
        .count()
    };
    assert_eq!(ids(serde_json::json!([])), 0);
    assert_eq!(ids(serde_json::json!(["dracula"])), 2);
}

#[test]
fn project_commands_become_rows_that_run_in_their_folder() {
    let test = ProjectCommand {
        id: ".codebun/actions.json:test".into(),
        name: "test".into(),
        source: ".codebun/actions.json".into(),
        ..Default::default()
    };
    let project = |root: &str, name: &str| ProjectCommands {
        root_id: root.into(),
        name: name.into(),
        commands: vec![test.clone()],
        ..Default::default()
    };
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
    assert_eq!(
        (problems.title.as_str(), problems.heading.as_str(), problems.icon.as_str(), problems.keywords.as_str()),
        ("Mostrar problemas", "Servidores de linguagem", "CircleAlert", "problems diagnostics erros lsp")
    );
    assert_eq!(defaults[1].act, RowAction::Whiteboard);
    for (flags, default_on, requires_true) in feature_flag_cases() {
        store.snapshot["features"] =
            flags.get("flag").map_or_else(|| json!({}), |flag| json!({"git": flag, "lsp": flag, "excalidraw": flag}));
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
    let mut input = Input {
        query: "cupom",
        only: None,
        commands: &[],
        sessions: &sessions,
        tasks: &[],
        files: &files,
        files_first: false,
        is_literal: false,
        locale: "pt",
    };
    assert_eq!(sections(&input)[0].rows.last().unwrap().title, "Ver todos (221)");
    input.only = Some(Scope::Sessions);
    let groups = sections(&input);
    let last = groups[0].rows.last().unwrap();
    assert_eq!(last.title, "Carregar mais (20/221)");
    assert_eq!(last.act, RowAction::MoreSessions);
}

#[test]
fn nothing_typed_offers_sessions_and_a_few_commands() {
    let commands = commands(
        &store(),
        &SlashCommandCatalog::default(),
        super::RecentCommands { recent: &["/w".into(), "/other".into()], recent_only: false },
        &(None, 0),
    );
    assert_eq!(commands.iter().filter(|c| c.0.id.starts_with("recent:")).count(), 1);
    let sessions = SessionMatches {
        results: vec![Session { id: "s".into(), title: "Checkout".into(), ..Session::default() }],
        total: 1,
        ..Default::default()
    };
    let found = sections(&Input {
        query: "",
        only: None,
        commands: &commands,
        sessions: &sessions,
        tasks: &[],
        files: &Found::default(),
        files_first: false,
        is_literal: false,
        locale: "pt",
    });
    assert_eq!(found.iter().map(|s| s.scope).collect::<Vec<_>>(), [Scope::Sessions, Scope::Commands]);
    let ids: Vec<_> = found[1].rows.iter().map(|row| row.id.as_str()).collect();
    assert_eq!(
        ids,
        ["session:new", "search:files", "file:open", "workspace:open", "view:settings", "toggle:terminal", "more:Commands"]
    );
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
    let commands = commands(&store(), &catalog, super::RecentCommands { recent: &[], recent_only: false }, &(None, 0));
    let sessions = SessionMatches {
        results: vec![Session { id: "s".into(), title: "Painel de uso".into(), ..Session::default() }],
        total: 1,
        ..Default::default()
    };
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
    let commands = commands(
        &store(),
        &SlashCommandCatalog::default(),
        super::RecentCommands { recent: &[], recent_only: false },
        &(Some(("t".into(), "bash".into())), 2),
    );
    for id in [
        "orchestrator:open",
        "orchestrator:execution",
        "plugins:refresh",
        "terminal:new",
        "terminal:next",
        "terminal:close",
        "terminal:clear",
        "lsp:panel",
    ] {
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
        sections(&Input {
            query,
            only: None,
            commands: &commands,
            sessions: &sessions,
            tasks: &[],
            files: &files,
            files_first,
            is_literal: false,
            locale: "pt",
        })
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
