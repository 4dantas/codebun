use crate::conversation::sessions::{SessionGroups, SessionQuery, SessionTransition};
use super::{
    BackgroundSession, CurrentSessionLive, ResolvedSession, SessionFilter, SessionFolder,
    SessionGrouping, SessionState, SidebarSnapshot, format_duration, format_iso_utc,
    collapse_recents, format_relative, group_sessions, matches_session, parse_iso_ms, partition_sidebar_sections,
    session_state, sort_waiting_first, merge_background_sessions,
};
use crate::design::agents::Agents;
use crate::host::store::{SessionSummary, Store};
use core::prelude::rust_2024::test;
use serde_json::json;
use std::sync::Arc;

fn summary(id: &str) -> SessionSummary {
    SessionSummary {
        id: id.to_owned(),
        title: id.to_owned(),
        engine: "claude".to_owned(),
        created_at: "2026-01-01T00:00:00Z".to_owned(),
        current: false,
        held_elsewhere: false,
        folder: None,
        project: None,
        running: None,
        waiting: None,
        state: None,
        started_at: None,
        updated_at: None,
        finished_at: None,
        unseen: None,
        starred: None,
        archived: None,
        snoozed: None,
        snoozed_until: None,
        needs_you: None,
    }
}

fn behind(id: &str, waiting: bool) -> BackgroundSession {
    BackgroundSession {
        workspace_id: "id-api".to_owned(),
        id: id.to_owned(),
        title: id.to_owned(),
        engine: "codex".to_owned(),
        workspace: "api".to_owned(),
        workspace_path: None,
        waiting,
        state: None,
        started_at: None,
        updated_at: None,
    }
}

#[test]
fn elsewhere_groups_by_workspace_waiting_first_and_skips_here() {
    let mut web = behind("w", false);
    web.workspace_id = "id-web".to_owned();
    let mut here = behind("h", false);
    here.workspace_id = "ws-here".to_owned();
    let list = [behind("a", false), web, here, behind("b", true)];
    let ids: Vec<Vec<&str>> = super::elsewhere_by_workspace(&list, "ws-here")
        .iter()
        .map(|group| group.iter().map(|session| session.id.as_str()).collect())
        .collect();
    assert_eq!(ids, vec![vec!["b", "a"], vec!["w"]]);
}

fn project(name: &str, archived: bool) -> super::ProjectSummary {
    super::ProjectSummary {
        path: format!("/code/{name}"),
        workspace_id: format!("id-{name}"),
        name: name.to_owned(),
        archived,
        missing: false,
        current: false,
    }
}

#[test]
fn project_folders_split_current_listed_archived_and_unlisted_running() {
    let mut here = project("here", false);
    here.current = true;
    let projects = [here, project("api", true), project("web", false), project("old", true)];
    let mut stray = behind("s", false);
    stray.workspace_id = "id-stray".to_owned();
    let background = [behind("a", false), stray];
    let folders = super::projects::project_folders(&projects, &background, "id-here");
    let names = |list: &[&super::ProjectSummary]| list.iter().map(|project| project.name.clone()).collect::<Vec<_>>();
    assert_eq!(folders.current.map(|project| project.name.as_str()), Some("here"));
    assert_eq!(names(&folders.listed), ["here", "api", "web"]);
    assert_eq!(names(&folders.archived), ["old"]);
    assert_eq!(folders.running_in("id-api").len(), 1);
    assert!(folders.running_in("id-web").is_empty());
    assert_eq!(folders.unlisted_running.len(), 1);
    assert_eq!(folders.unlisted_running[0][0].id, "s");
}

#[test]
fn archived_projects_return_to_the_archive_when_background_work_finishes() {
    let projects = [project("api", true)];
    let mut finished = behind("done", false);
    finished.state = Some("finished".to_owned());
    let background = [finished, behind("active", false)];
    let folders = super::projects::project_folders(&projects, &background, "other");
    assert_eq!(folders.listed.len(), 1);
    let folders = super::projects::project_folders(&projects, &background[..1], "other");
    assert_eq!(folders.archived.len(), 1);
    assert!(folders.listed.is_empty());
}

#[test]
fn project_removal_warns_about_agent_changes_and_only_suggests_archiving_when_available() {
    let active = super::dialogs::project_removal_text(&project("api", false), "pt");
    let archived = super::dialogs::project_removal_text(&project("api", true), "pt");
    assert!(active.contains("Arquivar projeto"));
    assert!(!archived.contains("Arquivar projeto"));
    assert!(archived.contains("api") && archived.contains("alterações de agentes"));
}

