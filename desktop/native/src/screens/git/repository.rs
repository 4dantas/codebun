use gpui_kit::component::diff::{DiffFile, DiffLinePosition, DiffSide};
use serde::Deserialize;
use serde_json::Value;

pub fn parse_nullable<T: serde::de::DeserializeOwned>(response: Value) -> Result<Option<T>, String> {
    serde_json::from_value(response).map_err(|error| error.to_string())
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub path: String,
    pub index: String,
    pub worktree: String,
    pub conflict: bool,
    pub kind: Option<ChangeKind>,
    #[serde(default)]
    pub has_submodule_commit_change: bool,
}

impl Change {
    pub fn is_staged(&self) -> bool {
        !self.conflict && self.index != " " && self.index != "?"
    }
    pub fn is_unstaged(&self) -> bool {
        self.conflict || self.worktree != " " || self.index == "?"
    }
    pub fn belongs_to_group(&self, is_staged_group: bool) -> bool {
        if is_staged_group { self.is_staged() } else { self.is_unstaged() }
    }

    pub fn can_stage(&self) -> bool {
        match self.kind {
            Some(ChangeKind::NestedRepository) => false,
            Some(ChangeKind::Submodule) => self.has_submodule_commit_change || self.conflict,
            None => true,
        }
    }

    pub fn can_discard(&self) -> bool {
        !self.conflict && self.kind.is_none()
    }

