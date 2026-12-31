use crate::screens::orchestrator::model::ModelChange;
use std::sync::Arc;

use serde_json::{Value, json};

use super::{
    AgentView, Connection, Guide, Mark, Member, NativeAgent, Plugin, Probe, Role, Task, ToolStep, Usage,
    agent_name, board, bytes, compact_through_millions, connection, delegate_run, duration, group_comparisons, latest_review,
    match_native, merge_rows, millis, model_label, native_agent, plan_items, running_native, task_agent,
    task_tree, usd_without_grouping, with_agent, with_model, with_no_models,
};
use crate::host::store::Message;

fn task(id: &str, parent: &str) -> Task {
    Task { id: id.into(), parent_id: parent.into(), ..Task::default() }
}

fn native(id: &str, actor: &str, state: &str) -> NativeAgent {
    NativeAgent { id: id.into(), actor_id: actor.into(), state: state.into(), ..NativeAgent::default() }
}

fn rows(rows: &[(Vec<Guide>, Member)]) -> Vec<String> {
    rows.iter()
        .map(|(guides, member)| {
            let guides: Vec<String> = guides.iter().map(|guide| format!("{guide:?}").to_lowercase()).collect();
            format!("{}:{}", member.label(), guides.join(","))
        })
        .collect()
}

#[test]
fn board_groups_live_members_in_tree_and_sorts_finished_members_by_latest_update() {
    let at = |minute: u32| format!("2026-01-01T00:{minute:02}:00.000Z");
    let item = |id: &str, state: &str, minute, parent: &str| Task {
        state: state.into(),
        updated_at: at(minute),
        ..task(id, parent)
    };
    let sub = |id: &str, state: &str, minute| NativeAgent {
        updated_at: millis(&at(minute)).unwrap(),
        ..native(id, "principal", state)
    };
    let tasks = [
        item("done", "completed", 1, "principal"),
        item("run", "running", 2, "principal"),
        item("child", "queued", 3, "done"),
        item("ask", "waiting", 4, "principal"),
        item("bad", "failed", 9, "principal"),
        item("lost", "unknown", 5, "principal"),
    ];
    let natives = [sub("n-run", "running", 6), sub("n-done", "completed", 7)];
    let (tree, finished) = board(&tasks, &natives);
    assert_eq!(tree.iter().map(|(_, m)| m.label()).collect::<Vec<_>>(), ["*n-run", "run", "child", "ask"]);
    assert_eq!(finished.iter().map(Member::label).collect::<Vec<_>>(), ["bad", "*n-done", "lost", "done"]);
}