#[test]
fn independent_sessions_stay_out_of_the_project_folders() {
    let projects = [project("web", false)];
    let mut loose = behind("loose", true);
    loose.workspace_id = "machine".to_owned();
    let background = [loose, behind("a", false)];
    let folders = super::projects::project_folders(&projects, &background, "id-web");
    assert_eq!(folders.independent_running.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(), ["loose"]);
    assert_eq!(folders.unlisted_running.len(), 1);
    assert_eq!(folders.unlisted_running[0][0].id, "a");
    let inside = super::projects::project_folders(&projects, &background, "machine");
    assert!(inside.independent_running.is_empty() && inside.current.is_none());
    assert_eq!(super::background_project_path(&background[0], &json!({ "projects": [] })), Some("codebun:machine"));
}

#[test]
fn a_dragged_session_lands_on_the_project_of_the_row_under_the_pointer() {
    use super::{SessionHome, VirtualRow, session_drag::drop_destination};
    let mut missing = project("missing", false);
    missing.missing = true;
    let snapshot = |workspace_id: &str| SidebarSnapshot {
        workspace_id: workspace_id.to_owned(),
        projects: vec![project("web", false), project("api", false), project("old", true), missing.clone()],
        ..SidebarSnapshot::default()
    };
    let destination = |row: &VirtualRow, workspace_id: &str| {
        drop_destination(row, &snapshot(workspace_id)).map(|project| project.name.clone())
    };
    let header = |project| VirtualRow::ProjectFolder { project, summary: Default::default() };
    let listed = |home| VirtualRow::ListedSession { session: summary("listed"), home };
    let current = super::session_row(super::resolve_session(&summary("open"), false, None, None));

    assert_eq!(destination(&header(project("web", false)), "machine").as_deref(), Some("web"));
    assert_eq!(destination(&listed(SessionHome::of_project(&project("web", false))), "machine").as_deref(), Some("web"));
    assert_eq!(destination(&VirtualRow::ElsewhereSession(behind("live", false)), "machine").as_deref(), Some("api"));
    assert_eq!(destination(&current, "id-web").as_deref(), Some("web"));
    assert_eq!(destination(&current, "machine"), None);
    assert_eq!(destination(&listed(SessionHome::independent()), "id-web"), None);
    assert_eq!(destination(&header(project("old", true)), "machine"), None);
    assert_eq!(destination(&header(missing.clone()), "machine"), None);
}

#[test]
fn collapsed_folder_summarizes_hidden_sessions_without_counting_live_copies_twice() {
    let waiting = behind("review", true);
    let working = behind("build", false);
    let mut archived = summary("old");
    archived.archived = Some(true);
    let history = [summary("build"), summary("idle"), archived];
    let background = [&working, &waiting];
    let folder = super::FolderSummary::from_background(&background, Some(&history));
    assert_eq!(folder.folder_label("api", false, "en"), "api (3) · waiting for you");
    assert_eq!(folder.folder_label("api", true, "en"), "api");
    let unloaded = super::FolderSummary::from_background(&background, None);
    assert_eq!(unloaded.folder_label("api", false, "pt"), "api · aguardando você");
}

#[test]
fn opening_a_project_keeps_the_folder_order_of_the_sidebar() {
    let projects = [project("api", false), project("web", false), project("docs", false)];
    let names = |here: &str| {
        let folders = super::projects::project_folders(&projects, &[], here);
        folders.listed.iter().map(|project| project.name.clone()).collect::<Vec<_>>()
    };
    assert_eq!(names("id-api"), ["api", "web", "docs"]);
    assert_eq!(names("id-docs"), ["api", "web", "docs"]);
}

