use std::collections::HashMap;
use std::rc::Rc;

use gpui_kit::component::diff::{Diff, DiffFile, DiffFileStatus, DiffParseOptions, DiffState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::agent::comments::{LineComments, Target};
use crate::conversation::agent::context::field;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::shell::screen_requests::{DocumentRef, ScreenRequest};
use crate::design::theme::Theme;

pub enum ChangesEvent {
    Preview(String),
}

struct WorkspaceFolder {
    path: String,
    label: String,
}

struct RepositoryPatch {
    repository: String,
    folders: Vec<WorkspaceFolder>,
    patch: String,
    truncated: bool,
}

#[derive(Default)]
struct ParsedChanges {
    files: Vec<DiffFile>,
    absolute_paths: HashMap<SharedString, String>,
    truncated: bool,
}

struct ChangedFiles {
    state: Entity<DiffState>,
    comments: Entity<LineComments>,
    absolute_paths: Rc<HashMap<SharedString, String>>,
    additions: usize,
    deletions: usize,
    count: usize,
    truncated: bool,
}

pub struct SessionChanges {
    is_previewable: fn(&str) -> bool,
    model: Entity<Model>,
    files: Option<ChangedFiles>,
    has_checkpoints: bool,
    is_loading: bool,
    is_visible: bool,
    is_stale: bool,
    was_busy: bool,
    conversation: String,
    error: Option<SharedString>,
    loading: Option<Task<()>>,
    _snapshot: Subscription,
}

impl EventEmitter<ChangesEvent> for SessionChanges {}

fn earliest_checkpoint_per_root(listed: &[Value]) -> Vec<Value> {
    let mut earliest: Vec<Value> = Vec::new();
    for checkpoint in listed {
        match earliest.iter_mut().find(|kept| kept["rootId"] == checkpoint["rootId"]) {
            Some(kept) if kept["number"].as_u64() > checkpoint["number"].as_u64() => *kept = checkpoint.clone(),
            Some(_) => {}
            None => earliest.push(checkpoint.clone()),
        }
    }
    earliest
}

fn with_trailing_slash(directory: &str) -> String {
    match directory {
        "" => String::new(),
        _ => format!("{directory}/"),
    }
}

fn rewrite_header_line(line: &str, from: &str, to: &str) -> String {
    let swap = |line: &str, marker: &str| line.replacen(&format!("{marker}{from}"), &format!("{marker}{to}"), 1);
    if line.starts_with("diff --git ") {
        return swap(&swap(line, "diff --git a/"), " b/");
    }
    if line.starts_with("Binary files ") {
        return swap(&swap(line, "Binary files a/"), " and b/");
    }
    match ["--- a/", "+++ b/", "rename from ", "rename to ", "copy from ", "copy to "].into_iter().find(|marker| line.starts_with(marker)) {
        Some(marker) => swap(line, marker),
        None => line.to_owned(),
    }
}

fn scope_patch(patch: &str, folder_in_repository: &str, label: &str) -> String {
    let (from, to) = (with_trailing_slash(folder_in_repository), with_trailing_slash(label));
    if from.is_empty() && to.is_empty() {
        return patch.to_owned();
    }
    let section_start = format!("diff --git a/{from}");
    let mut scoped = String::new();
    let (mut keeps_section, mut is_header) = (false, false);
    for line in patch.split_inclusive('\n') {
        if line.starts_with("diff --git ") {
            keeps_section = line.starts_with(&section_start);
            is_header = true;
        } else if line.starts_with("@@") {
            is_header = false;
        }
        match (keeps_section, is_header) {
            (false, _) => {}
            (true, true) => scoped += &rewrite_header_line(line, &from, &to),
            (true, false) => scoped += line,
        }
    }
    scoped
}

fn parse_patches(patches: Vec<RepositoryPatch>) -> ParsedChanges {
    let options = DiffParseOptions::new().truncated_hunks(true);
    let mut parsed = ParsedChanges::default();
    for repository_patch in patches {
        parsed.truncated |= repository_patch.truncated;
        for folder in &repository_patch.folders {
            let folder_in_repository = folder.path.strip_prefix(&repository_patch.repository).unwrap_or_default().trim_matches('/');
            let scoped = scope_patch(&repository_patch.patch, folder_in_repository, &folder.label);
            let Ok(files) = DiffFile::parse_with(&scoped, options) else {
                parsed.truncated = true;
                continue;
            };
            let label_prefix = with_trailing_slash(&folder.label);
            for file in files {
                let in_folder = file.path().strip_prefix(label_prefix.as_str()).unwrap_or(file.path());
                parsed.absolute_paths.entry(file.path().clone()).or_insert_with(|| format!("{}/{in_folder}", folder.path));
                parsed.files.push(file);
            }
        }
    }
    parsed
}

struct PendingReview {
    repository: String,
    folders: Vec<WorkspaceFolder>,
    review: Task<Result<Value, String>>,
}

fn request_reviews(model: &Entity<Model>, checkpoints: &[Value], cx: &App) -> Vec<PendingReview> {
    let snapshot = &model.read(cx).store.snapshot;
    let folders = snapshot.pointer("/conversation/workspace/folders").and_then(Value::as_array).cloned().unwrap_or_default();
    let is_multi_folder = folders.len() > 1;
    let mut reviews: Vec<PendingReview> = Vec::new();
    for checkpoint in checkpoints {
        let Some(folder) = folders.iter().find(|folder| folder["id"] == checkpoint["rootId"]) else { continue };
        let Some(path) = folder["path"].as_str().map(|path| path.trim_end_matches('/').to_owned()) else { continue };
        let repository = folder["repository"].as_str().map_or_else(|| path.clone(), |repository| repository.trim_end_matches('/').to_owned());
        let label = if is_multi_folder { field(folder, "name").to_owned() } else { String::new() };
        let workspace_folder = WorkspaceFolder { path, label };
        match reviews.iter_mut().find(|pending| pending.repository == repository) {
            Some(pending) => pending.folders.push(workspace_folder),
            None => {
                let input = json!({ "ref": checkpoint["ref"], "rootId": checkpoint["rootId"] });
                let review = model.read(cx).call("checkpointReview", input, cx);
                reviews.push(PendingReview { repository, folders: vec![workspace_folder], review });
            }
        }
    }
    reviews
}

impl SessionChanges {
    pub fn new(model: Entity<Model>, is_previewable: fn(&str) -> bool, cx: &mut Context<Self>) -> Self {
        let _snapshot = cx.subscribe(&model, |this, model, event: &ModelEvent, cx| {
            match event {
                ModelEvent::Changed(changed) if changed.snapshot => this.snapshot_changed(&model, cx),
                ModelEvent::Changed(changed) if changed.ui => this.reload_if_stale(cx),
                _ => {}
            }
        });
        let store = &model.read(cx).store;
        Self {
            is_previewable,
            was_busy: store.busy(),
            conversation: store.conversation_id().unwrap_or_default().to_owned(),
            model,
            files: None,
            has_checkpoints: true,
            is_loading: false,
            is_visible: false,
            is_stale: true,
            error: None,
            loading: None,
            _snapshot,
        }
    }

    pub fn set_visible(&mut self, is_visible: bool, cx: &mut Context<Self>) {
        let became_visible = is_visible && !self.is_visible;
        self.is_visible = is_visible;
        if became_visible {
            self.is_stale = true;
        }
        if !is_visible && self.loading.take().is_some() {
            self.is_loading = false;
            self.is_stale = true;
        }
        self.reload_if_stale(cx);
    }

    fn reload_if_stale(&mut self, cx: &mut Context<Self>) {
        let is_chat_shown = self.model.read(cx).store.ui.view == "agent";
        if self.is_visible && self.is_stale && is_chat_shown {
            self.load(cx);
        }
    }

    fn snapshot_changed(&mut self, model: &Entity<Model>, cx: &mut Context<Self>) {
        let store = &model.read(cx).store;
        let busy = store.busy();
        let conversation = store.conversation_id().unwrap_or_default().to_owned();
        let did_turn_end = self.was_busy && !busy;
        self.was_busy = busy;
        if conversation != self.conversation {
            self.conversation = conversation;
            self.files = None;
            self.loading = None;
            self.is_loading = false;
        } else if !did_turn_end {
            return;
        }
        self.is_stale = true;
        self.reload_if_stale(cx);
        cx.notify();
    }

    fn load(&mut self, cx: &mut Context<Self>) {
        let model = self.model.clone();
        let listing = model.read(cx).call("checkpointList", json!({}), cx);
        self.is_loading = true;
        self.is_stale = false;
        self.error = None;
        cx.notify();
        self.loading = Some(cx.spawn(async move |this, cx| {
            let listed = match listing.await {
                Ok(listed) => listed,
                Err(error) => return this.update(cx, |this, cx| this.failed(error, cx)).unwrap_or_default(),
            };
            let earliest = earliest_checkpoint_per_root(listed.as_array().map(Vec::as_slice).unwrap_or_default());
            let reviews = cx.update(|cx| request_reviews(&model, &earliest, cx));
            let mut patches = Vec::new();
            for PendingReview { repository, folders, review } in reviews {
                match review.await {
                    Ok(answer) => patches.push(RepositoryPatch {
                        repository,
                        folders,
                        patch: field(&answer, "patch").to_owned(),
                        truncated: answer["truncated"] == true,
                    }),
                    Err(error) => return this.update(cx, |this, cx| this.failed(error, cx)).unwrap_or_default(),
                }
            }
            let parsed = cx.background_executor().spawn(async move { parse_patches(patches) }).await;
            let _ = this.update(cx, |this, cx| this.loaded(parsed, !earliest.is_empty(), cx));
        }));
    }

    fn failed(&mut self, error: String, cx: &mut Context<Self>) {
        self.is_loading = false;
        self.error = Some(error.into());
        cx.notify();
    }

    fn loaded(&mut self, parsed: ParsedChanges, has_checkpoints: bool, cx: &mut Context<Self>) {
        self.is_loading = false;
        self.has_checkpoints = has_checkpoints;
        if parsed.files.is_empty() {
            self.files = None;
            return cx.notify();
        }
        let additions = parsed.files.iter().map(DiffFile::additions).sum();
        let deletions = parsed.files.iter().map(DiffFile::deletions).sum();
        let count = parsed.files.len();
        let (state, comments) = match self.files.take() {
            Some(shown) => {
                shown.state.update(cx, |state, cx| state.set_files(parsed.files, cx));
                (shown.state, shown.comments)
            }
            None => {
                let should_collapse = count > 1;
                let state = cx.new(|cx| DiffState::new(parsed.files, cx));
                if should_collapse {
                    state.update(cx, |state, cx| state.set_all_files_collapsed(true, cx));
                }
                let comments = LineComments::new(self.model.clone(), state.clone(), Target::Composer { origin: None }, cx);
                cx.observe(&comments, |_, _, cx| cx.notify()).detach();
                (state, comments)
            }
        };
        let absolute_paths = Rc::new(parsed.absolute_paths);
        self.files = Some(ChangedFiles { state, comments, absolute_paths, additions, deletions, count, truncated: parsed.truncated });
        cx.notify();
    }

    fn summary(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let counts = self.files.as_ref().map(|files| {
            let noun = match (files.count, locale) {
                (1, "pt") => "arquivo",
                (1, "es") => "archivo",
                (1, "fr") => "fichier",
                (1, "de") => "Datei",
                (_, "pt") => "arquivos",
                (_, "es") => "archivos",
                (_, "fr") => "fichiers",
                (_, "de") => "Dateien",
                (1, _) => "file",
                _ => "files",
            };
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .font_family(theme.mono.clone())
                .text_size(theme.text_xs.size)
                .child(div().text_color(theme.subtle).child(format!("{} {noun}", files.count)))
                .child(div().text_color(theme.success).child(format!("+{}", files.additions)))
                .child(div().text_color(theme.error).child(format!("−{}", files.deletions)))
        });
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .h(theme.control.lg)
            .pl(px(12.))
            .pr(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                div()
                    .text_size(theme.text_sm.size)
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme.fg)
                    .child(pick(locale, "Alterações da sessão", "Session changes")),
            )
            .children(counts)
            .child(div().flex_1())
            .child(
                kit::icon_button("changes-review", "GitCompareArrows", pick(locale, "Revisar e restaurar checkpoints", "Review and restore checkpoints"), theme)
                    .on_click(cx.listener(|this, _, window, cx| crate::conversation::agent::review::open(&this.model, None, window, cx))),
            )
            .child(
                kit::icon_button("changes-reload", "RefreshCw", pick(locale, "Atualizar", "Refresh"), theme)
                    .on_click(cx.listener(|this, _, _, cx| this.load(cx))),
            )
    }

    fn header_actions(&self, files: &ChangedFiles, locale: &'static str, cx: &mut Context<Self>) -> impl Fn(&DiffFile, &mut Window, &mut App) -> AnyElement + 'static {
        let (absolute_paths, changes, model) = (files.absolute_paths.clone(), cx.entity().downgrade(), self.model.clone());
        let is_previewable = self.is_previewable;
        move |file, _, cx| {
            let theme = Theme::global(cx).clone();
            let path = absolute_paths.get(file.path()).filter(|_| file.status() != DiffFileStatus::Deleted).cloned();
            let Some(path) = path else { return div().into_any_element() };
            let preview = is_previewable(&path).then(|| {
                let (changes, path) = (changes.clone(), path.clone());
                kit::icon_button(SharedString::from(format!("changes-preview:{path}")), "Eye", pick(locale, "Ver prévia", "Show preview"), &theme)
                    .on_click(move |_, _, cx| {
                        cx.stop_propagation();
                        let _ = changes.update(cx, |_, cx| cx.emit(ChangesEvent::Preview(path.clone())));
                    })
            });
            let model = model.clone();
            let open = kit::icon_button(SharedString::from(format!("changes-open:{path}")), "ExternalLink", pick(locale, "Abrir em Arquivos", "Open in Files"), &theme)
                .on_click(move |_, _, cx| {
                    cx.stop_propagation();
                    ScreenRequest::OpenDocument(DocumentRef { path: path.clone(), line: None, reveal: false }).emit(&model, cx);
                });
            div().flex().items_center().gap(px(2.)).children(preview).child(open).into_any_element()
        }
    }
}

fn note(text: impl Into<SharedString>, theme: &Theme) -> Div {
    div().p(px(16.)).text_size(theme.text_sm.size).text_color(theme.muted).child(text.into())
}

impl Render for SessionChanges {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale: &'static str = self.model.read(cx).store.locale();
        let summary = self.summary(locale, &theme, cx);
        let body = match (&self.error, &self.files) {
            (Some(error), _) => note(error.clone(), &theme).text_color(theme.error).into_any_element(),
            (None, Some(files)) => {
                let actions = self.header_actions(files, locale, cx);
                let diff = LineComments::wire(&files.comments, Diff::new(&files.state), Vec::new(), |_, _, _| div().into_any_element(), cx)
                    .render_header_suffix(actions);
                div()
                    .flex_1()
                    .min_h_0()
                    .flex()
                    .flex_col()
                    .when(files.truncated, |body| {
                        body.child(note(
                            pick(locale, "A comparação é extensa e foi abreviada.", "This large comparison was shortened."),
                            &theme,
                        ))
                    })
                    .child(div().flex_1().min_h_0().child(diff.size_full()))
                    .into_any_element()
            }
            (None, None) if self.is_loading => note(pick(locale, "Carregando alterações…", "Loading changes…"), &theme).into_any_element(),
            (None, None) if !self.has_checkpoints => note(
                pick(
                    locale,
                    "As alterações aparecem em projetos Git: o CodeBun guarda um checkpoint a cada pedido.",
                    "Changes show up in Git projects: CodeBun keeps a checkpoint for every request.",
                ),
                &theme,
            )
            .into_any_element(),
            (None, None) => note(pick(locale, "Nenhum arquivo alterado nesta sessão.", "No files changed in this session."), &theme).into_any_element(),
        };
        div().size_full().flex().flex_col().child(summary).child(body)
    }
}

