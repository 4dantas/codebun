use crate::design::WindowScope;
use gpui_kit::component::diff::{DiffFile, DiffFileStatus, DiffMode, DiffSide};
use gpui_kit::{App, AppContext as _, Context, Window, WindowOptions, platform};
use serde_json::json;

use super::repository::{self, Change, ConflictTarget, RawLineKind, Status, raw_diff_line_kinds, ai_session_state, initial_selection, follow_selection, hunk_button_position, latest_local_review, parse_nullable};
use super::translations::translate;
use super::views::commit_button_label;
use super::{DiffView, Folder, FollowUp, FormFields, GitView, RepositoryState, Tab, workspace_scope, request_target};
use crate::host::bridge::Bridge;
use crate::host::model::Model;
use crate::design::theme::Theme;

const PATCH: &str = "diff --git a/src/cart/totals.ts b/src/cart/totals.ts\nindex 1234567..abcdef0 100644\n--- a/src/cart/totals.ts\n+++ b/src/cart/totals.ts\n@@ -1,4 +1,4 @@\n export function total(price: number, quantity: number) {\n-  const amount = price * quantity;\n+  const amount = Math.round(price * quantity * 100) / 100;\n   return amount;\n }\n";

type ViewStep = Box<dyn FnOnce(&mut GitView, &mut Window, &mut Context<GitView>)>;

fn check_git_view(check: impl FnOnce(&mut GitView, &mut Window, &mut Context<GitView>) + 'static) {
    check_answered_git_view(json!({}), Box::new(check), Box::new(|_, _, _| {}));
}

fn check_answered_git_view(answers: serde_json::Value, act: ViewStep, verify: ViewStep) {
    let (send, receive) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        let assertion = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(json!({"answers": answers}), Vec::new(), std::time::Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let mut git = None;
            let (handle, _) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let view = cx.new(|cx| GitView::new(model, window, cx));
                git = Some(view.clone());
                cx.new(|cx| gpui_kit::component::Root::new(view, window, cx))
            }).unwrap();
            let git = git.unwrap();
            handle.update(cx, |_, window, cx| git.update(cx, |view, cx| act(view, window, cx))).unwrap();
            (handle, git)
        }));
        cx.spawn(async move |cx| {
            let assertion = match assertion {
                Ok((handle, git)) => {
                    cx.background_executor().timer(std::time::Duration::from_millis(50)).await;
                    cx.update(|cx| std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        handle.update(cx, |_, window, cx| git.update(cx, |view, cx| verify(view, window, cx))).unwrap();
                    })))
                }
                Err(panic) => Err(panic),
            };
            send.send(assertion).unwrap();
            cx.update(|cx| cx.quit());
        }).detach();
    });
    if let Err(panic) = receive.recv().unwrap() {
        std::panic::resume_unwind(panic);
    }
}

#[test]
fn switching_diff_layout_keeps_the_comment_editor_and_diff_entities() {
    check_git_view(|view, _, cx| {
        view.split = false;
        view.repository.diff = Some(DiffView::new(PATCH, false, &view.model, cx));
        let diff = view.repository.diff.as_ref().unwrap();
        let state = diff.state.as_ref().unwrap().clone();
        let comments = diff.line_comments.as_ref().unwrap().clone();
        for (is_split, mode) in [(true, DiffMode::Split), (false, DiffMode::Unified)] {
            view.set_split(is_split, cx);
            let diff = view.repository.diff.as_ref().unwrap();
            assert_eq!(diff.line_comments.as_ref().unwrap().entity_id(), comments.entity_id());
            assert_eq!(diff.state.as_ref().unwrap().entity_id(), state.entity_id());
            assert_eq!(state.read(cx).mode(), mode);
        }
    });
}

#[test]
fn layout_options_require_a_renderable_diff() {
    check_git_view(|view, _, cx| {
        let combined = "diff --cc file.txt\nindex aaa,bbb..ccc\n--- a/file.txt\n+++ b/file.txt\n@@@ -1,1 -1,1 +1,1 @@@\n++both\n";
        let raw = DiffView::new(combined, false, &view.model, cx);
        let rendered = DiffView::new(PATCH, false, &view.model, cx);
        for (place, diff) in [("changes", Some(&raw)), ("compare", Some(&raw)), ("changes", None)] {
            assert!(view.diff_layout_toggle(diff, place, &cx.entity().downgrade(), Theme::global(cx)).is_none());
        }
        assert!(view.diff_layout_toggle(Some(&rendered), "changes", &cx.entity().downgrade(), Theme::global(cx)).is_some());
    });
}