#[test]
fn background_reconciles_stale_list_and_sorts_elsewhere_waiting_first() {
    let mut stale_running = summary("a");
    stale_running.current = true;
    let mut waiting_one = summary("b");
    waiting_one.running = Some(true);
    let idle = summary("c");

    let list = vec![Arc::new(stale_running), Arc::new(waiting_one), Arc::new(idle)];
    let merged = merge_background_sessions(
        &list,
        &[behind("c", true), behind("y", false), behind("z", true)],
        None,
        None,
    );

    let states: Vec<(&str, bool, bool, SessionState, bool)> = merged
        .here
        .iter()
        .map(|session| (session.id.as_str(), session.running, session.waiting, session.state, session.unseen))
        .collect();
    assert_eq!(
        states,
        vec![
            ("a", false, false, SessionState::Idle, false),
            ("b", false, false, SessionState::Finished, true),
            ("c", true, true, SessionState::Waiting, false),
        ]
    );
    let elsewhere_ids: Vec<&str> = merged.elsewhere.iter().map(|session| session.id.as_str()).collect();
    assert_eq!(elsewhere_ids, vec!["z", "y"]);
}

#[test]
fn current_session_reflects_live_running_waiting_and_finished_states() {
    let mut current = summary("cur");
    current.current = true;
    let mut done = summary("done");
    done.state = Some("finished".to_owned());
    done.finished_at = Some("2026-11-19T12:00:00Z".to_owned());
    done.unseen = Some(true);
    let idle = summary("idle");

    let list = vec![Arc::new(current), Arc::new(done), Arc::new(idle)];

    let running_live = CurrentSessionLive {
        state: SessionState::Running,
        started_at: Some("2026-11-19T12:01:00Z".to_owned()),
        finished_at: None,
    };
    let running = merge_background_sessions(&list, &[], Some(&running_live), None).here;
    assert_eq!(running[0].state, SessionState::Running);
    assert!(running[0].running);
    assert!(!running[0].waiting);
    assert_eq!(
        running[0].started_at.as_deref(),
        Some("2026-11-19T12:01:00Z")
    );
    assert_eq!(running[1].state, SessionState::Finished);
    assert!(running[1].unseen);
    assert_eq!(running[2].state, SessionState::Idle);

    let waiting_live = CurrentSessionLive {
        state: SessionState::Waiting,
        started_at: Some("2026-11-19T12:01:00Z".to_owned()),
        finished_at: None,
    };
    let waiting = merge_background_sessions(&list, &[], Some(&waiting_live), None).here;
    assert_eq!(waiting[0].state, SessionState::Waiting);
    assert!(waiting[0].waiting);

    let finished_live = CurrentSessionLive {
        state: SessionState::Finished,
        started_at: None,
        finished_at: Some("2026-11-19T12:05:00Z".to_owned()),
    };
    let finished = merge_background_sessions(&list, &[], Some(&finished_live), None).here;
    assert_eq!(finished[0].state, SessionState::Finished);
    assert!(!finished[0].unseen);
    assert_eq!(
        finished[0].finished_at.as_deref(),
        Some("2026-11-19T12:05:00Z")
    );
}

#[test]
fn sidebar_sections_partition_starred_and_keep_waiting_first() {
    let mut first = summary("1");
    first.starred = Some(true);
    let mut second = summary("2");
    second.state = Some("waiting".to_owned());
    let mut third = summary("3");
    third.starred = Some(true);
    third.state = Some("waiting".to_owned());

    let list = vec![Arc::new(first), Arc::new(second), Arc::new(third)];
    let resolved: Vec<ResolvedSession> = list
        .iter()
        .map(|session| ResolvedSession {
            id: session.id.clone(),
            title: session.title.clone(),
            engine: session.engine.clone(),
            created_at: session.created_at.clone(),
            current: false,
            held_elsewhere: false,
            folder: None,
            project: None,
            running: session.state.as_deref() == Some("waiting"),
            waiting: session.state.as_deref() == Some("waiting"),
            state: session_state(session),
            started_at: None,
            updated_at: None,
            finished_at: None,
            unseen: false,
            starred: session.starred.unwrap_or(false),
            archived: session.archived.unwrap_or(false),
            snoozed: session.snoozed.unwrap_or(false),
            snoozed_until: None,
            needs_you: session.needs_you.unwrap_or(false),
        })
        .collect();

    let (starred, recents) = partition_sidebar_sections(&resolved);
    assert_eq!(
        starred.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(),
        vec!["3", "1"]
    );
    assert_eq!(
        recents.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(),
        vec!["2"]
    );
}

fn filed(id: &str, folder: Option<&str>) -> ResolvedSession {
    let mut session = summary(id);
    session.folder = folder.map(str::to_owned);
    merge_background_sessions(&[Arc::new(session)], &[], None, None).here.remove(0)
}

