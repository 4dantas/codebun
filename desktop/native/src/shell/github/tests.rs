use std::time::Duration;

use gpui_kit::component::WindowExt as _;
use gpui_kit::{AppContext as _, Context, Window, WindowOptions, open_window, platform};
use serde_json::{Value, json};

use super::accounts::{AuthorProblem, CommitAuthor, GitHubAccount, GitHubChoice, Permission, read_profiles};
use super::repository_scopes;
use super::settings::{GitHubSettings, ScopeKind};
use crate::design::theme::Theme;
use crate::host::bridge::Bridge;
use crate::host::model::Model;

fn snapshot() -> Value {
    json!({
        "conversation": {"workspace": {"id": "shop", "folders": [{"id": "root", "name": "storefront"}]}},
        "projectSpaces": {"currentId": "work", "spaces": [{"id": "default", "name": ""}, {"id": "work", "name": "Work"}]}
    })
}

fn check_settings(answers: Value, act: impl FnOnce(&mut GitHubSettings, &mut Window, &mut Context<GitHubSettings>) + 'static) {
    let (send, receive) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(json!({"answers": answers}), Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let mut opened = None;
        let (window, _) = open_window(WindowOptions::default(), cx, |window, cx| {
            let scopes = repository_scopes(&snapshot(), "root", "en");
            let settings = cx.new(|cx| GitHubSettings::new(model, scopes, window, cx));
            opened = Some(settings.clone());
            cx.new(|cx| gpui_kit::component::Root::new(settings, window, cx))
        }).unwrap();
        let settings = opened.unwrap();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(50)).await;
            let outcome = cx.update(|cx| std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                window.update(cx, |_, window, cx| settings.update(cx, |settings, cx| act(settings, window, cx))).unwrap();
            })));
            send.send(outcome).unwrap();
            cx.update(|cx| cx.quit());
        }).detach();
    });
    if let Err(panic) = receive.recv().unwrap() {
        std::panic::resume_unwind(panic);
    }
}

fn answers(space: Value, repository: Value) -> Value {
    json!({
        "githubSettings": {"accounts": ["personal", "work"], "choices": [space, repository]},
        "githubProfiles": [{"login": "personal", "name": "Person", "email": "person@example.org"}]
    })
}

fn account(login: &str) -> Value {
    json!({"mode": "account", "login": login, "https": true, "sessions": false, "shareToken": false})
}

#[test]
fn a_repository_dialog_offers_its_space_and_a_computer_session_does_not() {
    let scopes = repository_scopes(&snapshot(), "root", "en");
    assert_eq!(scopes.iter().map(|scope| scope.name.as_str()).collect::<Vec<_>>(), ["Work", "storefront"]);
    assert_eq!(scopes[0].request, json!({"spaceId": "work"}));
    assert_eq!(scopes[1].request, json!({"workspaceId": "shop", "rootId": "root"}));
    let mut machine = snapshot();
    machine["conversation"]["workspace"]["id"] = json!(Model::INDEPENDENT_WORKSPACE_ID);
    assert_eq!(repository_scopes(&machine, "root", "en").len(), 1);
}

#[test]
fn turning_sessions_off_withdraws_the_token() {
    let mut account = GitHubAccount::connected("work");
    account.set_permission(Permission::Sessions, true);
    account.set_permission(Permission::ShareToken, true);
    assert!(account.allows(Permission::ShareToken));
    account.set_permission(Permission::Sessions, false);
    account.set_permission(Permission::Sessions, true);
    assert!(!account.allows(Permission::ShareToken));
}

#[test]
fn commit_authors_need_a_name_and_a_plausible_email() {
    assert_eq!(CommitAuthor::from_fields(" ", ""), Ok(None));
    assert_eq!(CommitAuthor::from_fields(" Ana ", "ana@example.org"),
        Ok(Some(CommitAuthor { name: "Ana".into(), email: "ana@example.org".into() })));
    assert_eq!(CommitAuthor::from_fields("Ana", ""), Err(AuthorProblem::Incomplete));
    assert_eq!(CommitAuthor::from_fields("<Ana>", "ana@example.org"), Err(AuthorProblem::InvalidName));
    for email in ["ana", "@example.org", "ana@", "a na@example.org", "a@b@c"] {
        assert_eq!(CommitAuthor::from_fields("Ana", email), Err(AuthorProblem::InvalidEmail), "{email}");
    }
}

#[test]
fn choices_keep_the_format_the_host_saves() {
    for choice in [json!({"mode": "system"}), json!({"mode": "disabled"}), account("work")] {
        let parsed: GitHubChoice = serde_json::from_value(choice.clone()).unwrap();
        assert_eq!(serde_json::to_value(parsed).unwrap(), choice);
    }
}

