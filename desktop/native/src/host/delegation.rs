use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Task {
    pub id: String,
    pub name: Option<String>,
    pub parent_id: String,
    pub engine: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub prompt: String,
    pub state: String,
    pub live_browser: bool,
    pub isolated: bool,
    pub machine_name: Option<String>,
    pub execution_target: Option<String>,
    pub escalated_to: Option<String>,
    pub recovery_id: Option<String>,
    pub placement_reason: Option<String>,
    pub transfer_bytes: Option<u64>,
    pub outcome: Option<Outcome>,
    pub history: Vec<ExecutionEvent>,
    pub editing: bool,
    pub created_at: String,
    pub updated_at: String,
    pub started_at: Option<String>,
    pub completed_at: Option<String>,
    pub change_set: Option<ChangeSet>,
    pub review: Option<Review>,
    pub group: Option<String>,
    pub discarded: bool,
    pub root_id: String,
    pub result: Option<String>,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ExecutionEvent {
    pub at: String,
    pub state: String,
    pub target: Option<String>,
    pub reason: Option<String>,
    pub bytes: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Outcome {
    pub verdict: String,
    pub checks: Vec<Verification>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Verification {
    pub command: String,
    pub passed: bool,
    pub output: Option<String>,
    pub origin: String,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct ChangeSet {
    pub status: String,
    pub error: Option<String>,
    pub repository: String,
    pub worktree: String,
    pub baseline: String,
    pub result_commit: Option<String>,
    pub setup_log: Option<String>,
    pub worktree_finish_log: Option<String>,
    pub did_worktree_finish_fail: Option<bool>,
    pub patch: Option<String>,
    pub evidence: Vec<String>,
    pub files_changed: Option<u64>,
    pub lines_added: Option<u64>,
    pub lines_removed: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Review {
    pub delta: Option<String>,
    pub review_target: String,
    pub findings: Vec<Finding>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Finding {
    pub id: String,
    pub severity: String,
    pub file: Option<String>,
    pub line: Option<u64>,
    pub title: String,
    pub explanation: String,
    pub state: String,
}

impl Finding {
    pub fn settled(&self) -> bool {
        !matches!(self.state.as_str(), "open" | "fixing")
    }
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct NativeAgent {
    pub id: String,
    pub actor_id: String,
    pub engine: String,
    pub name: Option<String>,
    pub title: String,
    pub state: String,
    pub detail: Option<String>,
    pub started_at: i64,
    pub updated_at: i64,
}

pub fn read_snapshot_list<T: DeserializeOwned>(snapshot: &Value, pointer: &str) -> Vec<T> {
    let entries = snapshot.pointer(pointer).and_then(Value::as_array);
    entries.into_iter().flatten().filter_map(|value| T::deserialize(value).ok()).collect()
}

pub fn is_active(task: &Task) -> bool {
    matches!(task.state.as_str(), "starting" | "running" | "waiting" | "cancelling")
}

pub fn latest_review<'a>(tasks: &'a [Task], review_target: &str, root_id: Option<&str>) -> Option<&'a Task> {
    let mut latest: Option<&Task> = None;
    for task in tasks {
        if task.review.as_ref().is_some_and(|review| review.review_target == review_target)
            && (review_target != "local" || Some(task.root_id.as_str()) == root_id)
            && latest.is_none_or(|latest| task.created_at > latest.created_at)
        {
            latest = Some(task);
        }
    }
    latest
}