fn row_names(rows: &[super::VirtualRow]) -> Vec<String> {
    rows.iter()
        .map(|row| match row {
            super::VirtualRow::GroupHeader { name, count, .. } => format!("{name} ({count})"),
            super::VirtualRow::SessionRow { session, .. } => session.id.clone(),
            _ => panic!("unexpected row"),
        })
        .collect()
}

#[test]
fn sidebar_groups_come_in_folder_order_and_leave_the_rest_in_the_flat_list() {
    let folders = [
        SessionFolder { id: "b".to_owned(), name: "Beta".to_owned() },
        SessionFolder { id: "a".to_owned(), name: "Alfa".to_owned() },
    ];
    let sessions = vec![filed("1", Some("a")), filed("2", None), filed("3", Some("a"))];
    let mut rows = Vec::new();
    let collapsed = std::collections::HashSet::new();
    let ungrouped = super::push_group_rows(
        &mut rows,
        sessions.clone(),
        super::GroupDisplay { folders: &folders, collapsed_groups: &collapsed, filtered: false, now_ms: 0 },
    );
    assert_eq!(row_names(&rows), vec!["Beta (0)", "Alfa (2)", "1", "3"]);
    assert_eq!(ungrouped.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(), vec!["2"]);

    let mut rows = Vec::new();
    let collapsed = std::collections::HashSet::from(["a".to_owned()]);
    super::push_group_rows(
        &mut rows,
        sessions,
        super::GroupDisplay { folders: &folders, collapsed_groups: &collapsed, filtered: true, now_ms: 0 },
    );
    assert_eq!(row_names(&rows), vec!["Alfa (2)"]);
}

#[test]
fn a_space_without_the_current_project_is_listed_on_its_own() {
    let snapshot = |selected: &str, archived: bool| SidebarSnapshot {
        projects: vec![project("web", archived)],
        project_spaces: serde_json::from_value(json!({ "selectedId": selected, "currentId": "default", "spaces": [] })).unwrap(),
        ..SidebarSnapshot::default()
    };
    assert!(snapshot("old", false).shows_another_space());
    assert!(!snapshot("default", false).shows_another_space());
    assert!(!snapshot("all", true).shows_another_space());
    assert!(snapshot("old", true).lists_only_archived_projects());
    assert!(!snapshot("old", false).lists_only_archived_projects());
}

#[test]
fn recents_collapse_after_the_limit_but_keep_current_and_busy_ones() {
    let rows: Vec<ResolvedSession> = (0..6)
        .map(|i| {
            let session = summary(&i.to_string());
            merge_background_sessions(&[Arc::new(session)], &[], None, None).here.remove(0)
        })
        .enumerate()
        .map(|(i, mut session)| {
            session.current = i == 4;
            session.running = i == 5;
            session
        })
        .collect();
    let (shown, hidden) = collapse_recents(rows.clone(), 2);
    assert_eq!(shown.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(), ["0", "1", "4", "5"]);
    assert_eq!(hidden, 2);
    assert_eq!(collapse_recents(rows, 10).1, 0);
}

