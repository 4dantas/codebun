use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionState {
    Idle,
    Running,
    Waiting,
    Finished,
    Failed,
}

impl SessionState {
    pub fn is_active(self) -> bool {
        matches!(self, Self::Running | Self::Waiting)
    }

    pub fn parse(value: Option<&str>) -> Option<Self> {
        match value {
            Some("idle") => Some(Self::Idle),
            Some("running") => Some(Self::Running),
            Some("waiting") => Some(Self::Waiting),
            Some("finished") => Some(Self::Finished),
            Some("failed") => Some(Self::Failed),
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
    Snoozed,
}

impl SessionFilter {
    pub(super) const ALL: [Self; 6] = [Self::All, Self::Working, Self::Waiting, Self::Finished, Self::Archived, Self::Snoozed];

    pub fn label(self, locale: &str) -> &'static str {
        match self {
            Self::All => pick(locale, "Todas", "All"),
            Self::Working => pick(locale, "Trabalhando", "Working"),
            Self::Waiting => pick(locale, "Aguardando você", "Waiting for you"),
            Self::Finished => pick(locale, "Concluídas", "Done"),
            Self::Archived => pick(locale, "Arquivadas", "Archived"),
            Self::Snoozed => pick(locale, "Adiadas", "Snoozed"),
        }
    }

    pub(super) fn permits_content_search(self) -> bool {
        self == Self::All
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionGrouping {
    Folder,
    Project,
    Agent,
    Date,
}

pub use crate::host::store::SessionFolder;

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
    pub snoozed: bool,
    pub snoozed_until: Option<String>,
    pub needs_you: bool,
}

impl ResolvedSession {
    pub fn is_held_locked(&self) -> bool {
        self.held_elsewhere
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
    pub missing: bool,
    #[serde(default)]
    pub current: bool,
}

impl ProjectSummary {
    pub(super) fn accepts_sessions(&self) -> bool {
        !self.archived && !self.missing
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionHome {
    pub workspace_id: String,
    pub path: String,
}

impl SessionHome {
    pub(super) fn independent() -> Self {
        Self {
            workspace_id: Model::INDEPENDENT_WORKSPACE_ID.to_owned(),
            path: Model::INDEPENDENT_SESSIONS_PATH.to_owned(),
        }
    }

    pub(super) fn of_project(project: &ProjectSummary) -> Self {
        Self { workspace_id: project.workspace_id.clone(), path: project.path.clone() }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum SidebarSection {
    Sessions,
    Projects,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSpaces {
    pub selected_id: String,
    #[serde(default)]
    pub current_id: String,
    pub spaces: Vec<ProjectSpace>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProjectSpace {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub color: String,
    pub workspace_ids: Vec<String>,
    pub waiting: bool,
    #[serde(default)]
    pub can_open: bool,
}
