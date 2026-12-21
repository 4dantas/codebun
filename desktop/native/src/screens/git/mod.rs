mod repository;
mod dialogs;
mod translations;
#[cfg(test)]
mod tests;
mod views;

pub(crate) use views::section_label;

use gpui_kit::component::diff::{DiffFile, DiffMode, DiffState};
use gpui_kit::component::input::{InputEvent, InputState, TextareaState};
use gpui_kit::component::WindowExt as _;
use gpui_kit::*;
use serde_json::{Value, json};

use std::collections::HashMap;

use self::repository::{ConflictTarget, Patch, RepositorySummary, Status};
use crate::conversation::agent::comments::{self, LineComments};
use crate::host::model::{Model, ModelEvent};

#[derive(Clone, Copy, Debug, PartialEq)]
enum Tab {
    Changes,
    Branches,
    Worktrees,
    History,
    Stash,
    Prs,
}

const MAX_OUTPUT_BYTES: usize = 64_000;

const TABS: [(Tab, &str, &str); 6] = [
    (Tab::Changes, "changes", "FileDiff"),
    (Tab::Branches, "branches", "GitBranch"),
    (Tab::Worktrees, "worktrees", "FolderTree"),
    (Tab::History, "history", "History"),
    (Tab::Stash, "stash", "FileArchive"),
    (Tab::Prs, "prs", "GitCompareArrows"),
];

#[derive(Clone)]
enum FollowUp {
    ShowOutput,
    OpenComparison(String),
    ConfirmDiscard(String),
    ConfirmStage(String),
    Discard { path: String, expected: String },
    ShowBlame,
    ShowChecks(u64),
    ClearCommitFields,
    ClearBranchField,
    ClearStashField,
    ClearPullRequestFields,
}

impl FollowUp {
    fn only_matters_on_its_tab(&self) -> bool {
        matches!(self, Self::ShowBlame | Self::ShowChecks(_))
    }
}

struct DiffView {
    state: Option<Entity<DiffState>>,
    line_comments: Option<Entity<LineComments>>,
    files: Vec<DiffFile>,
    raw_patch: SharedString,
}

impl DiffView {
    fn new(patch: &str, split: bool, model: &Entity<Model>, cx: &mut App) -> Self {
        let files = DiffFile::parse(patch).unwrap_or_default();
        let state = (!files.is_empty()).then(|| {
            let mode = if split { DiffMode::Split } else { DiffMode::Unified };
            let files: Vec<_> = files.iter().filter(|file| !file.is_binary()).cloned().collect();
            cx.new(|cx| DiffState::new(files, cx).with_mode(mode))
        });
        let line_comments = state.clone().map(|state| LineComments::new(model.clone(), state, comments::Target::Composer { origin: None }, cx));
        Self { state, line_comments, files, raw_patch: patch.to_owned().into() }
    }

    fn set_mode(&self, mode: DiffMode, cx: &mut App) {
        if let Some(state) = &self.state {
            state.update(cx, |state, cx| state.set_mode(mode, cx));
        }
    }
}

struct FormFields {
    commit_message: Entity<TextareaState>,
    branch_name: Entity<InputState>,
    history_path: Entity<InputState>,
    stash_message: Entity<InputState>,
    pr_title: Entity<InputState>,
    pr_base: Entity<InputState>,
    pr_body: Entity<TextareaState>,
    ai_prompt: Entity<TextareaState>,
}

impl FormFields {
    fn new(ui_locale: &'static str, window: &mut Window, cx: &mut App) -> Self {
        let single_line = |window: &mut Window, cx: &mut App| cx.new(|cx| InputState::new(window, cx));
        let multi_line = |window: &mut Window, cx: &mut App| cx.new(|cx| TextareaState::new(window, cx).auto_grow(3, 8));
        let fields = Self {
            commit_message: multi_line(window, cx),
            branch_name: single_line(window, cx),
            history_path: single_line(window, cx),
            stash_message: single_line(window, cx),
            pr_title: single_line(window, cx),
            pr_base: single_line(window, cx),
            pr_body: multi_line(window, cx),
            ai_prompt: multi_line(window, cx),
        };
        fields.set_placeholders(ui_locale, window, cx);
        fields
    }