#[test]
fn staged_files_and_a_message_do_not_enable_commit_during_a_conflict() {
    check_git_view(|view, window, cx| {
        let staged = change("staged.rs", "M", " ");
        let conflict = Change { conflict: true, ..change("merge.rs", "U", "U") };
        view.repository.status = Some(Status { changes: vec![staged, conflict], ..Status::default() });
        view.fields.commit_message.update(cx, |field, cx| field.set_value("Commit staged file", window, cx));
        assert!(!view.can_commit(cx));
        view.commit(window, cx);
        assert!(view.repository.request_task.is_none());
        view.repository.status.as_mut().unwrap().changes.pop();
        assert!(view.can_commit(cx));
    });
}

fn change(path: &str, index: &str, worktree: &str) -> Change {
    Change { path: path.into(), index: index.into(), worktree: worktree.into(), ..Change::default() }
}

#[test]
fn hunk_button_anchors_on_modified_lines_or_original_lines_for_deletions() {
    let files = DiffFile::parse(PATCH).unwrap();
    assert_eq!(files.len(), 1);
    assert_eq!(files[0].path().as_ref(), "src/cart/totals.ts");
    assert_eq!(files[0].status(), DiffFileStatus::Modified);
    assert_eq!((files[0].additions(), files[0].deletions()), (1, 1));
    let modified_position = hunk_button_position(&files[0], PATCH).unwrap();
    assert_eq!((modified_position.side(), modified_position.line()), (DiffSide::Modified, 1));
    let deletion_position = hunk_button_position(&files[0], "@@ -7,2 +0,0 @@\n-a\n-b\n").unwrap();
    assert_eq!((deletion_position.side(), deletion_position.line()), (DiffSide::Original, 7));
}

#[test]
fn status_groups_staged_and_unstaged_files() {
    let status: Status = serde_json::from_value(json!({"root": "/w", "branch": "main", "hasGitHubCli": true, "changes": [
        {"path": "a", "index": "M", "worktree": "M", "conflict": false},
        {"path": "b", "index": "?", "worktree": "?", "conflict": false},
        {"path": "c", "index": "A", "worktree": " ", "conflict": false},
        {"path": "conflicted", "index": "U", "worktree": "U", "conflict": true},
    ]}))
    .unwrap();
    let paths_in_group = |staged| status.changes.iter().filter(|change| change.belongs_to_group(staged)).map(|change| change.path.as_str()).collect::<Vec<_>>();
    assert_eq!(paths_in_group(true), ["a", "c"]);
    assert_eq!(paths_in_group(false), ["a", "b", "conflicted"]);
    assert_eq!(status.staged_count(), 2);
}

#[test]
fn a_status_built_from_the_host_contract_shows_the_pull_requests_tab() {
    let contract = include_str!("../../../../src/features/git/shared.ts");
    let declared = contract.split_once("export interface Status {").unwrap().1.split_once('}').unwrap().0;
    let sample = |kind: &str| match kind {
        "boolean" => json!(true),
        "string" => json!("main"),
        "Change[]" => json!([]),
        _ => json!(null),
    };
    let answer: serde_json::Map<String, serde_json::Value> = declared
        .lines()
        .filter_map(|line| line.trim().trim_end_matches(';').split_once(": "))
        .map(|(field, kind)| (field.trim_end_matches('?').to_owned(), sample(kind)))
        .collect();
    let status: Status = serde_json::from_value(answer.into()).unwrap();
    assert!(GitView::visible_tabs(Some(&status)).iter().any(|(tab, ..)| *tab == Tab::Prs));
    assert!(!GitView::visible_tabs(Some(&Status::default())).iter().any(|(tab, ..)| *tab == Tab::Prs));
}

#[test]
fn amending_borrows_the_last_message_and_gives_the_draft_back() {
    check_git_view(|view, window, cx| {
        view.toggle_amend(window, cx);
        view.apply_head_message("Last subject", window, cx);
        assert_eq!(view.commit_message_text(cx), "Last subject");
        assert_eq!(commit_button_label(0, view.repository.is_amending, "pt"), "Emendar");
        view.toggle_amend(window, cx);
        assert_eq!(view.commit_message_text(cx), "");
        view.set_commit_message("Typed first", window, cx);
        view.toggle_amend(window, cx);
        view.apply_head_message("Last subject", window, cx);
        view.toggle_amend(window, cx);
        assert_eq!(view.commit_message_text(cx), "Typed first");
    });
}

