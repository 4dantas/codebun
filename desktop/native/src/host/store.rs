mod transcript;

use serde::Deserialize;
use serde::de::Error as _;
use serde_json::{Map, Value};
use std::collections::HashMap;
use std::sync::Arc;

use crate::design::agents::Agents;
use crate::host::pressure::HostPressure;

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SentMention {
    pub name: String,
    pub text: String,
    pub machine_kind: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    pub id: i64,
    pub conversation_id: String,
    pub actor_id: String,
    pub role: String,
    pub text: String,
    #[serde(default)]
    pub mentions: Vec<SentMention>,
    #[serde(default)]
    pub engine: Option<String>,
    #[serde(default)]
    pub sender: Option<Value>,
    #[serde(alias = "at")]
    pub recorded_at: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptDelta {
    pub conversation_id: String,
    pub reset: bool,
    pub rows: Vec<Message>,
    #[serde(default)]
    pub first_visible_message_id: Option<i64>,
    #[serde(default)]
    pub sequence: Option<u64>,
    #[serde(default)]
    pub appends: Vec<TranscriptAppend>,
    #[serde(default)]
    pub has_earlier: Option<bool>,
}

#[derive(Debug, Deserialize)]
pub struct TranscriptAppend {
    pub id: i64,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionSummary {
    pub id: String,
    pub title: String,
    pub engine: String,
    pub created_at: String,
    pub current: bool,
    pub held_elsewhere: bool,
    #[serde(default)]
    pub folder: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub running: Option<bool>,
    #[serde(default)]
    pub waiting: Option<bool>,
    #[serde(default)]
    pub state: Option<String>,
    #[serde(default)]
    pub started_at: Option<String>,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub finished_at: Option<String>,
    #[serde(default)]
    pub unseen: Option<bool>,
    #[serde(default)]
    pub starred: Option<bool>,
    #[serde(default)]
    pub archived: Option<bool>,
    #[serde(default)]
    pub snoozed: Option<bool>,
    #[serde(default)]
    pub snoozed_until: Option<String>,
    #[serde(default)]
    pub needs_you: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionsDelta {
    pub workspace_id: String,
    pub reset: bool,
    pub ids: Vec<String>,
    pub rows: Vec<SessionSummary>,
}

#[derive(Default)]
pub struct Sessions {
    pub workspace_id: String,
    rows_by_id: HashMap<String, Arc<SessionSummary>>,
    pub list: Vec<Arc<SessionSummary>>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Changed {
    pub snapshot: bool,
    pub transcript: bool,
    pub sessions: bool,
    pub ui: bool,
    pub pressure: bool,
    pub transcript_resync: bool,
}

impl Changed {
    pub fn add(&mut self, changes: Changed) {
        self.snapshot |= changes.snapshot;
        self.transcript |= changes.transcript;
        self.sessions |= changes.sessions;
        self.ui |= changes.ui;
        self.pressure |= changes.pressure;
        self.transcript_resync |= changes.transcript_resync;
    }
}

const FEATURE_CATALOG_KEYS: [&str; 3] = ["featureManifests", "features", "locale"];

fn changes_feature_catalog(delta: &Map<String, Value>, snapshot: &Value) -> bool {
    FEATURE_CATALOG_KEYS.iter().any(|key| delta.get(*key).is_some_and(|incoming| incoming != &snapshot[*key]))
}

fn system_locale(read_environment: impl Fn(&str) -> Option<String>) -> &'static str {
    let language = ["LC_ALL", "LC_MESSAGES", "LANG"].into_iter()
        .filter_map(read_environment)
        .find(|language| !language.is_empty());
    crate::design::i18n::detect_locale(language.as_deref().unwrap_or_default())
}

#[derive(Default)]
pub struct Store {
    pub snapshot: Value,
    pub agents: Arc<Agents>,
    pub feature_catalog_revision: u64,
    pub rows: Vec<Arc<Message>>,
    pub(crate) transcript_sequence: Option<u64>,
    pub(crate) is_transcript_resync_pending: bool,
    pub has_earlier_messages: bool,
    pub sessions: Option<Sessions>,
    pub host_pressure: Option<Arc<HostPressure>>,
    pub ui: Ui,
}

#[derive(Clone, Debug, PartialEq)]
pub struct AutopilotPanel {
    pub screen_id: String,
    pub maximized: bool,
}

pub(crate) fn list_autopilot_screens<'snapshot>(snapshot: &'snapshot Value, conversation_id: &'snapshot str) -> impl Iterator<Item = &'snapshot Value> {
    snapshot["autopilotScreens"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |screen| !conversation_id.is_empty() && screen["conversationId"] == conversation_id)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Ui {
    pub view: String,
    pub orchestrator_tab: Option<String>,
    pub settings_section: Option<String>,
    pub sidebar: bool,
    pub inspector: bool,
    pub autopilot: Option<AutopilotPanel>,
    pub panel: bool,
    pub panel_tab: Option<String>,
    pub task_id: Option<String>,
    pub palette: bool,
    pub remote: bool,
}

impl Ui {
    fn close_project_panels(&mut self) -> bool {
        let should_close_bottom_panel = match self.panel_tab.as_deref() {
            None => self.panel,
            Some("commands" | "containers") => true,
            Some(_) => false,
        };
        let has_changes = self.inspector || self.task_id.is_some() || should_close_bottom_panel;
        self.inspector = false;
        self.autopilot = None;
        self.task_id = None;
        if should_close_bottom_panel {
            self.panel = false;
            self.panel_tab = None;
        }
        has_changes
    }
}

impl Default for Ui {
    fn default() -> Self {
        let env = |name| std::env::var(name).ok().filter(|value: &String| !value.is_empty());
        let raw_view = env("CODEBUN_UI_VIEW").unwrap_or_else(|| "agent".into());
        let raw_settings = env("CODEBUN_UI_SETTINGS");
        let redirects_to_execution = raw_view == "settings" && raw_settings.as_deref() == Some("execution");
        let panel = env("CODEBUN_UI_PANEL");
        Self {
            view: if redirects_to_execution { "orchestrator".into() } else { raw_view },
            orchestrator_tab: env("CODEBUN_UI_ORCHESTRATOR").or_else(|| redirects_to_execution.then(|| "execution".into())),
            settings_section: if redirects_to_execution { None } else { raw_settings },
            sidebar: true,
            autopilot: None,
            inspector: env("CODEBUN_UI_INSPECTOR").is_some(),
            panel: panel.is_some(),
            panel_tab: panel.filter(|tab| tab != "terminal"),
            task_id: None,
            palette: env("CODEBUN_UI_PALETTE").is_some(),
            remote: false,
        }
    }
}

pub struct WorkspaceScope<'a> {
    workspace: &'a Value,
}

impl<'a> WorkspaceScope<'a> {
    pub fn read(snapshot: &'a Value) -> Self {
        Self { workspace: &snapshot["conversation"]["workspace"] }
    }

    pub fn id(&self) -> &str {
        self.workspace["id"].as_str().unwrap_or_default()
    }

    pub fn active_root_id(&self) -> &str {
        self.workspace["activeRootId"].as_str().unwrap_or_default()
    }

    pub fn terminal_scope(&self) -> &str {
        match self.id() {
            super::model::Model::INDEPENDENT_WORKSPACE_ID => self.active_root_id(),
            workspace_id => workspace_id,
        }
    }

    pub fn folders_value(&self) -> Option<&Value> {
        self.workspace.get("folders")
    }

    pub fn folders(&self) -> &[Value] {
        self.folders_value().and_then(Value::as_array).map_or(&[], Vec::as_slice)
    }

    pub fn active_folder(&self) -> Option<&Value> {
        self.folders().iter().find(|folder| folder["id"] == self.workspace["activeRootId"])
    }
}

impl Store {
    pub fn workspace_scope(&self) -> WorkspaceScope<'_> {
        WorkspaceScope::read(&self.snapshot)
    }

    pub fn ready(&mut self, ready_reply: Value) -> Result<Changed, serde_json::Error> {
        #[derive(Deserialize)]
        struct ReadyReply {
            snapshot: Map<String, Value>,
            transcript: Option<TranscriptDelta>,
            sessions: Option<SessionsDelta>,
        }

        let ReadyReply { snapshot, transcript, sessions } = serde_json::from_value(ready_reply)?;
        let conversation_id = snapshot.get("conversation").and_then(|conversation| conversation["id"].as_str());
        if transcript.as_ref().is_some_and(|delta| {
            !delta.appends.is_empty() || conversation_id.is_some_and(|id| id != delta.conversation_id)
        }) {
            return Err(serde_json::Error::custom("invalid ready transcript"));
        }
        let mut changed = self.apply_snapshot(snapshot, true);
        if let Some(mut transcript) = transcript {
            transcript.reset = true;
            changed.transcript |= self.merge_transcript(transcript);
        }
        if let Some(sessions) = sessions {
            self.apply_sessions(sessions);
            changed.sessions = true;
        }
        Ok(changed)
    }

    pub fn event(&mut self, name: &str, payload: Value) -> Result<Changed, serde_json::Error> {
        Ok(match name {
            "snapshot" => match payload {
                Value::Object(delta) => self.apply_snapshot(delta, false),
                _ => Changed::default(),
            },
            "transcript" => self.apply_transcript(serde_json::from_value(payload)?),
            "sessions" => {
                self.apply_sessions(serde_json::from_value(payload)?);
                Changed { sessions: true, ..Changed::default() }
            }
            "hostPressure" => {
                self.host_pressure = serde_json::from_value::<Option<HostPressure>>(payload)?.map(Arc::new);
                Changed { pressure: true, ..Changed::default() }
            }
            _ => Changed::default(),
        })
    }

    pub fn apply_snapshot(&mut self, mut delta: Map<String, Value>, should_replace_snapshot: bool) -> Changed {
        if !should_replace_snapshot && self.snapshot.is_null() && !delta.contains_key("version") {
            return Changed::default();
        }
        let workspace_id = |snapshot: &Value| snapshot.pointer("/conversation/workspace/id").cloned();
        let previous_workspace_id = workspace_id(&self.snapshot);
        let previous_panel_scope = (should_replace_snapshot || delta.contains_key("conversation"))
            .then(|| self.workspace_scope().terminal_scope().to_owned());
        let previous_conversation = self.conversation_id().map(str::to_owned);
        if should_replace_snapshot || changes_feature_catalog(&delta, &self.snapshot) {
            self.feature_catalog_revision += 1;
        }
        if should_replace_snapshot || delta.get("plugins").is_some_and(|plugins| plugins != &self.snapshot["plugins"]) {
            let agents = Agents::read(delta.get("plugins").unwrap_or(&Value::Null));
            if agents != *self.agents {
                self.agents = Arc::new(agents);
            }
        }
        if should_replace_snapshot || !self.snapshot.is_object() {
            self.snapshot = Value::Object(Map::new());
        }
        let snapshot = self.snapshot.as_object_mut().expect("an object");
        let task_updates = delta.remove("taskUpdates");
        let usage_updates = delta.remove("usageUpdates");
        let is_same_conversation = delta
            .get("conversation")
            .and_then(|conversation| conversation.get("id"))
            .and_then(Value::as_str)
            .is_none_or(|id| Some(id) == previous_conversation.as_deref());
        let has_full_task_list = delta.contains_key("tasks");
        merge_snapshot_fields(snapshot, delta);
        if !(has_full_task_list && is_same_conversation) {
            merge_task_updates(snapshot, task_updates);
        }
        if let (Some(Value::Object(updates)), Some(Value::Object(usage))) =
            (usage_updates, snapshot.get_mut("usage"))
        {
            merge_snapshot_fields(usage, updates);
        }
        let mut changed = Changed { snapshot: true, ..Changed::default() };
        if previous_panel_scope.is_some_and(|scope| !scope.is_empty() && scope != self.workspace_scope().terminal_scope()) {
            changed.ui = self.ui.close_project_panels();
        }
        if let Some(panel) = &self.ui.autopilot {
            let conversation = self.conversation_id().unwrap_or_default();
            let is_open = list_autopilot_screens(&self.snapshot, conversation)
                .any(|screen| screen["id"] == panel.screen_id);
            if !is_open {
                self.ui.autopilot = None;
                changed.ui = true;
            }
        }
        if previous_conversation.as_deref().is_some_and(|id| Some(id) != self.conversation_id()) ||
            (previous_workspace_id.is_some() && previous_workspace_id != workspace_id(&self.snapshot)) {
            self.rows.clear();
            self.has_earlier_messages = false;
            changed.transcript = true;
        }
        changed
    }

    pub fn apply_sessions(&mut self, delta: SessionsDelta) {
        let mut sessions = match self.sessions.take() {
            Some(held) if !delta.reset && held.workspace_id == delta.workspace_id => held,
            _ => Sessions { workspace_id: delta.workspace_id.clone(), ..Sessions::default() },
        };
        for row in delta.rows {
            sessions.rows_by_id.insert(row.id.clone(), Arc::new(row));
        }
        sessions.list = delta.ids.iter().filter_map(|id| sessions.rows_by_id.get(id).cloned()).collect();
        if sessions.rows_by_id.len() > sessions.list.len() {
            let kept: std::collections::HashSet<&str> = delta.ids.iter().map(String::as_str).collect();
            sessions.rows_by_id.retain(|id, _| kept.contains(id.as_str()));
        }
        self.sessions = Some(sessions);
    }

    pub fn locale(&self) -> &'static str {
        if self.snapshot.is_null() {
            return system_locale(|name| std::env::var(name).ok());
        }
        crate::design::i18n::detect_locale(self.snapshot["locale"].as_str().unwrap_or_default())
    }

    pub fn conversation_id(&self) -> Option<&str> {
        self.snapshot.pointer("/conversation/id")?.as_str()
    }

    pub fn sessions_here(&self) -> Option<&Sessions> {
        let active_workspace_id = self.snapshot.pointer("/conversation/workspace/id")?.as_str()?;
        self.sessions.as_ref().filter(|sessions| sessions.workspace_id == active_workspace_id)
    }

    pub fn active_theme(&self) -> Option<&str> {
        self.snapshot.pointer("/themes/active")?.as_str()
    }

    pub fn busy(&self) -> bool {
        self.snapshot.pointer("/principal/busy").and_then(Value::as_bool).unwrap_or(false)
    }
}

fn merge_snapshot_fields(snapshot: &mut Map<String, Value>, delta: Map<String, Value>) {
    for (field_name, field_value) in delta {
        if field_value.is_null() {
            snapshot.remove(&field_name);
        } else {
            snapshot.insert(field_name, field_value);
        }
    }
}

fn merge_task_updates(snapshot: &mut Map<String, Value>, task_updates: Option<Value>) {
    if let (Some(Value::Array(updates)), Some(Value::Array(tasks))) =
        (task_updates, snapshot.get_mut("tasks"))
    {
        let updated_task_ids: Vec<&str> = updates.iter().filter_map(|task| task.get("id")?.as_str()).collect();
        tasks.retain(|task| task.get("id").and_then(Value::as_str).is_none_or(|id| !updated_task_ids.contains(&id)));
        tasks.extend(updates);
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct SessionFolder {
    pub id: String,
    pub name: String,
}

pub(crate) fn is_machine_session(snapshot: &Value) -> bool {
    snapshot["conversation"]["workspace"]["id"] == super::model::Model::INDEPENDENT_WORKSPACE_ID
}

pub(crate) fn project_path(snapshot: &Value) -> Option<&str> {
    let workspace = &snapshot["conversation"]["workspace"];
    workspace["source"].as_str().or_else(|| workspace["folders"][0]["path"].as_str())
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod workspace_scope_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn orchestrator_stays_open_within_a_project_and_closes_when_leaving_it() {
        let mut store = Store::default();
        store.ui.inspector = true;
        let first = json!({"conversation":{"id":"one","workspace":{"id":"project","activeRootId":"first"}}});
        store.ready(json!({"snapshot":first})).unwrap();
        assert!(store.ui.inspector);
        let second = json!({"conversation":{"id":"two","workspace":{"id":"project","activeRootId":"second"}}});
        assert!(!store.event("snapshot", second).unwrap().ui);
        assert!(store.ui.inspector);

        let other = json!({"conversation":{"id":"three","workspace":{"id":"other"}}});
        assert!(store.event("snapshot", other).unwrap().ui);
        assert!(!store.ui.inspector);
        assert!(!store.ready(json!({"snapshot":first})).unwrap().ui);
        assert!(!store.ui.inspector);
    }

    #[test]
    fn switching_projects_clears_orchestrator_selection_and_preserves_extension_panels() {
        for is_open in [true, false] {
            let mut store = Store::default();
            store.ready(json!({"snapshot":{"conversation":{"workspace":{"id":"first"}}}})).unwrap();
            store.ui.inspector = is_open;
            store.ui.task_id = Some("selected".into());
            store.ui.panel = true;
            store.ui.panel_tab = Some("lsp".into());

            let other = json!({"conversation":{"workspace":{"id":"other"}}});
            assert!(store.ready(json!({"snapshot":other})).unwrap().ui);
            assert!(!store.ui.inspector);
            assert_eq!(store.ui.task_id, None);
            assert!(store.ui.panel);
            assert_eq!(store.ui.panel_tab.as_deref(), Some("lsp"));
        }
    }

    #[test]
    fn terminal_visibility_follows_the_project_across_snapshot_updates() {
        for tab in [None, Some("commands"), Some("containers")] {
            let mut store = Store::default();
            store.ui.panel = true;
            store.ui.panel_tab = tab.map(str::to_owned);
            let first = json!({"conversation":{"id":"one","workspace":{"id":"project","activeRootId":"first"}}});
            store.ready(json!({"snapshot":first})).unwrap();
            assert!(store.ui.panel);
            let second = json!({"conversation":{"id":"two","workspace":{"id":"project","activeRootId":"second"}}});
            assert!(!store.event("snapshot", second).unwrap().ui);
            assert!(store.ui.panel);
            assert_eq!(store.ui.panel_tab.as_deref(), tab);

            let other = json!({"conversation":{"id":"three","workspace":{"id":"other"}},"terminals":[{"id":"existing"}]});
            assert!(store.event("snapshot", other).unwrap().ui);
            assert!(!store.ui.panel);
            assert_eq!(store.ui.panel_tab, None);
            assert_eq!(store.snapshot["terminals"][0]["id"], "existing");
            assert!(!store.ready(json!({"snapshot":first})).unwrap().ui);
            assert!(!store.ui.panel);
        }
    }

    #[test]
    fn switching_projects_clears_hidden_project_tabs() {
        for tab in ["commands", "containers"] {
            let mut store = Store::default();
            store.ready(json!({"snapshot":{"conversation":{"workspace":{"id":"first"}}}})).unwrap();
            store.ui.panel = false;
            store.ui.panel_tab = Some(tab.into());
            let other = json!({"conversation":{"workspace":{"id":"other"}}});
            assert!(store.ready(json!({"snapshot":other})).unwrap().ui);
            assert!(!store.ui.panel);
            assert_eq!(store.ui.panel_tab, None);
        }
    }

    #[test]
    fn switching_projects_preserves_extension_panels() {
        let mut store = Store::default();
        store.ready(json!({"snapshot":{"conversation":{"workspace":{"id":"first"}}}})).unwrap();
        store.ui.panel = true;
        store.ui.panel_tab = Some("lsp".into());
        let other = json!({"conversation":{"workspace":{"id":"other"}}});
        assert!(!store.event("snapshot", other).unwrap().ui);
        assert!(store.ui.panel);
        assert_eq!(store.ui.panel_tab.as_deref(), Some("lsp"));
    }

    #[test]
    fn independent_sessions_have_separate_panel_scopes() {
        let mut store = Store::default();
        let session = |root: &str| json!({"snapshot":{"conversation":{
            "id":root, "workspace":{"id":"machine","activeRootId":root}
        }}});
        store.ready(session("first")).unwrap();
        store.ui.inspector = true;
        store.ui.panel = true;
        store.ui.panel_tab = None;
        assert!(store.ready(session("second")).unwrap().ui);
        assert!(!store.ui.inspector);
        assert!(!store.ui.panel);
    }

    #[test]
    fn workspace_scope_borrows_folders_and_matches_the_active_id() {
        let mut store = Store::default();
        assert!(store.workspace_scope().folders().is_empty());
        assert!(store.workspace_scope().active_folder().is_none());
        store.snapshot = json!({"conversation":{"workspace":{
            "id":"workspace", "activeRootId":"second", "folders":[{"id":"first"},{"id":"second","path":"/active"}]
        }}});
        let scope = store.workspace_scope();
        assert_eq!((scope.id(), scope.active_root_id()), ("workspace", "second"));
        assert!(std::ptr::eq(scope.active_folder().unwrap(), &scope.folders()[1]));
        store.snapshot["conversation"]["workspace"]["activeRootId"] = json!("missing");
        assert!(store.workspace_scope().active_folder().is_none());
        assert_eq!(store.workspace_scope().folders().len(), 2);
        store.snapshot["conversation"]["workspace"]["folders"] = json!({});
        assert!(store.workspace_scope().folders().is_empty());
    }
}

#[cfg(test)]
mod locale_tests {
    use super::*;

    #[test]
    fn startup_locale_respects_environment_priority_and_snapshot_preference() {
        let locale = |all, messages, language| system_locale(|name| match name {
            "LC_ALL" => all,
            "LC_MESSAGES" => messages,
            "LANG" => language,
            _ => None,
        }.map(str::to_owned));
        assert_eq!(locale(Some("PT_BR.UTF-8"), Some("C"), None), "pt");
        assert_eq!(locale(Some(""), Some("pt_PT.UTF-8"), Some("en_US")), "pt");
        assert_eq!(locale(Some("C"), Some("pt_BR"), Some("pt_BR")), "en");
        assert_eq!(locale(None, None, Some("pt_BR")), "pt");
        assert_eq!(locale(None, None, None), "en");
        assert_eq!(locale(None, None, Some("es_MX.UTF-8")), "es");
        assert_eq!(locale(Some("FR-ca"), None, Some("pt_BR")), "fr");
        assert_eq!(locale(Some("DE_at.UTF-8"), None, None), "de");
        assert_eq!(locale(Some("french"), None, None), "en");
        let mut store = Store::default();
        store.ready(serde_json::json!({"snapshot": {"locale":"pt"}})).unwrap();
        assert_eq!(store.locale(), "pt");
    }
}
