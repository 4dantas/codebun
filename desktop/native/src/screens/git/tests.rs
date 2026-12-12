use gpui_kit::component::diff::{DiffFile, DiffFileStatus, DiffMode, DiffSide};
use gpui_kit::{App, AppContext as _, Context, Window, WindowOptions, platform};
use serde_json::json;

use super::repository::{Change, ConflictTarget, Status, ai_session_state, initial_selection, follow_selection, hunk_button_position, latest_local_review, parse_nullable};
use super::translations::translate;
use super::views::commit_button_label;
use super::{DiffView, FormFields, GitView, RepositoryState, workspace_scope, request_target};
use crate::host::bridge::Bridge;
use crate::host::model::Model;
use crate::design::theme::Theme;

const PATCH: &str = "diff --git a/src/cart/totals.ts b/src/cart/totals.ts\nindex 1234567..abcdef0 100644\n--- a/src/cart/totals.ts\n+++ b/src/cart/totals.ts\n@@ -1,4 +1,4 @@\n export function total(price: number, quantity: number) {\n-  const amount = price * quantity;\n+  const amount = Math.round(price * quantity * 100) / 100;\n   return amount;\n }\n";

fn check_git_view(check: impl FnOnce(&mut GitView, &mut Window, &mut Context<GitView>) + 'static) {
    let (send, receive) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        let assertion = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(json!({}), Vec::new(), std::time::Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let git = cx.new(|cx| GitView::new(model, window, cx));
                git.update(cx, |view, cx| check(view, window, cx));
                git
            }).unwrap();
        }));
        send.send(assertion).unwrap();
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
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
    Change { path: path.into(), index: index.into(), worktree: worktree.into(), conflict: false }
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
fn file_names_keep_the_directory_separate() {
    let nested = change("src/módulos/git/views.rs", "M", " ");
    let top_level = change("README.md", "?", "?");
    assert_eq!(nested.file_name_and_directory(), ("views.rs", Some("src/módulos/git")));
    assert_eq!(top_level.file_name_and_directory(), ("README.md", None));
}

#[test]
fn commit_label_includes_only_a_nonzero_staged_count() {
    for is_portuguese in [true, false] {
        assert_eq!(commit_button_label(0, is_portuguese), "Commit");
        assert_eq!(commit_button_label(3, is_portuguese), "Commit · 3");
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
    assert_eq!(translate(false, "stageFile").replace("{path}", "a"), "Stage a");
    assert_eq!(translate(true, "commit"), "Commit");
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
                assert_form_placeholders(&view.fields, false, cx);
                view.fields.commit_message.update(cx, |field, cx| field.set_value("Draft commit", window, cx));
                view.fields.branch_name.update(cx, |field, cx| field.set_value("draft-branch", window, cx));
                model.update(cx, |model, _| model.store.snapshot["locale"] = "pt".into());
                view.apply_snapshot(window, cx);
                assert_form_placeholders(&view.fields, true, cx);
                assert_eq!(view.fields.commit_message.read(cx).value().as_ref(), "Draft commit");
                assert_eq!(view.fields.branch_name.read(cx).value().as_ref(), "draft-branch");
            });
            git
        }).unwrap();
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

fn assert_form_placeholders(fields: &FormFields, is_portuguese: bool, cx: &App) {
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
        assert_eq!(presentation.placeholder().as_ref(), translate(is_portuguese, key), "{key}");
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