#[test]
fn a_moved_head_leaves_amend_and_drops_the_untouched_message() {
    for (typed_over, kept) in [(None, ""), (Some("Edited"), "Edited")] {
        let answers = json!({"plugin:git.status": {"root": "/w", "head": "b"}});
        check_answered_git_view(
            answers,
            Box::new(move |view, window, cx| {
                view.repository.status = Some(Status { head: Some("a".into()), ..Status::default() });
                view.toggle_amend(window, cx);
                view.apply_head_message("Message of a", window, cx);
                if let Some(typed) = typed_over {
                    view.set_commit_message(typed, window, cx);
                }
                view.refresh_status(window, cx);
            }),
            Box::new(move |view, _, cx| {
                assert!(!view.repository.is_amending);
                assert_eq!(view.commit_message_text(cx), kept);
            }),
        );
    }
}

#[test]
fn an_edited_amend_message_survives_switching_repositories() {
    check_git_view(|view, window, cx| {
        let folder = |id: &str| Folder { id: id.into(), name: id.to_owned().into(), path: format!("/{id}").into(), available: true };
        view.scope.folders = vec![folder("first"), folder("second")];
        view.root = "first".into();
        view.reload_from_scratch(window, cx);
        view.toggle_amend(window, cx);
        view.apply_head_message("Last subject", window, cx);
        view.set_commit_message("Last subject, reworded", window, cx);
        for root in ["second", "first"] {
            view.root = root.into();
            view.reload_from_scratch(window, cx);
        }
        assert_eq!(view.commit_message_text(cx), "Last subject, reworded");
    });
}

#[test]
fn a_tab_change_keeps_the_warning_and_the_follow_up_of_a_running_operation() {
    let answers = json!({"plugin:git.stash": {"warning": "Conflicts"}, "plugin:git.commit": ""});
    for (name, after) in [("stash", FollowUp::ShowOutput), ("commit", FollowUp::ClearCommitFields)] {
        let is_commit = name == "commit";
        check_answered_git_view(
            answers.clone(),
            Box::new(move |view, window, cx| {
                view.set_commit_message("Committed", window, cx);
                view.run_exclusive_request(name, json!({}), after, WindowScope { window, cx });
                view.set_tab(Tab::History, window, cx);
            }),
            Box::new(move |view, _, cx| {
                assert!(!view.repository.has_completed);
                if is_commit {
                    assert_eq!(view.commit_message_text(cx), "");
                } else {
                    assert_eq!(view.repository.warning.as_ref(), "Conflicts");
                }
            }),
        );
    }
}

#[test]
fn checks_that_arrive_after_leaving_the_tab_are_dropped() {
    check_answered_git_view(
        json!({"plugin:git.checks": [{"name": "build", "state": "FAILURE", "link": ""}]}),
        Box::new(|view, window, cx| {
            view.run_exclusive_request("checks", json!({"number": 3}), FollowUp::ShowChecks(3), WindowScope { window, cx });
            view.set_tab(Tab::History, window, cx);
        }),
        Box::new(|view, _, _| assert!(view.repository.checks.is_none())),
    );
}

#[test]
fn leaving_amend_cancels_a_message_still_being_written() {
    check_git_view(|view, window, cx| {
        view.toggle_amend(window, cx);
        view.repository.commit_message_task = Some(cx.spawn_in(window, async |_, _| {}));
        view.leave_amend(window, cx);
        assert!(view.repository.commit_message_task.is_none());
    });
}

#[test]
fn continuing_an_operation_keeps_the_typed_message() {
    check_answered_git_view(
        json!({"plugin:git.operation": ""}),
        Box::new(|view, window, cx| {
            view.set_commit_message("Typed during the merge", window, cx);
            view.continue_operation(repository::Operation::Merge, window, cx);
        }),
        Box::new(|view, _, cx| {
            assert!(view.repository.has_completed);
            assert_eq!(view.commit_message_text(cx), "Typed during the merge");
        }),
    );
}