#[test]
fn agent_cards_derive_status_timing_usage_and_current_step_from_tasks_and_native_agents() {
    let base = Task {
        id: "t1".into(),
        engine: "codex".into(),
        model: Some("gpt-5.5-codex".into()),
        effort: Some("high".into()),
        prompt: "\nFix the totals\nand more".into(),
        editing: true,
        created_at: "2026-01-01T00:00:00.000Z".into(),
        updated_at: "2026-01-01T00:01:35.000Z".into(),
        change_set: Some(super::ChangeSet { status: "pending".into(), ..Default::default() }),
        ..Task::default()
    };
    let state = |state: &str| Task { state: state.into(), ..base.clone() };
    let step = ToolStep {
        title: "Bash".into(),
        kind: Some("run".into()),
        target: Some("bun test".into()),
        state: "running".into(),
        detail: None,
    };
    let usage = Usage { input_tokens: 1200, output_tokens: 300, cost_usd: Some(0.4) };
    let running = task_agent(&state("running"), Some(step.clone()), Some(usage));
    assert_eq!(
        running,
        AgentView {
            role: Role::Task,
            id: "t1".into(),
            name: agent_name("t1", None),
            task_id: Some("t1".into()),
            engine: "codex".into(),
            model: Some("gpt-5.5-codex".into()),
            effort: Some("high".into()),
            title: "Fix the totals".into(),
            state: "running".into(),
            step: Some(step.clone()),
            since: millis(&base.created_at),
            tokens: 1500,
            cost_usd: Some(0.4),
            editing: true,
            ..AgentView::default()
        }
    );
    assert_eq!(task_agent(&Task { effort: None, ..state("running") }, None, None).effort, None);
    assert_eq!(task_agent(&Task { model: None, ..state("queued") }, None, None).effort.as_deref(), Some("high"));
    assert_eq!(model_label(Some("Opus 5.5"), Some("high")).as_deref(), Some("Opus 5.5 · high"));
    assert_eq!(model_label(Some("Opus 5.5"), None).as_deref(), Some("Opus 5.5"));
    assert_eq!(model_label(None, Some("medium")).as_deref(), Some("medium"));
    assert_eq!(model_label(None, None), None);
    assert_eq!(task_agent(&state("queued"), None, None).since, None);
    let done = task_agent(&state("completed"), Some(step), None);
    assert_eq!((done.took, done.changes.as_deref()), (Some(95_000), Some("pending")));
    assert_eq!((done.step, done.since), (None, None));
    let mut applied = state("completed");
    applied.change_set.as_mut().unwrap().status = "applied".into();
    assert_eq!(task_agent(&applied, None, None).changes, None);

    let sub = NativeAgent {
        id: "native-1".into(),
        engine: "claude".into(),
        name: Some("Lia".into()),
        title: "Map".into(),
        started_at: 1000,
        updated_at: 4000,
        ..NativeAgent::default()
    };
    let live = native_agent(&NativeAgent { state: "running".into(), detail: Some("Read src/a.ts".into()), ..sub.clone() });
    assert_eq!((live.role, live.name.as_str(), live.since), (Role::Native, "Lia", Some(1000)));
    assert_eq!(live.step.unwrap().title, "Read src/a.ts");
    let failed = native_agent(&NativeAgent { state: "failed".into(), detail: Some("exit 1".into()), ..sub });
    assert_eq!((failed.step, failed.error.as_deref(), failed.took), (None, Some("exit 1"), Some(3000)));
}

#[test]
fn consecutive_delegation_steps_share_a_run_with_one_leading_item() {
    let kinds = ["read", "delegate", "delegate", "delegate", "run", "delegate"];
    assert_eq!(
        (0..kinds.len()).map(|index| delegate_run(&kinds, index)).collect::<Vec<_>>(),
        [None, Some((3, true)), Some((3, false)), Some((3, false)), None, None]
    );
}

#[test]
fn delegation_step_matches_the_latest_native_agent_by_exact_title() {
    let named = |id: &str, title: &str| NativeAgent { id: id.into(), title: title.into(), ..NativeAgent::default() };
    let agents = [named("a", "Map the adapters"), named("b", "Map the adapters")];
    assert_eq!(match_native("Map the adapters", &agents).unwrap().id, "b");
    assert!(match_native("Map", &agents).is_none());
    assert!(match_native("", &[named("c", "")]).is_none());
}

#[test]
fn a_plan_is_a_checklist_only_when_every_line_is_an_item() {
    assert_eq!(
        plan_items("completed: Read totals.ts\ninProgress: Add the ceiling\n\npending: Review").unwrap(),
        [
            (Mark::Done, "Read totals.ts".to_owned()),
            (Mark::Doing, "Add the ceiling".to_owned()),
            (Mark::Todo, "Review".to_owned()),
        ]
    );
    let marks = plan_items("- [x] One\n* [ ] Two\n3. [X] Three\nin_progress: Four").unwrap();
    assert_eq!(marks.iter().map(|item| item.0).collect::<Vec<_>>(), [Mark::Done, Mark::Todo, Mark::Done, Mark::Doing]);
    for prose in ["1. Limit the discount\n2. Compute shipping", "Plan:\n- [x] One", "note: not a status", "  \n"] {
        assert_eq!(plan_items(prose), None, "{prose}");
    }
}

