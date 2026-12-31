use super::*;

pub fn live_current_state(snapshot: &Value) -> CurrentSessionLive {
    let Some(main) = snapshot.get("principal") else {
        return CurrentSessionLive::default();
    };
    let waiting = snapshot
        .get("permissions")
        .and_then(Value::as_array)
        .is_some_and(|perms| !perms.is_empty());
    let main_busy = main.get("busy").and_then(Value::as_bool).unwrap_or(false);
    let main_state = main.get("state").and_then(Value::as_str).unwrap_or("");
    let main_active = matches!(
        main_state,
        "starting" | "running" | "waiting" | "cancelling"
    );
    let native_running = snapshot
        .get("nativeAgents")
        .and_then(Value::as_array)
        .is_some_and(|agents| {
            agents
                .iter()
                .any(|agent| agent.get("state").and_then(Value::as_str) == Some("running"))
        });
    let queue_active = snapshot
        .get("queue")
        .and_then(Value::as_array)
        .is_some_and(|questions| !questions.is_empty())
        && !snapshot
            .get("queuePaused")
            .and_then(Value::as_bool)
            .unwrap_or(false);
    let tasks_active = snapshot
        .get("tasks")
        .and_then(Value::as_array)
        .is_some_and(|tasks| {
            tasks.iter().any(|task| {
                matches!(
                    task.get("state").and_then(Value::as_str),
                    Some("queued" | "starting" | "running" | "waiting" | "cancelling")
                )
            })
        });

    let has_principal_activity = waiting || main_busy || main_active;
    let running = has_principal_activity || native_running || queue_active || tasks_active;
    if !running {
        let state = SessionState::parse(snapshot["sessionState"].as_str());
        return CurrentSessionLive {
            state: state.filter(|state| !state.is_active()).unwrap_or(SessionState::Idle),
            ..CurrentSessionLive::default()
        };
    }

    CurrentSessionLive {
        state: if waiting { SessionState::Waiting } else { SessionState::Running },
        started_at: earliest_session_start(snapshot, main, main_busy).map(format_iso_utc),
        finished_at: None,
    }
}

fn earliest_session_start(snapshot: &Value, main: &Value, main_busy: bool) -> Option<i64> {
    let mut earliest_start_ms: Option<i64> = None;
    let mut keep_earliest = |started_ms: i64| {
        earliest_start_ms = Some(earliest_start_ms.map_or(started_ms, |earliest| earliest.min(started_ms)));
    };

    if main_busy && let Some(started_ms) = main.get("startedAt").and_then(Value::as_i64) {
        keep_earliest(started_ms);
    }
    if let Some(tasks) = snapshot.get("tasks").and_then(Value::as_array) {
        for task in tasks {
            if matches!(
                task.get("state").and_then(Value::as_str),
                Some("queued" | "starting" | "running" | "waiting" | "cancelling")
            ) {
                let iso = task
                    .get("startedAt")
                    .and_then(Value::as_str)
                    .or_else(|| task.get("createdAt").and_then(Value::as_str));
                if let Some(started_ms) = iso.and_then(parse_iso_ms) {
                    keep_earliest(started_ms);
                }
            }
        }
    }
    if let Some(agents) = snapshot.get("nativeAgents").and_then(Value::as_array) {
        for agent in agents {
            if agent.get("state").and_then(Value::as_str) == Some("running")
                && let Some(started_ms) = agent.get("startedAt").and_then(Value::as_i64)
            {
                keep_earliest(started_ms);
            }
        }
    }

    earliest_start_ms
}

#[derive(Clone, Debug, PartialEq)]
pub struct SidebarSnapshot {
    pub(crate) agents: Arc<crate::design::agents::Agents>,
    pub locale: String,
    pub conversation_id: Option<String>,
    pub workspace_id: String,
    pub workspace_name: String,
    pub workspace_source: Option<String>,
    pub workspace_active_root_id: Option<String>,
    pub workspace_folders: Vec<WorkspaceFolder>,
    pub switching: bool,
    pub current_live: CurrentSessionLive,
    pub background: Vec<BackgroundSession>,
    pub(crate) failed_background_sessions: HashSet<String>,
    pub projects: Vec<ProjectSummary>,
    pub project_spaces: ProjectSpaces,
}

impl Default for SidebarSnapshot {
    fn default() -> Self {
        Self {
            agents: Arc::default(),
            locale: "en".to_owned(),
            conversation_id: None,
            workspace_id: String::new(),
            workspace_name: "CodeBun".to_owned(),
            workspace_source: None,
            workspace_active_root_id: None,
            workspace_folders: Vec::new(),
            switching: false,
            current_live: CurrentSessionLive::default(),
            background: Vec::new(),
            failed_background_sessions: HashSet::new(),
            projects: Vec::new(),
            project_spaces: ProjectSpaces::default(),
        }
    }
}

impl SidebarSnapshot {
    pub(super) fn is_in_independent_workspace(&self) -> bool {
        self.workspace_id == Model::INDEPENDENT_WORKSPACE_ID
    }

    pub fn from_store(store: &Store) -> Self {
        let snapshot = &store.snapshot;
        if !snapshot.is_object() {
            return Self::default();
        }
        let workspace = snapshot.pointer("/conversation/workspace");
        let workspace_id = workspace
            .and_then(|workspace| workspace.get("id"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_owned();
        let workspace_name = workspace
            .and_then(|workspace| workspace.get("name"))
            .and_then(Value::as_str)
            .filter(|name| !name.is_empty())
            .unwrap_or("CodeBun")
            .to_owned();
        let workspace_source = workspace
            .and_then(|workspace| workspace.get("source"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let workspace_active_root_id = workspace
            .and_then(|workspace| workspace.get("activeRootId"))
            .and_then(Value::as_str)
            .map(str::to_owned);
        let workspace_folders = workspace
            .and_then(|workspace| workspace.get("folders"))
            .and_then(|folders| serde_json::from_value::<Vec<WorkspaceFolder>>(folders.clone()).ok())
            .unwrap_or_default();
        let background = snapshot
            .get("background")
            .and_then(|sessions| serde_json::from_value::<Vec<BackgroundSession>>(sessions.clone()).ok())
            .unwrap_or_default();
        let projects = snapshot
            .get("projects")
            .and_then(|projects| serde_json::from_value::<Vec<ProjectSummary>>(projects.clone()).ok())
            .unwrap_or_default();

        Self {
            agents: store.agents.clone(),
            locale: store.locale().to_owned(),
            conversation_id: store.conversation_id().map(str::to_owned),
            workspace_id,
            workspace_name,
            workspace_source,
            workspace_active_root_id,
            workspace_folders,
            switching: snapshot
                .get("switching")
                .and_then(Value::as_bool)
                .unwrap_or(false),
            current_live: live_current_state(snapshot),
            background,
            failed_background_sessions: snapshot["failedBackgroundSessions"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|id| id.as_str().map(str::to_owned))
                .collect(),
            projects,
            project_spaces: serde_json::from_value(snapshot["projectSpaces"].clone()).unwrap_or_default(),
        }
    }
}