#[test]
fn binary_files_stay_out_of_the_text_diff_of_a_mixed_comparison() {
    check_git_view(|view, _, cx| {
        let mixed = format!("{PATCH}diff --git a/logo.png b/logo.png\nnew file mode 100644\nindex 0000000..1111111\nGIT binary patch\nliteral 1\nKcmZ\n\n");
        let diff = DiffView::new(&mixed, false, &view.model, cx);
        assert_eq!(diff.files.len(), 2);
        assert_eq!(diff.state.as_ref().unwrap().read(cx).files().len(), 1);
    });
}

#[test]
fn each_repository_keeps_its_own_commit_draft() {
    check_git_view(|view, window, cx| {
        let folder = |id: &str| Folder { id: id.into(), name: id.to_owned().into(), path: format!("/{id}").into(), available: true };
        view.scope.folders = vec![folder("first"), folder("second")];
        let switch_to = |view: &mut GitView, root: &str, window: &mut Window, cx: &mut Context<GitView>| {
            view.root = root.into();
            view.reload_from_scratch(window, cx);
        };
        switch_to(view, "first", window, cx);
        view.set_commit_message("About the first", window, cx);
        switch_to(view, "second", window, cx);
        assert_eq!(view.commit_message_text(cx), "");
        view.toggle_amend(window, cx);
        view.apply_head_message("Second HEAD", window, cx);
        switch_to(view, "first", window, cx);
        assert_eq!(view.commit_message_text(cx), "About the first");
        switch_to(view, "second", window, cx);
        assert_eq!(view.commit_message_text(cx), "");
    });
}

#[test]
fn generating_over_a_typed_message_waits_for_confirmation() {
    check_git_view(|view, window, cx| {
        view.repository.status = Some(Status { changes: vec![change("ready.rs", "M", " ")], ..Status::default() });
        view.set_commit_message("Typed by hand", window, cx);
        view.ask_to_generate_commit_message(window, cx);
        assert!(view.repository.commit_message_task.is_none());
        view.set_commit_message("", window, cx);
        view.ask_to_generate_commit_message(window, cx);
        assert!(view.repository.commit_message_task.is_some());
    });
}

#[test]
fn combined_diff_lines_are_coloured_by_their_marker_columns() {
    let patch = "diff --cc a\n--- a/a\n+++ b/a\n@@@ -1 -1 +1,3 @@@\n++<<<<<<< HEAD\n +ours\n- theirs\n  kept";
    let kinds: Vec<_> = raw_diff_line_kinds(patch).map(|(_, kind)| kind).collect();
    use RawLineKind::{Added, HunkHeader, Other, Removed};
    assert_eq!(kinds, [Other, Other, Other, HunkHeader, Added, Added, Removed, Other]);
}

#[test]
fn refreshing_reads_the_open_checks_again() {
    let answers = json!({"plugin:git.checks": [{"name": "build", "state": "FAILURE", "link": ""}]});
    check_answered_git_view(
        answers,
        Box::new(|view, window, cx| {
            view.repository.checks = Some((3, json!([])));
            view.refresh_everything(window, cx);
        }),
        Box::new(|view, _, _| assert_eq!(view.repository.checks.as_ref().unwrap().1[0]["state"], "FAILURE")),
    );
}

#[test]
fn a_finished_git_operation_reads_the_repository_counts_again() {
    let answers = json!({"plugin:git.repositories": [{"rootId": "r", "branch": "main", "changes": 1}]});
    check_answered_git_view(
        answers,
        Box::new(|view, window, cx| {
            view.repository_summaries = Vec::new();
            view.summaries_task = None;
            view.run_exclusive_request("commit", json!({}), FollowUp::ShowOutput, WindowScope { window, cx });
        }),
        Box::new(|view, _, _| assert_eq!(view.repository_summaries.first().and_then(|summary| summary.changes), Some(1))),
    );
}

#[test]
fn file_names_keep_the_directory_separate() {
    let nested = change("src/módulos/git/views.rs", "M", " ");
    let top_level = change("README.md", "?", "?");
    assert_eq!(nested.file_name_and_directory(), ("views.rs", Some("src/módulos/git")));
    assert_eq!(top_level.file_name_and_directory(), ("README.md", None));
}