    fn set_placeholders(&self, ui_locale: &'static str, window: &mut Window, cx: &mut App) {
        let placeholder = |key| translations::translate(ui_locale, key);
        for (field, key) in [
            (&self.branch_name, "branchName"),
            (&self.history_path, "file"),
            (&self.stash_message, "stashMessage"),
            (&self.pr_title, "prTitle"),
            (&self.pr_base, "prBase"),
        ] {
            field.update(cx, |field, cx| field.set_placeholder(placeholder(key), window, cx));
        }
        for (field, key) in [(&self.commit_message, "message"), (&self.pr_body, "prBody"), (&self.ai_prompt, "aiPlaceholder")] {
            field.update(cx, |field, cx| field.set_placeholder(placeholder(key), window, cx));
        }
    }
}

#[derive(Default)]
struct RepositoryState {
    status: Option<Status>,
    selection: Option<(String, bool)>,
    patch: Option<Patch>,
    patch_error: SharedString,
    diff: Option<DiffView>,
    tab_answer: Option<Result<Value, String>>,
    error: SharedString,
    warning: SharedString,
    feedback_revision: u64,
    is_outside_repository: bool,
    is_busy: bool,
    has_completed: bool,
    progress: Option<String>,
    output: String,
    is_output_open: bool,
    is_amending: bool,
    amend_head: Option<String>,
    amend_prefill: Option<String>,
    head_message_task: Option<Task<()>>,
    history_path: String,
    blame: Option<SharedString>,
    checks: Option<(u64, Value)>,
    is_pr_form_open: bool,
    is_ai_running: bool,
    conflict_resolution: Option<PendingConflictResolution>,
    conflict_error: SharedString,
    commit_message_task: Option<Task<()>>,
    commit_message_error: SharedString,
    status_task: Option<Task<()>>,
    patch_task: Option<Task<()>>,
    tab_task: Option<Task<()>>,
    request_task: Option<Task<()>>,
}

struct PendingConflictResolution {
    target: ConflictTarget,
    _task: Task<()>,
}

impl RepositoryState {
    fn clear_feedback(&mut self) {
        self.error = SharedString::default();
        self.warning = SharedString::default();
        self.progress = None;
        self.has_completed = false;
        self.feedback_revision = self.feedback_revision.wrapping_add(1);
    }

    fn forget_amend(&mut self) {
        self.is_amending = false;
        self.amend_head = None;
        self.amend_prefill = None;
        self.head_message_task = None;
        self.commit_message_task = None;
    }

    fn can_write_commit(&self) -> bool {
        !self.is_busy && self.conflict_resolution.is_none() && self.commit_message_task.is_none()
            && self.status.as_ref().is_some_and(|status| status.has_committable_changes(self.is_amending))
    }

    fn can_generate_commit_message(&self) -> bool {
        self.can_write_commit()
            && self.status.as_ref().is_some_and(|status| self.is_amending || status.staged_count() > 0)
    }
}

#[derive(Clone, Debug, Default, PartialEq)]
struct Folder {
    id: String,
    name: SharedString,
    path: SharedString,
    available: bool,
}

#[derive(Clone, Debug, Default, PartialEq)]
struct WorkspaceScope {
    github_logins: HashMap<String, String>,
    ui_locale: &'static str,
    workspace: String,
    active_root: String,
    folders: Vec<Folder>,
    switching: bool,
}

fn workspace_scope(snapshot: &Value, locale: &str) -> WorkspaceScope {
    let workspace = crate::host::store::WorkspaceScope::read(snapshot);
    let text = |value: &Value| value.as_str().unwrap_or_default().to_owned();
    WorkspaceScope {
        github_logins: serde_json::from_value(snapshot["projectSpaces"]["githubLogins"].clone()).unwrap_or_default(),
        ui_locale: crate::design::i18n::detect_locale(locale),
        workspace: workspace.id().to_owned(),
        active_root: workspace.active_root_id().to_owned(),
        folders: workspace.folders()
            .iter()
            .map(|folder| Folder {
                id: text(&folder["id"]),
                name: text(&folder["name"]).into(),
                path: text(&folder["path"]).into(),
                available: folder["available"] != false,
            })
            .collect(),
        switching: !matches!(snapshot.get("switching"), None | Some(Value::Null | Value::Bool(false))),
    }
}

