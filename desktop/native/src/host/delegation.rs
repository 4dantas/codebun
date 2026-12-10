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
    pub files_changed: Option<u64>,
    pub lines_added: Option<u64>,
    pub lines_removed: Option<u64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Review {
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
        matches!(self.state.as_str(), "fixed" | "invalid")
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