#[test]
fn commit_label_includes_only_a_nonzero_staged_count() {
    for ui_locale in ["pt", "en"] {
        assert_eq!(commit_button_label(0, false, ui_locale), "Commit");
        assert_eq!(commit_button_label(3, false, ui_locale), "Commit · 3");
    }
}

#[test]
fn generation_requires_staged_changes_or_amend_and_an_idle_repository() {
    let conflict = Change { conflict: true, ..change("merge.rs", "U", "U") };
    let status = Status { changes: vec![change("draft.rs", " ", "M"), conflict], ..Status::default() };
    let mut repository = RepositoryState { status: Some(status), ..RepositoryState::default() };
    assert!(!repository.can_generate_commit_message());
    repository.is_amending = true;
    assert!(repository.can_generate_commit_message());
    repository.is_amending = false;
    repository.status.as_mut().unwrap().changes.push(change("ready.rs", "M", " "));
    assert!(repository.can_generate_commit_message());
    repository.is_busy = true;
    assert!(!repository.can_generate_commit_message());
}

#[test]
fn conflict_targets_match_only_the_requested_unmerged_files() {
    let conflict = Change { conflict: true, ..change("src/merge.rs", "U", "U") };
    assert!(ConflictTarget::All.matches(&conflict));
    assert!(ConflictTarget::File(conflict.path.clone()).matches(&conflict));
    assert!(!ConflictTarget::File("merge.rs".into()).matches(&conflict));
    assert!(!ConflictTarget::All.matches(&change("src/merge.rs", "M", " ")));
}

#[test]
fn selection_follows_a_file_between_staged_and_unstaged_groups() {
    let staged_only = change("c", "A", " ");
    assert_eq!(initial_selection(&[staged_only.clone(), change("a", " ", "M")]), Some(("a".into(), false)));
    assert_eq!(initial_selection(&[staged_only.clone()]), Some(("c".into(), true)));
    assert_eq!(follow_selection(&[staged_only.clone()], Some(("c".into(), false))), Some(("c".into(), true)));
    assert_eq!(follow_selection(&[change("c", " ", "M")], Some(("c".into(), true))), Some(("c".into(), false)));
    assert_eq!(follow_selection(&[staged_only], Some(("gone".into(), true))), None);
}

#[test]
fn snapshot_reports_ai_activity_and_sorts_latest_local_review_findings() {
    let snapshot = json!({"conversation": {"id": "x"}, "principal": {"busy": true}, "permissions": [],
        "background": [{"id": "b", "waiting": true}],
        "tasks": [
            {"id": "old", "rootId": "r", "createdAt": "1", "state": "completed", "review": {"reviewTarget": "local", "findings": []}},
            {"id": "new", "rootId": "r", "createdAt": "2", "state": "running", "review": {"reviewTarget": "local", "findings": [
                {"id": "1", "severity": "bug", "title": "t", "explanation": "e", "state": "fixed"},
                {"id": "2", "severity": "warning", "title": "t", "explanation": "e", "state": "open"}]}},
            {"id": "other", "rootId": "z", "createdAt": "3", "review": {"reviewTarget": "local"}},
        ]});
    assert_eq!(ai_session_state(&snapshot, Some("b")), "aiWaiting");
    assert_eq!(ai_session_state(&snapshot, Some("x")), "aiRunning");
    assert_eq!(ai_session_state(&snapshot, Some("gone")), "aiRequested");
    let review = latest_local_review(&snapshot, "r").unwrap();
    assert_eq!((review.id.as_str(), review.is_running()), ("new", true));
    assert_eq!(review.findings[0].id, "2");
}

#[test]
fn git_translations_support_path_substitution_and_portuguese_labels() {
    assert_eq!(translate("en", "stageFile").replace("{path}", "a"), "Stage a");
    assert_eq!(translate("pt", "commit"), "Commit");
}