#[test]
fn task_tree_nests_children_and_places_missing_parent_tasks_at_root() {
    let tasks = [task("a", "principal"), task("b", "a"), task("c", "a"), task("d", "gone"), task("e", "b")];
    let tasks: Vec<&Task> = tasks.iter().collect();
    assert_eq!(
        rows(&task_tree(&tasks, &[])),
        ["a:tee", "b:line,tee", "e:line,line,elbow", "c:line,elbow", "d:elbow"]
    );
}

#[test]
fn task_tree_places_native_agents_before_their_owners_child_tasks() {
    let agents = [
        native("n1", "principal:1", "running"),
        native("n2", "a", "running"),
        native("n3", "b", "completed"),
        native("n4", "principal:0", "cancelled"),
    ];
    let tasks = [task("a", "principal:1"), task("b", "a")];
    assert_eq!(
        rows(&task_tree(&tasks.iter().collect::<Vec<_>>(), &agents.iter().collect::<Vec<_>>())),
        ["*n1:tee", "*n4:tee", "a:elbow", "*n2:blank,tee", "b:blank,elbow", "*n3:blank,blank,elbow"]
    );
    assert_eq!(running_native(&agents), 2);
}

#[test]
fn plugin_connection_reports_the_first_unmet_requirement() {
    let plugin = |connected, probe: Option<(bool, Option<bool>)>| Plugin {
        connected,
        probe: probe.map(|(available, authenticated)| Probe { available, authenticated }),
        ..Plugin::default()
    };
    assert_eq!(connection(None), Connection::Checking);
    assert_eq!(connection(Some(&plugin(true, None))), Connection::Checking);
    assert_eq!(connection(Some(&plugin(true, Some((false, None))))), Connection::Missing);
    assert_eq!(connection(Some(&plugin(false, Some((true, None))))), Connection::Off);
    assert_eq!(connection(Some(&plugin(true, Some((true, Some(false)))))), Connection::Login);
    assert_eq!(connection(Some(&plugin(true, Some((true, None))))), Connection::Connected);
}

fn message(value: Value) -> Message {
    let mut row = json!({"id": 1, "conversationId": "fixture", "role": "tool", "recordedAt": "t", "text": "unchanged",
        "actorId": "principal", "engine": "claude", "sender": {"id": "bento", "name": "Bento", "engine": "codex"}});
    for (key, value) in value.as_object().unwrap() {
        row[key] = value.clone();
    }
    serde_json::from_value(row).unwrap()
}

#[test]
fn merge_rows_keeps_unchanged_rows_and_the_list_itself() {
    let row = |id, text: &str| message(json!({"id": id, "text": text}));
    let old = [Arc::new(row(1, "a")), Arc::new(row(2, "b"))];
    assert!(merge_rows(&old, vec![row(1, "a"), row(2, "b")]).is_none());
    let next = merge_rows(&old, vec![row(1, "a"), row(2, "b!"), row(3, "c")]).unwrap();
    assert!(Arc::ptr_eq(&next[0], &old[0]));
    assert!(!Arc::ptr_eq(&next[1], &old[1]));
    assert_eq!(next.len(), 3);
}

#[test]
fn polling_replaces_a_row_when_its_author_or_destination_changes() {
    let old = [Arc::new(message(json!({})))];
    assert!(merge_rows(&old, vec![message(json!({}))]).is_none());
    let sender = |key: &str, value: &str| {
        let mut sender = json!({"id": "bento", "name": "Bento", "engine": "codex"});
        sender[key] = json!(value);
        json!({"sender": sender})
    };
    for change in [
        json!({"sender": null}),
        sender("model", "new-model"),
        sender("effort", "high"),
        sender("name", "Lia"),
        sender("id", "lia"),
        sender("engine", "claude"),
        json!({"actorId": "other-recipient"}),
        json!({"engine": "codex"}),
        json!({"role": "system"}),
    ] {
        assert!(merge_rows(&old, vec![message(change.clone())]).is_some(), "{change}");
    }
}