#[test]
fn grouping_covers_folder_project_agent_and_date_buckets() {
    let folders = vec![
        SessionFolder {
            id: "f1".to_owned(),
            name: "Bugs".to_owned(),
        },
        SessionFolder {
            id: "f2".to_owned(),
            name: "Vazia".to_owned(),
        },
    ];
    let mut in_folder = summary("a");
    in_folder.engine = "codex".to_owned();
    in_folder.project = Some("api".to_owned());
    in_folder.created_at = "2026-11-18T08:00:00Z".to_owned();

    let mut other_project = summary("b");
    other_project.folder = Some("f1".to_owned());
    other_project.project = Some("web".to_owned());
    other_project.created_at = "2026-11-17T08:00:00Z".to_owned();

    let mut archived_one = summary("c");
    archived_one.folder = Some("gone".to_owned());
    archived_one.running = Some(true);
    archived_one.waiting = Some(true);
    archived_one.state = Some("waiting".to_owned());
    archived_one.created_at = "2026-10-01T08:00:00Z".to_owned();

    let resolved = merge_background_sessions(
        &[Arc::new(in_folder), Arc::new(other_project), Arc::new(archived_one)],
        &[behind("c", true)],
        None,
        None,
    )
    .here;

    let by_folder = group_sessions(
        &resolved,
        SessionGroups {
            grouping: SessionGrouping::Folder,
            folders: &folders,
            agent_name: str::to_owned,
            hide_empty: false,
            now_ms: 0,
        },
    );
    let folder_shape: Vec<(&str, Vec<&str>)> = by_folder
        .iter()
        .map(|group| {
            (
                group.key.as_str(),
                group.sessions.iter().map(|session| session.id.as_str()).collect(),
            )
        })
        .collect();
    assert_eq!(
        folder_shape,
        vec![("f1", vec!["b"]), ("f2", vec![]), ("none", vec!["c", "a"])]
    );

    let filtered_folders = group_sessions(
        &resolved,
        SessionGroups {
            grouping: SessionGrouping::Folder,
            folders: &folders,
            agent_name: str::to_owned,
            hide_empty: true,
            now_ms: 0,
        },
    );
    assert_eq!(
        filtered_folders
            .iter()
            .map(|group| group.key.as_str())
            .collect::<Vec<_>>(),
        vec!["f1", "none"]
    );

    let by_agent = group_sessions(
        &resolved,
        SessionGroups {
            grouping: SessionGrouping::Agent,
            folders: &[],
            agent_name: |engine: &str| engine.to_uppercase(),
            hide_empty: false,
            now_ms: 0,
        },
    );
    assert_eq!(
        by_agent
            .iter()
            .map(|group| group.label.as_deref())
            .collect::<Vec<_>>(),
        vec![Some("CODEX"), Some("CLAUDE")]
    );

    let by_project = group_sessions(
        &resolved,
        SessionGroups {
            grouping: SessionGrouping::Project,
            folders: &[],
            agent_name: str::to_owned,
            hide_empty: false,
            now_ms: 0,
        },
    );
    assert_eq!(
        by_project
            .iter()
            .map(|group| group.label.as_deref())
            .collect::<Vec<_>>(),
        vec![Some("api"), Some("web"), None]
    );

    let now = parse_iso_ms("2026-11-18T12:00:00Z").unwrap();
    let by_date = group_sessions(
        &resolved,
        SessionGroups {
            grouping: SessionGrouping::Date,
            folders: &[],
            agent_name: str::to_owned,
            hide_empty: false,
            now_ms: now,
        },
    );
    assert_eq!(
        by_date.iter().map(|group| group.key.as_str()).collect::<Vec<_>>(),
        vec!["today", "yesterday", "older"]
    );

    assert_eq!(sort_waiting_first(&[1, 2, 3], |number| *number == 2), vec![2, 1, 3]);
}

#[test]
fn days_start_at_local_midnight() {
    let zone = chrono::FixedOffset::west_opt(3 * 3600).unwrap();
    let at = |iso| parse_iso_ms(iso).unwrap();
    assert_eq!(super::local_midnight_ms(at("2026-11-18T01:00:00Z"), &zone), at("2026-11-17T03:00:00Z"));
    assert_eq!(super::local_midnight_ms(at("2026-11-18T12:00:00Z"), &zone), at("2026-11-18T03:00:00Z"));
}

#[test]
fn archived_sessions_show_only_under_their_filter() {
    let mut archived = summary("old");
    archived.archived = Some(true);
    let resolved = merge_background_sessions(&[Arc::new(archived), Arc::new(summary("new"))], &[], None, None).here;
    let shown = |filter| resolved.iter().filter(|session| matches_session(session, SessionQuery { query: "", filter, workspace_name: "Loja" }, &Agents::default())).map(|session| session.id.as_str()).collect::<Vec<_>>();
    assert_eq!(shown(SessionFilter::All), vec!["new"]);
    assert_eq!(shown(SessionFilter::Finished), Vec::<&str>::new());
    assert_eq!(shown(SessionFilter::Archived), vec!["old"]);
}

#[test]
fn snoozed_sessions_leave_the_main_list_and_show_under_their_filter() {
    let mut snoozed = summary("later");
    snoozed.snoozed = Some(true);
    let resolved = merge_background_sessions(&[Arc::new(snoozed), Arc::new(summary("now"))], &[], None, None).here;
    let shown = |filter| resolved.iter().filter(|session| matches_session(session, SessionQuery { query: "", filter, workspace_name: "Loja" }, &Agents::default())).map(|session| session.id.as_str()).collect::<Vec<_>>();
    assert_eq!(shown(SessionFilter::All), vec!["now"]);
    assert_eq!(shown(SessionFilter::Snoozed), vec!["later"]);
    assert_eq!(shown(SessionFilter::Archived), Vec::<&str>::new());
}

