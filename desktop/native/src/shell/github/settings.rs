use crate::design::WindowScope;
use std::collections::HashMap;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::host::model::Model;

use super::accounts::{AccountProfile, AccountsProblem, AuthorProblem, CommitAuthor, GitHubAccount, GitHubChoice, Permission, read_profiles};

#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum ScopeKind {
    Space,
    Repository,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct SettingsScope {
    pub(super) kind: ScopeKind,
    pub(super) name: String,
    pub(super) request: Value,
}

pub(super) struct ScopeDraft {
    pub(super) scope: SettingsScope,
    pub(super) choice: Option<GitHubChoice>,
    saved_choice: Option<GitHubChoice>,
    pub(super) name: Entity<InputState>,
    pub(super) email: Entity<InputState>,
}

pub(super) struct GitHubSettings {
    model: Entity<Model>,
    locale: String,
    pub(super) accounts: Vec<String>,
    pub(super) accounts_problem: Option<AccountsProblem>,
    pub(super) profiles: HashMap<String, AccountProfile>,
    pub(super) drafts: Vec<ScopeDraft>,
    pub(super) active: usize,
    pub(super) is_account_expanded: bool,
    pub(super) is_loaded: bool,
    pub(super) error: Option<String>,
    is_busy: bool,
    _field_changes: Vec<Subscription>,
}

pub(super) struct EffectiveChoice<'settings> {
    pub(super) choice: &'settings GitHubChoice,
    pub(super) draft: &'settings ScopeDraft,
    pub(super) is_inherited: bool,
}