#[test]
fn profiles_ignore_avatars_that_are_not_inline_images() {
    let profiles = read_profiles(&json!([
        {"login": "work", "name": "Work", "email": "work@example.org", "avatar": "https://example.org/a.png"},
        {"login": "broken"}
    ]));
    assert_eq!(profiles.len(), 1);
    assert!(profiles["work"].avatar.is_none());
}

#[test]
fn a_repository_follows_the_space_draft_until_it_gets_its_own_account() {
    check_settings(answers(account("work"), Value::Null), |settings, window, cx| {
        let login = |settings: &GitHubSettings| match settings.effective_choice().choice {
            GitHubChoice::Account(account) => account.login.clone(),
            other => panic!("expected an account, got {other:?}"),
        };
        assert!(settings.effective_choice().is_inherited);
        assert_eq!(login(settings), "work");
        settings.show_scope(ScopeKind::Space, cx);
        settings.select(Some(GitHubChoice::Account(GitHubAccount::connected("personal"))), window, cx);
        settings.show_scope(ScopeKind::Repository, cx);
        assert_eq!(login(settings), "personal");
        settings.select(Some(GitHubChoice::System), window, cx);
        assert!(!settings.effective_choice().is_inherited);
        assert_eq!(settings.effective_choice().choice, &GitHubChoice::System);
    });
}

#[test]
fn a_saved_account_stays_available_when_github_could_not_be_reached() {
    let account_missing_from = |problem: Value| {
        let mut replies = answers(account("offline"), Value::Null);
        replies["githubSettings"]["accounts"] = json!([]);
        replies["githubSettings"]["problem"] = problem;
        replies
    };
    check_settings(account_missing_from(json!("unreachable")), |settings, _, _| {
        assert!(!settings.is_unavailable(settings.effective_choice().choice));
    });
    check_settings(account_missing_from(Value::Null), |settings, _, _| {
        assert!(settings.is_unavailable(settings.effective_choice().choice));
    });
}

#[test]
fn picking_an_account_fills_the_author_and_saving_sends_only_what_changed() {
    check_settings(answers(account("work"), Value::Null), |settings, window, cx| {
        assert!(settings.changes(cx).unwrap().is_empty());
        settings.select(Some(GitHubChoice::Account(GitHubAccount::connected("personal"))), window, cx);
        let changes = settings.changes(cx).unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0]["scope"], json!({"workspaceId": "shop", "rootId": "root"}));
        assert_eq!(changes[0]["choice"]["author"], json!({"name": "Person", "email": "person@example.org"}));
        settings.toggle_author(&GitHubAccount::connected("personal"), window, cx);
        assert!(settings.changes(cx).unwrap()[0]["choice"].get("author").is_none());
        settings.select(None, window, cx);
        assert!(settings.changes(cx).unwrap().is_empty());
    });
}

#[test]
fn collapsing_account_details_preserves_edits_and_switching_accounts_closes_them() {
    check_settings(answers(account("work"), Value::Null), |settings, window, cx| {
        settings.show_scope(ScopeKind::Space, cx);
        assert!(!settings.is_account_expanded);
        settings.toggle_account_details(cx);
        assert!(settings.is_account_expanded);
        settings.set_permission(Permission::Https, false, cx);
        settings.drafts[0].name.update(cx, |field, cx| field.set_value("Ana", window, cx));
        settings.drafts[0].email.update(cx, |field, cx| field.set_value("ana@example.org", window, cx));
        settings.toggle_account_details(cx);
        assert!(!settings.is_account_expanded);
        let changes = settings.changes(cx).unwrap();
        assert_eq!(changes[0]["choice"]["https"], false);
        assert_eq!(changes[0]["choice"]["author"], json!({"name": "Ana", "email": "ana@example.org"}));
        settings.toggle_account_details(cx);
        settings.select(Some(GitHubChoice::Account(GitHubAccount::connected("personal"))), window, cx);
        assert!(!settings.is_account_expanded);
    });
}

#[test]
fn an_incomplete_author_in_the_other_tab_is_shown_instead_of_saved() {
    check_settings(answers(account("work"), Value::Null), |settings, window, cx| {
        settings.drafts[0].name.update(cx, |field, cx| field.set_value("Only a name", window, cx));
        settings.save(window, cx);
        assert_eq!(settings.active, 0);
        assert!(settings.is_account_expanded);
        assert!(settings.error.is_some());
        assert!(settings.can_save());
    });
}

#[test]
fn the_account_dialog_opens_over_the_window() {
    check_settings(answers(account("work"), Value::Null), |_, window, cx| {
        let (bridge, _) = Bridge::replay(json!({}), Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let scopes = repository_scopes(&snapshot(), "root", "en");
        let settings = cx.new(|cx| GitHubSettings::new(model, scopes, window, cx));
        super::show_dialog(settings, window, cx);
        assert!(window.has_active_dialog(cx));
    });
}