#[test]
fn a_session_that_needs_you_shows_as_waiting_without_counting_as_working() {
    let mut question = summary("question");
    question.needs_you = Some(true);
    let mut busy = summary("busy");
    busy.running = Some(true);
    busy.state = Some("running".to_owned());
    busy.needs_you = Some(true);
    let resolved = merge_background_sessions(&[Arc::new(question), Arc::new(busy)], &[behind("busy", false)], None, None).here;
    let agents = Agents::default();
    assert_eq!(resolved[0].state, SessionState::Waiting);
    assert!(!resolved[0].running);
    assert!(matches_session(
        &resolved[0],
        SessionQuery { query: "", filter: SessionFilter::Waiting, workspace_name: "Loja" },
        &agents
    ));
    assert!(!matches_session(
        &resolved[0],
        SessionQuery { query: "", filter: SessionFilter::Working, workspace_name: "Loja" },
        &agents
    ));
    assert_eq!(resolved[1].state, SessionState::Running);
    assert!(!resolved[1].needs_you);
}

#[test]
fn search_and_filters_match_title_agent_project_and_live_state() {
    let mut session = summary("id");
    session.title = "Corrigir checkout".to_owned();
    session.running = Some(true);
    session.state = Some("running".to_owned());
    let resolved = merge_background_sessions(&[Arc::new(session)], &[behind("id", false)], None, None).here;
    let item = &resolved[0];
    let agents = Agents::read(&json!([{"id": "claude", "name": "Claude Code"}]));

    assert!(matches_session(
        item,
        SessionQuery { query: "  LOJA   checkout Claude ", filter: SessionFilter::All, workspace_name: "Loja" },
        &agents,
    ));
    assert!(matches_session(
        item,
        SessionQuery { query: "Code", filter: SessionFilter::Working, workspace_name: "Loja" },
        &agents,
    ));
    assert!(!matches_session(item, SessionQuery { query: "", filter: SessionFilter::Waiting, workspace_name: "Loja" }, &agents));
    assert!(!matches_session(item, SessionQuery { query: "api", filter: SessionFilter::All, workspace_name: "Loja" }, &agents));
}

#[test]
fn duration_iso_and_relative_formatting_match_web_formatters() {
    assert_eq!(format_duration(-500, true), "0s");
    assert_eq!(format_duration(42_900, true), "42s");
    assert_eq!(format_duration(65_000, false), "1min 5s");
    assert_eq!(format_duration(65_000, true), "1min");
    assert_eq!(format_duration(3_600_000, true), "1h");
    assert_eq!(format_duration(3_725_000, true), "1h 2min");

    let utc = parse_iso_ms("2026-12-02T11:58:25.000Z").unwrap();
    let offset = parse_iso_ms("2026-12-02T08:58:25-03:00").unwrap();
    assert_eq!(utc, offset);
    assert_eq!(format_iso_utc(utc), "2026-12-02T11:58:25.000Z");
    assert_eq!(parse_iso_ms("2026-12-02T08:58+1é1"), None);

    assert_eq!(format_relative("2026-12-02T11:58:10Z", "pt", utc), "agora");
    assert_eq!(
        format_relative("2026-12-02T11:44:25Z", "pt", utc),
        "há 14 minutos"
    );
    assert_eq!(
        format_relative("2026-12-02T11:44:25Z", "en", utc),
        "14 minutes ago"
    );
    assert_eq!(format_relative("2026-12-01T11:58:25Z", "pt", utc), "ontem");
    assert_eq!(
        format_relative("2026-12-01T11:58:25Z", "en", utc),
        "yesterday"
    );
}

#[test]
fn sidebar_snapshot_ignores_tool_activity_and_usage_churn() {
    let mut store = Store::default();
    store
        .ready(json!({
            "snapshot": {
                "version": "1",
                "locale": "pt",
                "conversation": { "id": "c1", "workspace": { "id": "w1", "name": "codebun" } },
                "principal": { "busy": true, "state": "running", "startedAt": 1_796_212_705_000_i64 },
                "tasks": [{ "id": "t1", "state": "running", "startedAt": "2026-12-02T11:58:30Z" }],
                "usage": { "main": { "tokens": 100 } }
            },
            "transcript": { "conversationId": "c1", "reset": true, "rows": [] }
        }))
        .unwrap();
    let before = SidebarSnapshot::from_store(&store);

    store
        .event(
            "snapshot",
            json!({
                "revision": 99,
                "activity": { "main": { "kind": "run", "title": "Bash", "state": "running", "at": 123 } },
                "usageUpdates": { "main": { "tokens": 250 } }
            }),
        )
        .unwrap();
    let after = SidebarSnapshot::from_store(&store);
    assert_eq!(before, after);
}