#[test]
fn snapshot_locale_changes_all_form_placeholders_and_keeps_drafts() {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(json!({}), Vec::new(), std::time::Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        model.update(cx, |model, _| {
            model.store.snapshot = json!({"locale": "en", "conversation": {"workspace": {
                "id": "workspace", "activeRootId": "root", "folders": [{"id": "root", "path": "/repository"}]
            }}});
        });
        gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
            let git = cx.new(|cx| GitView::new(model.clone(), window, cx));
            git.update(cx, |view, cx| {
                assert_form_placeholders(&view.fields, "en", cx);
                view.fields.commit_message.update(cx, |field, cx| field.set_value("Draft commit", window, cx));
                view.fields.branch_name.update(cx, |field, cx| field.set_value("draft-branch", window, cx));
                model.update(cx, |model, _| model.store.snapshot["locale"] = "pt".into());
                view.apply_snapshot(window, cx);
                assert_form_placeholders(&view.fields, "pt", cx);
                assert_eq!(view.fields.commit_message.read(cx).value().as_ref(), "Draft commit");
                assert_eq!(view.fields.branch_name.read(cx).value().as_ref(), "draft-branch");
            });
            git
        }).unwrap();
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

fn assert_form_placeholders(fields: &FormFields, ui_locale: &'static str, cx: &App) {
    for (presentation, key) in [
        (fields.commit_message.read(cx).presentation(), "message"),
        (fields.branch_name.read(cx).presentation(), "branchName"),
        (fields.history_path.read(cx).presentation(), "file"),
        (fields.stash_message.read(cx).presentation(), "stashMessage"),
        (fields.pr_title.read(cx).presentation(), "prTitle"),
        (fields.pr_base.read(cx).presentation(), "prBase"),
        (fields.pr_body.read(cx).presentation(), "prBody"),
        (fields.ai_prompt.read(cx).presentation(), "aiPlaceholder"),
    ] {
        assert_eq!(presentation.placeholder().as_ref(), translate(ui_locale, key), "{key}");
    }
}

#[test]
fn confirmation_targets_match_only_the_original_workspace_and_repository() {
    let snapshot = |workspace: &str, path: &str| {
        workspace_scope(&json!({"conversation": {"workspace": {"id": workspace, "activeRootId": "r",
            "folders": [{"id": "r", "path": path}, {"id": "s", "path": "/s"}]}}}), "en")
    };
    let original_target = request_target(&snapshot("w", "/a"), "r");
    assert_eq!(original_target, request_target(&snapshot("w", "/a"), "r"));
    assert_ne!(original_target, request_target(&snapshot("v", "/a"), "r"));
    assert_ne!(original_target, request_target(&snapshot("w", "/b"), "r"));
    assert_ne!(original_target, request_target(&snapshot("w", "/a"), "s"));
}

#[test]
fn nullable_status_distinguishes_missing_and_malformed_responses() {
    assert!(matches!(parse_nullable::<Status>(json!(null)), Ok(None)));
    assert!(matches!(parse_nullable::<Status>(json!({"root": "/w"})), Ok(Some(status)) if status.root == "/w"));
    assert!(parse_nullable::<Status>(json!(3)).is_err());
}

#[test]
fn repository_operations_control_commit_availability() {
    let mut status = Status { operation: Some(repository::Operation::Merge), ..Status::default() };
    assert!(status.has_committable_changes(false));
    assert!(!status.has_committable_changes(true));
    status.operation = Some(repository::Operation::Rebase);
    status.changes.push(change("staged.txt", "M", " "));
    assert!(!status.has_committable_changes(false));
}

#[test]
fn directory_changes_keep_their_name_and_expose_applicable_actions() {
    let nested: Change = serde_json::from_value(json!({
        "path": "vendor/nested/", "index": "?", "worktree": "?", "conflict": false, "kind": "nestedRepository"
    })).unwrap();
    assert_eq!(nested.file_name_and_directory(), ("nested", Some("vendor")));
    assert!(!nested.can_stage());
    assert!(!nested.can_discard());
    let mut submodule = Change { kind: Some(repository::ChangeKind::Submodule), ..change("vendor/sub", " ", "M") };
    assert!(!submodule.can_stage());
    assert!(!submodule.can_discard());
    submodule.has_submodule_commit_change = true;
    assert!(submodule.can_stage());
}

#[test]
fn clearing_repository_feedback_keeps_the_mutation_busy() {
    let mut state = RepositoryState {
        is_busy: true,
        error: "Failed".into(),
        warning: "Warning".into(),
        progress: Some("failed".into()),
        has_completed: true,
        ..RepositoryState::default()
    };
    state.clear_feedback();
    assert!(state.is_busy);
    assert!(state.error.is_empty());
    assert!(state.warning.is_empty());
    assert!(state.progress.is_none());
    assert!(!state.has_completed);
    assert_eq!(state.feedback_revision, 1);
}