#[test]
fn agent_names_survive_task_and_native_views() {
    let legacy = Task { id: "legacy-id".into(), state: "completed".into(), ..Task::default() };
    assert_eq!(task_agent(&Task { name: Some("Bento".into()), ..legacy.clone() }, None, None).name, "Bento");
    let fallback = agent_name("legacy-id", None);
    assert_eq!(task_agent(&legacy, None, None).name, fallback);
    let sub = NativeAgent { id: "legacy-id".into(), ..NativeAgent::default() };
    assert_eq!(native_agent(&sub).name, fallback);
    assert_eq!(native_agent(&NativeAgent { name: Some("Lia".into()), ..sub }).name, "Lia");
    assert_eq!(agent_name("7c1e-impl", None), "Tina");
}

#[test]
fn availability_edits_keep_the_last_one_on_and_the_catalogue_order() {
    let catalogue = crate::design::agents::Agents::read(&json!([
        {"id": "codex"}, {"id": "claude"}, {"id": "new-agent"},
    ]));
    let others = ["codex", "new-agent"];
    assert_eq!(with_agent(&json!({}), "claude", false, &catalogue), json!({"agents": others}));
    assert_eq!(with_agent(&json!({"agents": others}), "claude", true, &catalogue), json!({}));
    assert_eq!(with_agent(&json!({"agents": ["codex"]}), "codex", false, &catalogue), json!({"agents": ["codex"]}));
    let shown: Vec<String> = ["opus", "sonnet", "haiku"].map(str::to_owned).into();
    let edit = |value: &Value, id, on| with_model(value, ModelChange { engine: "claude", shown: &shown, id, on });
    let narrowed = edit(&json!({}), None, false);
    assert_eq!(narrowed, json!({"models": {"claude": shown}}));
    let two = edit(&edit(&narrowed, Some("opus"), false), Some("opus"), true);
    assert_eq!(two["models"]["claude"], json!(shown));
    let one = edit(&edit(&narrowed, Some("sonnet"), false), Some("haiku"), false);
    assert_eq!(one, json!({"models": {"claude": ["opus"]}}));
    assert_eq!(edit(&one, Some("opus"), false), one);
    let both = json!({"agents": ["claude"], "models": {"claude": ["opus"]}});
    assert_eq!(edit(&both, None, true), json!({"agents": ["claude"]}));
}

#[test]
fn picking_a_model_after_clearing_them_all_keeps_only_that_model() {
    let shown: Vec<String> = ["opus", "sonnet", "haiku"].map(str::to_owned).into();
    let workspace = json!({"agents": ["claude"], "models": {"codex": ["sol"]}});
    let picked = with_model(
        &with_no_models(&workspace, "claude"),
        ModelChange { engine: "claude", shown: &shown, id: Some("sonnet"), on: true },
    );
    assert_eq!(picked, json!({"agents": ["claude"], "models": {"codex": ["sol"], "claude": ["sonnet"]}}));
    let from_nothing = with_model(
        &with_no_models(&json!({}), "claude"),
        ModelChange { engine: "claude", shown: &shown, id: Some("haiku"), on: true },
    );
    assert_eq!(from_nothing, json!({"models": {"claude": ["haiku"]}}));
}

#[test]
fn latest_review_picks_the_newest_of_a_delivery_and_local_ones_by_folder() {
    let review = |id: &str, review_target: &str, root: &str, created: &str| -> Task {
        serde_json::from_value(json!({
            "id": id, "rootId": root, "createdAt": created,
            "review": { "reviewTarget": review_target, "findings": [] },
            "changeSet": { "worktreeFinishLog": "test output", "didWorktreeFinishFail": false },
        })).unwrap()
    };
    let tasks = [
        review("old", "t1", "r1", "2026-01-01"),
        review("new", "t1", "r1", "2026-01-02"),
        review("l1", "local", "r1", "2026-01-03"),
        review("l2", "local", "r2", "2026-01-04"),
        Task { id: "t1".into(), root_id: "r1".into(), created_at: "2026-01-05".into(), ..Task::default() },
    ];
    let change_set = tasks[0].change_set.as_ref().unwrap();
    assert_eq!(change_set.worktree_finish_log.as_deref(), Some("test output"));
    assert_eq!(change_set.did_worktree_finish_fail, Some(false));
    assert_eq!(latest_review(&tasks, "t1", None).unwrap().id, "new");
    assert_eq!(latest_review(&tasks, "local", Some("r1")).unwrap().id, "l1");
    assert!(latest_review(&tasks, "local", Some("r3")).is_none());
}