#[cfg(test)]
mod tests {
    use super::{RepositoryPatch, WorkspaceFolder, earliest_checkpoint_per_root, parse_patches};
    use serde_json::json;

    #[test]
    fn the_session_compares_from_the_first_checkpoint_of_each_root() {
        let listed = [
            json!({ "rootId": "a", "ref": "a3", "number": 3 }),
            json!({ "rootId": "b", "ref": "b2", "number": 2 }),
            json!({ "rootId": "a", "ref": "a1", "number": 1 }),
            json!({ "rootId": "a", "ref": "a2", "number": 2 }),
        ];
        let earliest = earliest_checkpoint_per_root(&listed);
        let refs: Vec<&str> = earliest.iter().map(|checkpoint| checkpoint["ref"].as_str().unwrap()).collect();
        assert_eq!(refs, ["a1", "b2"]);
    }

    #[test]
    fn changed_files_keep_their_place_on_disk() {
        let patch = "diff --git a/docs/flow.mmd b/docs/flow.mmd\n--- a/docs/flow.mmd\n+++ b/docs/flow.mmd\n@@ -1 +1,2 @@\n graph TD\n+A-->B\n";
        let folders = vec![WorkspaceFolder { path: "/w/app".into(), label: String::new() }];
        let parsed = parse_patches(vec![RepositoryPatch { repository: "/w/app".into(), folders, patch: patch.into(), truncated: true }]);
        assert_eq!(parsed.files.len(), 1);
        assert!(parsed.truncated);
        assert_eq!(parsed.absolute_paths.get("docs/flow.mmd").map(String::as_str), Some("/w/app/docs/flow.mmd"));
    }