impl GitHubSettings {
    pub(super) fn new(model: Entity<Model>, scopes: Vec<SettingsScope>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let locale = model.read(cx).store.locale().to_owned();
        let drafts: Vec<_> = scopes.into_iter().map(|scope| ScopeDraft {
            scope,
            choice: None,
            saved_choice: None,
            name: cx.new(|cx| InputState::new(window, cx).placeholder(pick(&locale, "Nome no Git", "Name in Git"))),
            email: cx.new(|cx| InputState::new(window, cx).placeholder(pick(&locale, "E-mail no Git", "Email in Git"))),
        }).collect();
        let fields = drafts.iter().flat_map(|draft| [draft.name.clone(), draft.email.clone()]);
        let _field_changes = fields.map(|field| cx.subscribe(&field, |settings, _, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                settings.error = None;
                cx.notify();
            }
        })).collect();
        let mut settings = Self {
            model, locale, accounts: Vec::new(), accounts_problem: None, profiles: HashMap::new(), active: drafts.len().saturating_sub(1), drafts,
            is_account_expanded: false, is_loaded: false, error: None, is_busy: false, _field_changes,
        };
        settings.load(window, cx);
        settings
    }

    pub(super) fn locale(&self) -> &str {
        &self.locale
    }

    pub(super) fn is_busy(&self) -> bool {
        self.is_busy
    }

    pub(super) fn can_save(&self) -> bool {
        self.is_loaded && !self.is_busy
    }

    fn request(
        &self,
        command: &str,
        input: Value,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
        receive: impl FnOnce(&mut Self, Result<Value, String>, &mut Window, &mut Context<Self>) + 'static,
    ) {
        let reply = self.model.read(cx).call(command, input, cx);
        cx.spawn_in(window, async move |settings, cx| {
            let answer = reply.await;
            let _ = settings.update_in(cx, |settings, window, cx| {
                receive(settings, answer, window, cx);
                cx.notify();
            });
        }).detach();
    }

    fn load(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let scopes: Vec<_> = self.drafts.iter().map(|draft| draft.scope.request.clone()).collect();
        self.request("githubSettings", json!({ "scopes": scopes }), WindowScope { window, cx }, |settings, answer, window, cx| {
            match answer {
                Ok(answer) => settings.apply_saved_settings(&answer, window, cx),
                Err(error) => settings.error = Some(error),
            }
        });
    }

    fn apply_saved_settings(&mut self, answer: &Value, window: &mut Window, cx: &mut Context<Self>) {
        self.accounts = serde_json::from_value(answer["accounts"].clone()).unwrap_or_default();
        self.accounts_problem = serde_json::from_value(answer["problem"].clone()).ok();
        for index in 0..self.drafts.len() {
            let choice: Option<GitHubChoice> = serde_json::from_value(answer["choices"][index].clone()).unwrap_or_default();
            self.drafts[index].saved_choice = choice.clone();
            self.set_choice(index, choice, window, cx);
        }
        self.is_loaded = true;
        if self.accounts.is_empty() {
            return;
        }
        self.request(
            "githubProfiles",
            json!({ "logins": self.accounts }),
            WindowScope { window, cx },
            |settings, answer, _, _| {
                settings.profiles = read_profiles(&answer.unwrap_or_default());
            },
        );
    }

    fn set_choice(&mut self, index: usize, choice: Option<GitHubChoice>, window: &mut Window, cx: &mut Context<Self>) {
        let author = match &choice {
            Some(GitHubChoice::Account(account)) => account.author.clone(),
            _ => None,
        };
        self.drafts[index].choice = choice;
        self.fill_author(index, author, window, cx);
    }

    fn fill_author(&mut self, index: usize, author: Option<CommitAuthor>, window: &mut Window, cx: &mut Context<Self>) {
        let (name, email) = author.map_or_else(Default::default, |author| (author.name, author.email));
        let draft = &self.drafts[index];
        draft.name.update(cx, |field, cx| field.set_value(name, window, cx));
        draft.email.update(cx, |field, cx| field.set_value(email, window, cx));
        self.error = None;
        cx.notify();
    }

    pub(super) fn select(&mut self, choice: Option<GitHubChoice>, window: &mut Window, cx: &mut Context<Self>) {
        let choice = match choice {
            Some(GitHubChoice::Account(mut account)) => {
                account.author = self.profiles.get(&account.login).map(|profile| profile.author.clone());
                Some(GitHubChoice::Account(account))
            }
            other => other,
        };
        self.is_account_expanded = false;
        self.set_choice(self.active, choice, window, cx);
    }

    pub(super) fn toggle_account_details(&mut self, cx: &mut Context<Self>) {
        self.is_account_expanded = !self.is_account_expanded;
        cx.notify();
    }

    pub(super) fn show_scope(&mut self, kind: ScopeKind, cx: &mut Context<Self>) {
        if let Some(index) = self.drafts.iter().position(|draft| draft.scope.kind == kind) {
            self.active = index;
            cx.notify();
        }
    }

    pub(super) fn space_draft(&self) -> Option<&ScopeDraft> {
        self.drafts.iter().find(|draft| draft.scope.kind == ScopeKind::Space)
    }

    pub(super) fn effective_choice(&self) -> EffectiveChoice<'_> {
        let draft = &self.drafts[self.active];
        if let Some(choice) = &draft.choice {
            return EffectiveChoice { choice, draft, is_inherited: false };
        }
        let source = self.space_draft().unwrap_or(draft);
        EffectiveChoice {
            choice: source.choice.as_ref().unwrap_or(&GitHubChoice::System),
            draft: source,
            is_inherited: draft.scope.kind == ScopeKind::Repository,
        }
    }

    pub(super) fn set_permission(&mut self, permission: Permission, is_granted: bool, cx: &mut Context<Self>) {
        if let Some(GitHubChoice::Account(account)) = &mut self.drafts[self.active].choice {
            account.set_permission(permission, is_granted);
            cx.notify();
        }
    }

    pub(super) fn has_typed_author(&self, cx: &App) -> bool {
        let draft = &self.drafts[self.active];
        [&draft.name, &draft.email].iter().any(|field| !field.read(cx).value().trim().is_empty())
    }

    pub(super) fn toggle_author(&mut self, account: &GitHubAccount, window: &mut Window, cx: &mut Context<Self>) {
        let author = match self.has_typed_author(cx) {
            true => None,
            false => self.profiles.get(&account.login).map(|profile| profile.author.clone()),
        };
        self.fill_author(self.active, author, window, cx);
    }

    pub(super) fn changes(&self, cx: &App) -> Result<Vec<Value>, (usize, AuthorProblem)> {
        self.drafts.iter().enumerate().filter_map(|(index, draft)| {
            let mut choice = draft.choice.clone();
            if let Some(GitHubChoice::Account(account)) = &mut choice {
                match CommitAuthor::from_fields(&draft.name.read(cx).value(), &draft.email.read(cx).value()) {
                    Ok(author) => account.author = author,
                    Err(problem) => return Some(Err((index, problem))),
                }
            }
            (choice != draft.saved_choice).then(|| Ok(json!({ "scope": draft.scope.request, "choice": choice })))
        }).collect()
    }

    pub(super) fn save(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_save() { return; }
        cx.notify();
        let changes = match self.changes(cx) {
            Ok(changes) => changes,
            Err((index, problem)) => {
                self.active = index;
                self.is_account_expanded = true;
                self.error = Some(author_problem_text(&problem, &self.locale).into());
                return;
            }
        };
        self.is_busy = true;
        self.request("githubSave", json!({ "changes": changes }), WindowScope { window, cx }, |settings, answer, window, cx| {
            settings.finish_request(answer, window, cx);
        });
    }

    pub(super) fn connect_account(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.is_busy { return; }
        self.is_busy = true;
        self.request("githubLogin", Value::Null, WindowScope { window, cx }, |settings, answer, window, cx| {
            if settings.finish_request(answer, window, cx) {
                crate::shell::open_terminal_panel(&settings.model, cx);
            }
        });
        cx.notify();
    }

    fn finish_request(&mut self, answer: Result<Value, String>, window: &mut Window, cx: &mut Context<Self>) -> bool {
        self.is_busy = false;
        match answer {
            Ok(_) => {
                window.close_dialog(cx);
                true
            }
            Err(error) => {
                self.error = Some(error);
                false
            }
        }
    }
}

fn author_problem_text(problem: &AuthorProblem, locale: &str) -> &'static str {
    match problem {
        AuthorProblem::Incomplete => pick(locale, "Preencha nome e e-mail ou deixe ambos em branco.", "Enter both name and email or leave both blank."),
        AuthorProblem::InvalidName => pick(locale, "O nome não pode conter < ou >.", "The name cannot contain < or >."),
        AuthorProblem::InvalidEmail => pick(locale, "Confira o e-mail dos commits.", "Check the commit email."),
    }
}