    pub fn file_name_and_directory(&self) -> (&str, Option<&str>) {
        let path = self.path.trim_end_matches('/');
        path.rsplit_once('/').map_or((path, None), |(directory, name)| (name, Some(directory)))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ChangeKind {
    NestedRepository,
    Submodule,
}

impl ChangeKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::NestedRepository => "nestedRepository",
            Self::Submodule => "submodule",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum ConflictTarget {
    All,
    File(String),
}

impl ConflictTarget {
    pub(super) fn matches(&self, change: &Change) -> bool {
        change.conflict && match self {
            Self::All => true,
            Self::File(path) => change.path == *path,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSession {
    pub id: String,
    pub action: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Status {
    pub root: String,
    pub branch: String,
    pub head: Option<String>,
    pub changes: Vec<Change>,
    pub operation: Option<Operation>,
    pub tracking: Option<Tracking>,
    pub can_publish: bool,
    #[serde(rename = "hasGitHubCli")]
    pub has_github_cli: bool,
    pub ai_session: Option<AiSession>,
}

impl Status {
    pub(super) fn has_conflicts(&self) -> bool {
        self.changes.iter().any(|change| change.conflict)
    }

    pub(super) fn staged_count(&self) -> usize {
        self.changes.iter().filter(|change| change.is_staged()).count()
    }

    pub(super) fn has_committable_changes(&self, is_amending: bool) -> bool {
        match self.operation {
            Some(Operation::Merge) => !is_amending,
            Some(_) => false,
            None => is_amending || self.changes.iter().any(Change::is_staged),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Operation {
    Merge,
    Rebase,
    CherryPick,
    Revert,
}

impl Operation {
    pub fn label(self) -> &'static str {
        match self {
            Self::Merge => "mergeInProgress",
            Self::Rebase => "rebaseInProgress",
            Self::CherryPick => "cherryPickInProgress",
            Self::Revert => "revertInProgress",
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct Tracking {
    pub ahead: u64,
    pub behind: u64,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RepositorySummary {
    pub root_id: String,
    pub branch: Option<String>,
    pub changes: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Patch {
    pub patch: String,
    pub hunks: Vec<String>,
    #[serde(default)]
    pub is_too_large: bool,
}

#[derive(Deserialize)]
pub struct Branch {
    pub name: String,
    pub current: bool,
    pub merged: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeTask {
    pub id: String,
    pub title: String,
    pub is_active: bool,
}

#[derive(Deserialize)]
pub struct Worktree {
    pub path: String,
    pub head: String,
    pub branch: Option<String>,
    pub main: bool,
    pub current: bool,
    pub locked: bool,
    pub task: Option<WorktreeTask>,
}

#[derive(Deserialize)]
pub struct Commit {
    pub hash: String,
    pub author: String,
    pub date: String,
    pub subject: String,
    pub path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Stash {
    pub stash_reference: String,
    pub hash: String,
    pub subject: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub head_ref_name: String,
    pub base_ref_name: String,
}

#[derive(Deserialize)]
pub struct Check {
    pub name: String,
    pub state: String,
    #[serde(default)]
    pub link: String,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum RawLineKind {
    Added,
    Removed,
    HunkHeader,
    Other,
}

pub(super) fn raw_diff_line_kinds(patch: &str) -> impl Iterator<Item = (&str, RawLineKind)> {
    let mut marker_columns = 0;
    patch.lines().map(move |line| {
        if line.starts_with("diff ") {
            marker_columns = 0;
        }
        if line.starts_with("@@") {
            marker_columns = line.chars().take_while(|&mark| mark == '@').count().saturating_sub(1);
            return (line, RawLineKind::HunkHeader);
        }
        let markers = line.get(..marker_columns).unwrap_or_default();
        let kind = match () {
            () if markers.contains('+') => RawLineKind::Added,
            () if markers.contains('-') => RawLineKind::Removed,
            () => RawLineKind::Other,
        };
        (line, kind)
    })
}

#[derive(Clone, Debug, Deserialize)]
pub struct Finding {
    pub id: String,
    pub severity: String,
    #[serde(default)]
    pub file: String,
    pub line: Option<u64>,
    pub title: String,
    pub explanation: String,
    pub state: String,
}

impl Finding {
    pub fn is_settled(&self) -> bool {
        matches!(self.state.as_str(), "fixed" | "invalid")
    }
}

#[derive(Clone, Debug)]
pub struct Review {
    pub id: String,
    pub state: String,
    pub findings: Vec<Finding>,
}

impl Review {
    pub fn is_running(&self) -> bool {
        !matches!(self.state.as_str(), "completed" | "failed" | "cancelled")
    }
}

pub fn latest_local_review(snapshot: &Value, root_id: &str) -> Option<Review> {
    let review_task = snapshot["tasks"]
        .as_array()?
        .iter()
        .filter(|task| task["review"]["reviewTarget"] == "local" && task["rootId"] == root_id)
        .max_by_key(|task| task["createdAt"].as_str().unwrap_or_default())?;
    let mut findings: Vec<Finding> =
        serde_json::from_value(review_task["review"]["findings"].clone()).unwrap_or_default();
    findings.sort_by_key(Finding::is_settled);
    Some(Review {
        id: review_task["id"].as_str().unwrap_or_default().to_owned(),
        state: review_task["state"].as_str().unwrap_or_default().to_owned(),
        findings,
    })
}

pub fn ai_session_state(snapshot: &Value, session_id: Option<&str>) -> &'static str {
    let Some(session_id) = session_id else { return "aiRequested" };
    let background_session = snapshot["background"]
        .as_array()
        .and_then(|sessions| sessions.iter().find(|session| session["id"] == session_id));
    if let Some(session) = background_session {
        return if session["waiting"] == true { "aiWaiting" } else { "aiRunning" };
    }
    let has_pending_permissions = snapshot["permissions"].as_array().is_some_and(|permissions| !permissions.is_empty());
    let is_main_busy = snapshot.pointer("/principal/busy") == Some(&Value::Bool(true));
    if snapshot.pointer("/conversation/id").and_then(Value::as_str) == Some(session_id)
        && (is_main_busy || has_pending_permissions)
    {
        return if has_pending_permissions { "aiWaiting" } else { "aiRunning" };
    }
    "aiRequested"
}

pub fn initial_selection(changes: &[Change]) -> Option<(String, bool)> {
    let preferred_change = changes.iter().find(|change| change.is_unstaged()).or_else(|| changes.first())?;
    let is_staged = !preferred_change.is_unstaged();
    Some((preferred_change.path.clone(), is_staged))
}

pub fn follow_selection(changes: &[Change], previous_selection: Option<(String, bool)>) -> Option<(String, bool)> {
    let (path, was_staged) = previous_selection?;
    let selected_change = changes.iter().find(|change| change.path == path)?;
    let is_staged = match was_staged {
        true if !selected_change.is_staged() && selected_change.is_unstaged() => false,
        false if !selected_change.is_unstaged() && selected_change.is_staged() => true,
        unchanged => unchanged,
    };
    Some((path, is_staged))
}

fn parse_hunk_range(range: &str) -> Option<(usize, usize)> {
    let mut start_and_count = range.get(1..)?.split(',');
    let start_line = start_and_count.next()?.parse().ok()?;
    let line_count = start_and_count.next().map_or(Some(1), |count| count.parse().ok())?;
    Some((start_line, line_count))
}

pub fn hunk_button_position(file: &DiffFile, hunk: &str) -> Option<DiffLinePosition> {
    let header = hunk.lines().find(|line| line.starts_with("@@ "))?;
    let mut ranges = header[3..].split(' ');
    let (original_start, _) = parse_hunk_range(ranges.next()?)?;
    let (modified_start, modified_count) = parse_hunk_range(ranges.next()?)?;
    let (side, line) = if modified_count > 0 {
        (DiffSide::Modified, modified_start)
    } else {
        (DiffSide::Original, original_start)
    };
    Some(DiffLinePosition::new(file.path().clone(), side, line))
}