    #[test]
    fn folders_see_only_their_own_files_named_apart() {
        let patch = "diff --git a/web/README.md b/web/README.md\n--- a/web/README.md\n+++ b/web/README.md\n@@ -1 +1 @@\n-a\n+b\n\
diff --git a/api/README.md b/api/README.md\n--- a/api/README.md\n+++ b/api/README.md\n@@ -1 +1 @@\n--- a/x\n+b\n\
diff --git a/tools/run.sh b/tools/run.sh\n--- a/tools/run.sh\n+++ b/tools/run.sh\n@@ -1 +1 @@\n-a\n+b\n";
        let folders = vec![
            WorkspaceFolder { path: "/repo/web".into(), label: "web".into() },
            WorkspaceFolder { path: "/repo/api".into(), label: "pricing-api".into() },
        ];
        let parsed = parse_patches(vec![RepositoryPatch { repository: "/repo".into(), folders, patch: patch.into(), truncated: false }]);
        let paths: Vec<&str> = parsed.files.iter().map(|file| file.path().as_ref()).collect();
        assert_eq!(paths, ["web/README.md", "pricing-api/README.md"]);
        assert_eq!(parsed.absolute_paths.get("pricing-api/README.md").map(String::as_str), Some("/repo/api/README.md"));
        assert_eq!(parsed.files[1].deletions(), 1);
    }

    #[test]
    fn a_patch_cut_mid_hunk_still_lists_its_files() {
        let patch = "diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1,3 +1,3 @@\n-one\n+uno\n";
        let folders = vec![WorkspaceFolder { path: "/w".into(), label: "app".into() }];
        let parsed = parse_patches(vec![RepositoryPatch { repository: "/w".into(), folders, patch: patch.into(), truncated: true }]);
        assert_eq!(parsed.files.len(), 1);
        assert_eq!(parsed.absolute_paths.get("app/a.rs").map(String::as_str), Some("/w/a.rs"));
    }
}
