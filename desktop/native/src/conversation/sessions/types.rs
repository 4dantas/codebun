use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionState {
    Idle,
    Running,
    Waiting,
    Finished,
}

impl SessionState {
    pub fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("idle") => Some(Self::Idle),
            Some("running") => Some(Self::Running),
            Some("waiting") => Some(Self::Waiting),
            Some("finished") => Some(Self::Finished),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionFilter {
    All,
    Working,
    Waiting,
    Finished,
    Archived,
}

impl SessionFilter {
    pub(super) const ALL: [Self; 5] = [Self::All, Self::Working, Self::Waiting, Self::Finished, Self::Archived];
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionGrouping {
    Folder,
    Project,
    Agent,
    Date,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionFolder {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SessionGroup<T> {
    pub key: String,
    pub label: Option<String>,
    pub folder: bool,
    pub sessions: Vec<T>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct BackgroundSession {
    pub workspace_id: String,
    pub id: String,
    pub title: String,
    pub engine: String,
    pub workspace: String,
    #[serde(default)]
    pub workspace_path: Option<String>,
    #[serde(default)]
    pub waiting: bool,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CurrentSessionLive {
    pub state: SessionState,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
}

impl Default for CurrentSessionLive {
    fn default() -> Self {
        Self {
            state: SessionState::Idle,
            started_at: None,
            finished_at: None,
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct ResolvedSession {
    pub id: String,
    pub title: String,
    pub engine: String,
    pub created_at: String,
    pub current: bool,
    pub held_elsewhere: bool,
    pub folder: Option<String>,
    pub project: Option<String>,
    pub running: bool,
    pub waiting: bool,
    pub state: SessionState,
    pub started_at: Option<String>,
    pub updated_at: Option<String>,
    pub finished_at: Option<String>,
    pub unseen: bool,
    pub starred: bool,
    pub archived: bool,
}

impl ResolvedSession {
    pub fn is_held_locked(&self) -> bool {
        self.held_elsewhere && !self.running
    }

    pub fn display_time_iso(&self) -> &str {
        self.finished_at
            .as_deref()
            .or(self.updated_at.as_deref())
            .unwrap_or(self.created_at.as_str())
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct MergedSessions {
    pub here: Vec<ResolvedSession>,
    pub elsewhere: Vec<BackgroundSession>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFolder {
    pub id: String,
    pub name: String,
    pub path: String,
    #[serde(default)]
    pub available: bool,
    #[serde(default)]
    pub repository: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSummary {
    pub path: String,
    pub workspace_id: String,
    pub name: String,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub current: bool,
}