#[test]
fn finished_elsewhere_sessions_stay_until_opened_or_live_again() {
    let mut finished = Vec::new();
    let previous = [behind("a", true), behind("b", false)];
    super::keep_finished_elsewhere(
        &mut finished,
        SessionTransition {
            previous_background: &previous,
            next_background: &[behind("b", false)],
            failed_sessions: &Default::default(),
        },
        None,
    );
    assert_eq!(finished.len(), 1);
    assert_eq!(finished[0].id, "a");
    assert!(!finished[0].waiting && super::background_state(&finished[0]) == SessionState::Finished);

    super::keep_finished_elsewhere(
        &mut finished,
        SessionTransition {
            previous_background: &[behind("b", false)],
            next_background: &[],
            failed_sessions: &Default::default(),
        },
        Some("b"),
    );
    assert_eq!(finished.iter().map(|session| session.id.as_str()).collect::<Vec<_>>(), ["a"]);

    super::keep_finished_elsewhere(
        &mut finished,
        SessionTransition {
            previous_background: &[],
            next_background: &[behind("a", false)],
            failed_sessions: &Default::default(),
        },
        None,
    );
    assert!(finished.is_empty());

    super::keep_finished_elsewhere(
        &mut finished,
        SessionTransition {
            previous_background: &[behind("a", false)],
            next_background: &[],
            failed_sessions: &Default::default(),
        },
        None,
    );
    super::keep_finished_elsewhere(
        &mut finished,
        SessionTransition { previous_background: &[], next_background: &[], failed_sessions: &Default::default() },
        Some("a"),
    );
    assert!(finished.is_empty());
}

#[test]
fn recorded_sessions_and_projects_accept_missing_fields_and_keep_snooze_deadlines() {
    let project: super::ProjectSummary = serde_json::from_value(json!({
        "path": "/project", "workspaceId": "project", "name": "Project"
    })).unwrap();
    assert!(!project.missing);

    let original = json!({
        "id": "session", "title": "Review", "engine": "codex", "createdAt": "2026-01-01T00:00:00Z",
        "current": false, "heldElsewhere": false, "snoozed": true
    });
    let indefinite: SessionSummary = serde_json::from_value(original.clone()).unwrap();
    assert_eq!(indefinite.snoozed_until, None);

    let deadline = "2026-01-02T12:00:00Z";
    let mut timed = original;
    timed["snoozedUntil"] = json!(deadline);
    let timed: SessionSummary = serde_json::from_value(timed).unwrap();
    let merged = merge_background_sessions(&[Arc::new(timed)], &[], None, None);
    assert_eq!(merged.here[0].snoozed_until.as_deref(), Some(deadline));
}

#[test]
fn recorded_failure_wins_over_a_finished_mark_and_a_follow_up() {
    let mut current = summary("current");
    current.current = true;
    current.state = Some("failed".to_owned());
    let mut inactive = summary("inactive");
    inactive.state = Some("failed".to_owned());
    inactive.finished_at = Some("2026-11-19T12:05:00Z".to_owned());
    inactive.unseen = Some(true);
    inactive.needs_you = Some(true);
    assert_eq!(session_state(&inactive), SessionState::Failed);
    let sessions = [Arc::new(current), Arc::new(inactive)];
    let resolved = merge_background_sessions(&sessions, &[], None, None).here;
    assert_eq!(resolved[0].state, SessionState::Failed);
    assert_eq!(resolved[1].state, SessionState::Failed);
    assert!(resolved[1].unseen);
    assert!(!matches_session(
        &resolved[1],
        SessionQuery { query: "", filter: SessionFilter::Finished, workspace_name: "" },
        &Agents::default()
    ));
}