#[test]
fn comparisons_group_by_task_group_and_offer_a_choice_until_one_wins() {
    let entry = |id: &str, group: &str, created: &str, status: &str| Task {
        id: id.into(),
        group: Some(group.into()),
        created_at: created.into(),
        updated_at: created.into(),
        prompt: format!("do {group}"),
        state: "completed".into(),
        result: Some("Done.\n- `bun test` → 3 pass".into()),
        change_set: Some(super::ChangeSet {
            status: status.into(),
            files_changed: Some(1),
            lines_added: Some(1),
            lines_removed: Some(1),
            ..Default::default()
        }),
        ..Task::default()
    };
    let mut tasks = vec![entry("b", "g1", "2026-01-02", "pending"), entry("a", "g1", "2026-01-01", "pending"), entry("c", "g2", "2026-01-03", "applied")];
    let groups = group_comparisons(&tasks, &json!({"usage": {"a": {"inputTokens": 2, "outputTokens": 3}}}));
    assert_eq!(groups.iter().map(|g| g.prompt.as_str()).collect::<Vec<_>>(), ["do g2", "do g1"]);
    let first = &groups[1].participants[0];
    assert_eq!((first.task.id.as_str(), first.tokens, first.files, first.added, first.removed), ("a", 5, 1, 1, 1));
    assert_eq!(first.test_report.as_deref(), Some("`bun test` → 3 pass"));
    assert!(first.can_choose && !groups[0].participants[0].can_choose);
    tasks[0].change_set.as_mut().unwrap().status = "applied".into();
    assert!(group_comparisons(&tasks, &Value::Null)[1].participants.iter().all(|p| !p.can_choose));
}

#[test]
fn usage_numbers_follow_the_webview_locale_and_units() {
    assert_eq!([duration(42_000), duration(65_000), duration(3_720_000)], ["42s", "1min 5s", "1h 2min"]);
    assert_eq!([compact_through_millions(54_330, "en"), compact_through_millions(48_200, "pt"), compact_through_millions(999, "en")], ["54.3K", "48,2 mil", "999"]);
    assert_eq!([usd_without_grouping(0.94, "en"), usd_without_grouping(1.5, "pt")], ["$0.94", "US$ 1,50"]);
    assert_eq!([bytes(512, "en"), bytes(1_500_000, "pt")], ["512 byte", "1,5 MB"]);
}

#[test]
fn a_finished_task_keeps_its_run_time_after_later_updates() {
    let finished = Task {
        state: "completed".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        started_at: Some("2026-01-01T00:00:01.000Z".into()),
        completed_at: Some("2026-01-01T00:00:03.000Z".into()),
        updated_at: "2026-01-01T00:05:00.000Z".into(),
        ..task("chosen", "principal")
    };
    assert_eq!(task_agent(&finished, None, None).took, Some(2000));
}

#[test]
fn a_live_task_counts_from_its_start_like_a_finished_one() {
    let started = Task {
        state: "running".into(),
        created_at: "2026-01-01T00:00:00.000Z".into(),
        started_at: Some("2026-01-01T00:05:00.000Z".into()),
        ..task("t1", "principal")
    };
    assert_eq!(task_agent(&started, None, None).since, millis("2026-01-01T00:05:00.000Z"));
    let legacy = Task { started_at: None, ..started };
    assert_eq!(task_agent(&legacy, None, None).since, millis("2026-01-01T00:00:00.000Z"));
}