#[derive(Clone, Debug, PartialEq)]
struct RequestTarget(String, String, SharedString);

impl RequestTarget {
    fn repository_path(self) -> SharedString {
        self.2
    }
}

fn request_target(scope: &WorkspaceScope, root: &str) -> RequestTarget {
    let path = scope.folders.iter().find(|folder| folder.id == root).map(|folder| folder.path.clone());
    RequestTarget(scope.workspace.clone(), root.to_owned(), path.unwrap_or_default())
}

struct AiDialog {
    pending_action: Option<&'static str>,
    error: SharedString,
    task: Option<Task<()>>,
}

pub struct GitView {
    model: Entity<Model>,
    scope: WorkspaceScope,
    root: String,
    repository_summaries: Vec<RepositorySummary>,
    summaries_task: Option<Task<()>>,
    tab: Tab,
    split: bool,
    repository: RepositoryState,
    fields: FormFields,
    commit_drafts: HashMap<SharedString, String>,
    draft_repository: SharedString,
    ai: Option<AiDialog>,
    comparison: Option<(SharedString, DiffView)>,
    is_visible: bool,
    _subscriptions: Vec<Subscription>,
}

impl GitView {
    fn translate(&self, key: &str) -> &'static str {
        translations::translate(self.scope.ui_locale, key)
    }

    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let scope = workspace_scope(&model.read(cx).store.snapshot, model.read(cx).store.locale());
        let fields = FormFields::new(scope.ui_locale, window, cx);
        let subscriptions = Self::subscriptions(&model, &fields, window, cx);
        let root = scope
            .folders
            .iter()
            .find(|folder| folder.id == scope.active_root)
            .or(scope.folders.first())
            .map(|folder| folder.id.clone())
            .unwrap_or_default();
        let mut this = Self {
            model,
            scope,
            root,
            repository_summaries: Vec::new(),
            summaries_task: None,
            tab: Tab::Changes,
            split: false,
            repository: RepositoryState::default(),
            fields,
            commit_drafts: HashMap::new(),
            draft_repository: SharedString::default(),
            ai: None,
            comparison: None,
            is_visible: true,
            _subscriptions: subscriptions,
        };
        this.reload_from_scratch(window, cx);
        this
    }

    fn subscriptions(model: &Entity<Model>, fields: &FormFields, window: &mut Window, cx: &mut Context<Self>) -> Vec<Subscription> {
        let mut subscriptions = vec![
            cx.subscribe_in(model, window, Self::on_model_event),
            cx.observe_window_activation(window, |this, window, cx| {
                if window.is_window_active() && !this.repository.is_busy && this.model.read(cx).store.ui.view == "git" {
                    this.refresh_status(window, cx);
                }
            }),
        ];
        for field in [&fields.branch_name, &fields.history_path, &fields.stash_message, &fields.pr_title, &fields.pr_base] {
            subscriptions.push(cx.subscribe_in(field, window, |this, field, event: &InputEvent, window, cx| match event {
                InputEvent::Change
                    if *field == this.fields.history_path
                        && !this.repository.history_path.is_empty()
                        && field.read(cx).value().trim().is_empty() =>
                {
                    this.search_history(window, cx);
                }
                InputEvent::Change => cx.notify(),
                InputEvent::PressEnter { .. } => this.submit(field, window, cx),
                _ => {}
            }));
        }
        for field in [&fields.commit_message, &fields.ai_prompt] {
            subscriptions.push(cx.subscribe_in(field, window, |this, field, event: &InputEvent, window, cx| match event {
                InputEvent::PressEnter { secondary: true, shift: false } if *field == this.fields.commit_message => this.commit(window, cx),
                InputEvent::Change | InputEvent::Focus | InputEvent::Blur => {
                    cx.notify();
                    if *field == this.fields.ai_prompt {
                        window.refresh();
                    }
                }
                _ => {}
            }));
        }
        subscriptions
    }

    fn on_model_event(&mut self, _: &Entity<Model>, event: &ModelEvent, window: &mut Window, cx: &mut Context<Self>) {
        if let ModelEvent::Changed(changed) = event
            && changed.ui
        {
            self.refresh_if_shown_again(window, cx);
        }
        match event {
            ModelEvent::Changed(changed) if changed.snapshot => self.apply_snapshot(window, cx),
            ModelEvent::Other(name, payload) if name == "plugin" && payload["id"] == "git" => {
                self.on_plugin_event(payload["name"].as_str().unwrap_or_default(), &payload["payload"], cx);
            }
            _ => {}
        }
    }

    fn refresh_if_shown_again(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let is_git_view_open = self.model.read(cx).store.ui.view == "git";
        let has_come_back = is_git_view_open && !self.is_visible;
        if has_come_back && !self.repository.is_busy && !self.root.is_empty() {
            self.load_repository_summaries(cx);
            self.refresh_status(window, cx);
        }
        self.is_visible = is_git_view_open;
    }

    fn apply_snapshot(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let next = workspace_scope(&store.snapshot, store.locale());
        let session = self.repository.status.as_ref().and_then(|status| status.ai_session.as_ref());
        let is_running = repository::ai_session_state(&store.snapshot, session.map(|session| session.id.as_str())) != "aiRequested";
        let has_ai_finished = self.repository.is_ai_running && !is_running;
        self.repository.is_ai_running = is_running;
        let has_changed_account = self.scope.github_logins.get(&self.root) != next.github_logins.get(&self.root);
        let has_changed_workspace = next.workspace != self.scope.workspace;
        let has_changed_locale = next.ui_locale != self.scope.ui_locale;
        self.scope = next;
        if has_changed_locale {
            self.fields.set_placeholders(self.scope.ui_locale, window, cx);
        }
        if has_changed_workspace || !self.scope.folders.iter().any(|folder| folder.id == self.root) {
            self.root = self.scope.active_root.clone();
            self.reload_from_scratch(window, cx);
        } else if has_changed_account {
            self.repository.checks = None;
            if self.tab == Tab::Prs {
                self.repository.tab_task = None;
                self.repository.tab_answer = None;
            }
            self.refresh_status(window, cx);
        } else if has_ai_finished {
            self.refresh_status(window, cx);
        }
        cx.notify();
    }

    fn on_plugin_event(&mut self, name: &str, payload: &Value, cx: &mut Context<Self>) {
        let here = self.repository.status.as_ref().map(|status| status.root.as_str());
        let path = self.scope.folders.iter().find(|folder| folder.id == self.root).map(|folder| folder.path.as_ref());
        if payload["root"].as_str().is_some_and(|root| Some(root) != path && Some(root) != here) {
            return;
        }
        match name {
            "output" => self.append_output(payload["text"].as_str().unwrap_or_default()),
            _ => return,
        }
        cx.notify();
    }

    fn append_output(&mut self, chunk: &str) {
        let output = &mut self.repository.output;
        output.push_str(&chunk.replace('\r', "\n"));
        let excess_bytes = output.len().saturating_sub(MAX_OUTPUT_BYTES);
        if excess_bytes > 0 {
            let cut = (excess_bytes..).find(|&at| output.is_char_boundary(at)).unwrap_or(0);
            output.drain(..cut);
        }
    }

    fn plugin_request(&self, name: &str, mut input: Value, cx: &App) -> Task<Result<Value, String>> {
        input["rootId"] = self.root.clone().into();
        self.model.read(cx).call("plugin", json!({"id": "git", "name": name, "input": input}), cx)
    }

    fn reload_from_scratch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.keep_commit_draft(cx);
        self.repository = RepositoryState::default();
        if self.ai.take().is_some() {
            window.close_dialog(cx);
        }
        self.tab = tab_from_environment();
        self.clear_fields(window, cx);
        self.restore_commit_draft(window, cx);
        self.load_repository_summaries(cx);
        if !self.root.is_empty() {
            self.refresh_status(window, cx);
        }
        cx.notify();
    }

    fn clear_fields(&self, window: &mut Window, cx: &mut Context<Self>) {
        let fields = &self.fields;
        for field in [&fields.branch_name, &fields.history_path, &fields.stash_message, &fields.pr_title, &fields.pr_base] {
            field.update(cx, |field, cx| field.set_value("", window, cx));
        }
        for field in [&fields.commit_message, &fields.pr_body] {
            field.update(cx, |field, cx| field.set_value("", window, cx));
        }
    }

    fn load_repository_summaries(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("plugin", json!({"id": "git", "name": "repositories"}), cx);
        self.summaries_task = Some(cx.spawn(async move |this, cx| {
            let answer = answer.await.ok().and_then(|value| serde_json::from_value(value).ok());
            let _ = this.update(cx, |this, cx| {
                this.repository_summaries = answer.unwrap_or_default();
                cx.notify();
            });
        }));
    }

    fn refresh_status(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let answer = self.plugin_request("status", json!({}), cx);
        self.repository.status_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await.and_then(repository::parse_nullable::<Status>);
            let _ = this.update_in(cx, |this, window, cx| {
                this.repository.status_task = None;
                this.repository.is_outside_repository = matches!(answer, Ok(None));
                match answer {
                    Ok(None) => this.clear_status(),
                    Ok(Some(status)) => {
                        let first = this.repository.status.is_none();
                        this.repository.selection = if first {
                            repository::initial_selection(&status.changes)
                        } else {
                            repository::follow_selection(&status.changes, this.repository.selection.take())
                        };
                        let session = status.ai_session.as_ref().map(|session| session.id.as_str());
                        this.repository.is_ai_running = repository::ai_session_state(&this.model.read(cx).store.snapshot, session) != "aiRequested";
                        if this.repository.is_amending && (status.operation.is_some() || status.head != this.repository.amend_head) {
                            this.leave_amend(window, cx);
                        }
                        this.repository.status = Some(status);
                        this.load_patch(window, cx);
                        this.load_tab_list(window, cx);
                    }
                    Err(error) => this.repository.error = error.into(),
                }
                cx.notify();
            });
        }));
    }

    fn clear_status(&mut self) {
        self.repository.status = None;
        self.repository.selection = None;
        self.repository.patch = None;
        self.repository.patch_error = SharedString::default();
        self.repository.patch_task = None;
        self.repository.diff = None;
        self.repository.tab_answer = None;
        self.repository.tab_task = None;
    }

    fn select(&mut self, selection: (String, bool), window: &mut Window, cx: &mut Context<Self>) {
        self.repository.selection = Some(selection);
        self.repository.patch = None;
        self.repository.patch_error = SharedString::default();
        self.repository.diff = None;
        self.load_patch(window, cx);
        cx.notify();
    }

    fn load_patch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((path, staged)) = self.repository.selection.clone() else {
            self.repository.patch = None;
            self.repository.diff = None;
            self.repository.patch_task = None;
            return;
        };
        let answer = self.plugin_request("diff", json!({"path": path, "staged": staged}), cx);
        self.repository.patch_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.repository.patch_error = answer.as_ref().err().cloned().unwrap_or_default().into();
                let patch: Option<Patch> = answer.ok().and_then(|value| serde_json::from_value(value).ok());
                let is_same_patch = this.repository.patch.as_ref().map(|old| &old.patch) == patch.as_ref().map(|new| &new.patch);
                if !is_same_patch || this.repository.diff.is_none() {
                    this.repository.diff = patch.as_ref().map(|patch| DiffView::new(&patch.patch, this.split, &this.model, cx));
                }
                this.repository.patch = patch;
                cx.notify();
            });
        }));
    }

    fn set_tab(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        self.tab = tab;
        self.repository.clear_feedback();
        self.repository.tab_answer = None;
        self.repository.blame = None;
        self.repository.checks = None;
        self.load_tab_list(window, cx);
        cx.notify();
    }

    fn load_tab_list(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.repository.status.is_none() {
            self.repository.tab_task = None;
            return;
        }
        let (name, input) = match self.tab {
            Tab::Changes => {
                self.repository.tab_task = None;
                return;
            }
            Tab::Branches => ("branches", json!({})),
            Tab::Worktrees => ("worktrees", json!({})),
            Tab::History if self.repository.history_path.is_empty() => ("history", json!({})),
            Tab::History => ("history", json!({"path": self.repository.history_path})),
            Tab::Stash => ("stashes", json!({})),
            Tab::Prs => ("prs", json!({})),
        };
        let answer = self.plugin_request(name, input, cx);
        self.repository.tab_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.repository.tab_answer = Some(answer);
                cx.notify();
            });
        }));
    }

    fn run_exclusive_request(&mut self, name: &'static str, input: Value, after: FollowUp, window: &mut Window, cx: &mut Context<Self>) {
        if self.repository.is_busy {
            return;
        }
        self.repository.is_busy = true;
        self.repository.clear_feedback();
        let feedback_revision = self.repository.feedback_revision;
        self.repository.output.clear();
        self.repository.is_output_open = true;
        let answer = self.plugin_request(name, input, cx);
        self.repository.request_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.repository.is_busy = false;
                this.repository.is_output_open = false;
                match answer {
                    Ok(value) => {
                        let is_feedback_stale = this.repository.feedback_revision != feedback_revision;
                        if !is_feedback_stale || !after.only_matters_on_its_tab() {
                            this.apply_follow_up(after, value, window, cx);
                        }
                        if is_feedback_stale {
                            this.repository.has_completed = false;
                        }
                    }
                    Err(error) => {
                        this.repository.error = error.into();
                        this.repository.progress = Some("failed".to_owned());
                    }
                }
                this.load_repository_summaries(cx);
                if !this.repository.is_busy {
                    this.refresh_status(window, cx);
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn apply_follow_up(&mut self, after: FollowUp, value: Value, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(warning) = value["warning"].as_str() {
            self.repository.progress = None;
            self.repository.warning = warning.to_owned().into();
            return;
        }
        if value.is_null() && matches!(after, FollowUp::ConfirmDiscard(_) | FollowUp::ConfirmStage(_) | FollowUp::OpenComparison(_) | FollowUp::ShowBlame | FollowUp::ShowChecks(_)) {
            return;
        }
        let text = value.as_str().unwrap_or_default().to_owned();
        let announce = !matches!(after, FollowUp::ConfirmDiscard(_) | FollowUp::ConfirmStage(_));
        self.repository.has_completed = announce;
        let clear = |field: &Entity<InputState>, window: &mut Window, cx: &mut App| {
            field.update(cx, |field, cx| field.set_value("", window, cx));
        };
        match after {
            FollowUp::OpenComparison(title) => return self.open_comparison(title.into(), &text, window, cx),
            FollowUp::ConfirmDiscard(path) => {
                let Some(expected) = value["expected"].as_str() else { return };
                let expected = expected.to_owned();
                let question = if value["isUntracked"] == true { "trashQuestion" } else { "discardQuestion" };
                let title = self.translate(question).replace("{path}", &path);
                let input = json!({"path": path, "action": "discard", "expected": expected, "confirmed": true});
                return self.confirm(title, "change", input, FollowUp::Discard { path, expected }, window, cx);
            }
            FollowUp::ConfirmStage(path) => {
                let mut input = json!({"path": path, "action": "stage"});
                if value == true {
                    let title = self.translate("stageMarkersQuestion").replace("{path}", &path);
                    input["confirmed"] = true.into();
                    return self.confirm(title, "change", input, FollowUp::ShowOutput, window, cx);
                }
                return self.run_exclusive_request("change", input, FollowUp::ShowOutput, window, cx);
            }
            FollowUp::Discard { path, expected } if value["needsPermanentConfirmation"] == true => {
                self.repository.clear_feedback();
                let title = self.translate("permanentDiscardQuestion").replace("{path}", &path);
                let input = json!({"path": path, "action": "discard", "expected": expected, "confirmed": true, "permanent": true});
                return self.confirm(title, "change", input, FollowUp::ShowOutput, window, cx);
            }
            FollowUp::Discard { .. } => {}
            FollowUp::ShowBlame => return self.repository.blame = Some(text.into()),
            FollowUp::ShowChecks(number) => return self.repository.checks = Some((number, value)),
            FollowUp::ClearCommitFields => {
                self.fields.commit_message.update(cx, |field, cx| field.set_value("", window, cx));
                self.repository.forget_amend();
                self.repository.commit_message_error = SharedString::default();
            }
            FollowUp::ClearBranchField => clear(&self.fields.branch_name, window, cx),
            FollowUp::ClearStashField => clear(&self.fields.stash_message, window, cx),
            FollowUp::ClearPullRequestFields => {
                clear(&self.fields.pr_title, window, cx);
                self.fields.pr_body.update(cx, |field, cx| field.set_value("", window, cx));
                if text.starts_with("https://") {
                    self.open_external(&text, window, cx);
                }
            }
            FollowUp::ShowOutput => {}
        }
        if self.repository.output.is_empty() {
            self.repository.output = text;
        }
    }

    fn open_external(&self, url: &str, window: &mut Window, cx: &mut App) {
        if url.starts_with("https://") {
            crate::shell::open_external(&self.model, url, window, cx).detach();
        }
    }

    fn field_value(field: &Entity<InputState>, cx: &App) -> String {
        field.read(cx).value().to_string()
    }

    fn submit(&mut self, field: &Entity<InputState>, window: &mut Window, cx: &mut Context<Self>) {
        if *field == self.fields.branch_name {
            self.create_branch(window, cx);
        } else if *field == self.fields.history_path {
            self.search_history(window, cx);
        } else if *field == self.fields.stash_message {
            self.save_stash(window, cx);
        } else {
            self.create_pr(window, cx);
        }
    }

    fn create_branch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let name = Self::field_value(&self.fields.branch_name, cx);
        if !name.trim().is_empty() {
            self.run_exclusive_request("branch", json!({"action": "create", "name": name}), FollowUp::ClearBranchField, window, cx);
        }
    }

    fn search_history(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.repository.history_path = Self::field_value(&self.fields.history_path, cx).trim().to_owned();
        self.repository.blame = None;
        self.repository.tab_answer = None;
        self.load_tab_list(window, cx);
        cx.notify();
    }

    fn save_stash(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let message = Self::field_value(&self.fields.stash_message, cx);
        self.run_exclusive_request("stash", json!({"action": "save", "message": message}), FollowUp::ClearStashField, window, cx);
    }

    fn create_pr(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let title = Self::field_value(&self.fields.pr_title, cx);
        let base = Self::field_value(&self.fields.pr_base, cx);
        let body = self.fields.pr_body.read(cx).value().to_string();
        if !title.trim().is_empty() && !base.trim().is_empty() {
            self.run_exclusive_request("createPr", json!({"title": title, "body": body, "base": base}), FollowUp::ClearPullRequestFields, window, cx);
        }
    }

    fn commit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_commit(cx) {
            return;
        }
        let message = self.fields.commit_message.read(cx).value().to_string();
        let amend = self.repository.is_amending;
        let input = json!({"message": message, "amend": amend, "amendedHead": self.repository.amend_head, "confirmed": amend});
        if amend {
            let title = translations::translate(self.scope.ui_locale, "amendQuestion").to_owned();
            self.confirm(title, "commit", input, FollowUp::ClearCommitFields, window, cx);
        } else {
            self.run_exclusive_request("commit", input, FollowUp::ClearCommitFields, window, cx);
        }
    }

    fn can_commit(&self, cx: &App) -> bool {
        !self.scope.switching && self.repository.can_write_commit()
            && self.repository.status.as_ref().is_some_and(|status| !status.has_conflicts())
            && !self.fields.commit_message.read(cx).value().trim().is_empty()
    }

    fn generate_commit_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.scope.switching || !self.repository.can_generate_commit_message() {
            return;
        }
        self.repository.commit_message_error = SharedString::default();
        let answer = self.plugin_request("commitMessage", json!({"amend": self.repository.is_amending}), cx);
        self.repository.commit_message_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.repository.commit_message_task = None;
                match answer {
                    Ok(payload) => match payload["message"].as_str().filter(|message| !message.trim().is_empty()) {
                        Some(message) => this.fields.commit_message.update(cx, |field, cx| field.set_value(message, window, cx)),
                        None => this.repository.commit_message_error = this.translate("commitMessageFailed").into(),
                    },
                    Err(error) => this.repository.commit_message_error = error.into(),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    fn set_split(&mut self, split: bool, cx: &mut Context<Self>) {
        if self.split == split {
            return;
        }
        self.split = split;
        let mode = if split { DiffMode::Split } else { DiffMode::Unified };
        if let Some(diff) = &self.repository.diff {
            diff.set_mode(mode, cx);
        }
        if let Some((_, diff)) = &self.comparison {
            diff.set_mode(mode, cx);
        }
        cx.notify();
    }
}

fn tab_from_environment() -> Tab {
    let wanted = std::env::var("CODEBUN_UI_GIT_TAB").ok();
    TABS.iter().find(|(_, key, _)| Some(*key) == wanted.as_deref()).map_or(Tab::Changes, |(tab, ..)| *tab)
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| GitView::new(model, window, cx)).into()
}