#[test]
fn working_session_in_another_window_keeps_its_activity_and_lock() {
    let mut foreign = summary("foreign");
    foreign.held_elsewhere = true;
    foreign.state = Some("waiting".to_owned());
    foreign.started_at = Some("2026-11-19T12:05:00Z".to_owned());
    let resolved = merge_background_sessions(&[Arc::new(foreign)], &[], None, None).here;
    assert_eq!(resolved[0].state, SessionState::Waiting);
    assert_eq!(resolved[0].started_at.as_deref(), Some("2026-11-19T12:05:00Z"));
    assert!(resolved[0].is_held_locked());
    assert!(!resolved[0].unseen);
}

#[test]
fn parked_failure_in_another_workspace_retains_its_error_mark() {
    let mut finished = Vec::new();
    super::keep_finished_elsewhere(
        &mut finished,
        SessionTransition {
            previous_background: &[behind("failed", false)],
            next_background: &[],
            failed_sessions: &["failed".to_owned()].into(),
        },
        None,
    );
    assert_eq!(super::background_state(&finished[0]), SessionState::Failed);
}

#[test]
fn status_filters_limit_content_search_and_use_sentence_case() {
    for filter in SessionFilter::ALL {
        assert_eq!(filter.permits_content_search(), filter == SessionFilter::All);
    }
    assert_eq!(SessionFilter::Waiting.label("pt"), "Aguardando você");
    assert_eq!(SessionFilter::Waiting.label("en"), "Waiting for you");
}

#[test]
fn switching_projects_keeps_the_order_and_visible_count_with_background_work() {
    use super::projects::{ListedProject, listed_session_page};
    use super::{SessionHome, VirtualRow, RECENTS_SHOWN_BEFORE_SHOW_MORE};

    let home = SessionHome::of_project(&project("api", false));
    let mut history = vec![summary("new"), summary("working"), summary("finished")];
    history.extend((0..RECENTS_SHOWN_BEFORE_SHOW_MORE).map(|index| summary(&format!("older-{index}"))));
    let working = behind("working", false);
    let finished = BackgroundSession { state: Some("finished".to_owned()), ..behind("finished", false) };
    let background = [&finished, &working];
    let listed = ListedProject { home: &home, history: &history, background: &background };
    let page = listed_session_page(listed, RECENTS_SHOWN_BEFORE_SHOW_MORE, |_| true);
    let ids: Vec<_> = page.rows.iter().map(|row| match row {
        VirtualRow::ListedSession { session, .. } => session.id.as_str(),
        VirtualRow::ElsewhereSession(session) => session.id.as_str(),
        _ => panic!("unexpected row"),
    }).collect();
    let active_history: Vec<_> = history.into_iter().map(Arc::new).collect();
    let active = merge_background_sessions(&active_history, &[working], None, Some("new"));
    let (shown, hidden) = collapse_recents(active.here, RECENTS_SHOWN_BEFORE_SHOW_MORE);
    assert_eq!(ids, shown.iter().map(|session| session.id.as_str()).collect::<Vec<_>>());
    assert_eq!(page.hidden, hidden);
    assert_eq!(page.shown_recents, RECENTS_SHOWN_BEFORE_SHOW_MORE);
    assert!(matches!(&page.rows[1], VirtualRow::ElsewhereSession(session) if session.id == "working"));
}

#[test]
fn listed_projects_keep_stars_waiting_and_uncached_work_visible() {
    use super::projects::{ListedProject, listed_session_page};
    use super::{SessionHome, VirtualRow};

    let home = SessionHome::of_project(&project("api", false));
    let starred = SessionSummary { starred: Some(true), ..summary("starred") };
    let history = [summary("idle"), summary("busy"), summary("waiting"), starred];
    let waiting = behind("waiting", true);
    let busy = behind("busy", false);
    let missing = behind("uncached", false);
    let background = [&busy, &missing, &waiting];
    let listed = ListedProject { home: &home, history: &history, background: &background };
    let page = listed_session_page(listed, 1, |_| true);
    assert_eq!(page.hidden, 1);
    assert_eq!(page.rows.len(), 4);
    assert!(matches!(&page.rows[0], VirtualRow::ElsewhereSession(session) if session.id == "uncached"));
    assert!(matches!(&page.rows[1], VirtualRow::ListedSession { session, .. } if session.id == "starred"));
    assert!(matches!(&page.rows[2], VirtualRow::ElsewhereSession(session) if session.id == "waiting"));
    assert!(matches!(&page.rows[3], VirtualRow::ElsewhereSession(session) if session.id == "busy"));
}
