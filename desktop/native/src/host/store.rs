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
pub struct Ui {
    pub view: String,
    pub orchestrator_tab: Option<String>,
    pub settings_section: Option<String>,
    pub sidebar: bool,
    pub inspector: bool,
    pub panel: bool,
    pub panel_tab: Option<String>,
    pub task_id: Option<String>,
    pub palette: bool,
    pub remote: bool,
}

impl Ui {
    fn has_project_panel_state(&self) -> bool {
        match self.panel_tab.as_deref() {
            None => self.panel,
            Some("commands" | "containers") => true,
            Some(_) => false,
        }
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
        let previous_panel_scope = self.ui.has_project_panel_state()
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
            self.ui.panel = false;
            self.ui.panel_tab = None;
            changed.ui = true;
        }
        if previous_conversation.as_deref().is_some_and(|id| Some(id) != self.conversation_id()) ||
            (previous_workspace_id.is_some() && previous_workspace_id != workspace_id(&self.snapshot)) {
            self.rows.clear();
            self.has_earlier_messages = false;
            changed.transcript = true;
        }
        changed
    }

    fn apply_transcript(&mut self, delta: TranscriptDelta) -> Changed {
        if self.conversation_id().is_some_and(|id| id != delta.conversation_id) {
            return Changed::default();
        }
        if let Some(sequence) = delta.sequence {
            if self.transcript_sequence.is_some_and(|previous| sequence <= previous) {
                return Changed::default();
            }
            if !delta.reset && (self.is_transcript_resync_pending ||
                self.transcript_sequence.and_then(|previous| previous.checked_add(1)) != Some(sequence)) {
                return self.request_transcript_resync();
            }
        }
        if !self.can_apply_transcript_appends(&delta) {
            return self.request_transcript_resync();
        }
        Changed { transcript: self.merge_transcript(delta), ..Changed::default() }
    }

    fn request_transcript_resync(&mut self) -> Changed {
        let transcript_resync = !self.is_transcript_resync_pending;
        self.is_transcript_resync_pending = true;
        Changed { transcript_resync, ..Changed::default() }
    }

    fn can_apply_transcript_appends(&self, delta: &TranscriptDelta) -> bool {
        if delta.appends.is_empty() {
            return true;
        }
        let first_visible_id = delta.first_visible_message_id.unwrap_or(i64::MIN);
        !delta.reset && delta.sequence.is_some() &&
            delta.appends.windows(2).all(|pair| pair[0].id < pair[1].id) &&
            delta.appends.iter().all(|append| {
                let row_index = self.rows.partition_point(|row| row.id < append.id);
                self.rows.get(row_index).is_some_and(|row| {
                    row.id == append.id && row.id >= first_visible_id &&
                        row.conversation_id == delta.conversation_id &&
                        matches!(row.role.as_str(), "assistant" | "reasoning")
                }) && !append.text.is_empty() && !delta.rows.iter().any(|row| row.id == append.id)
            })
    }

    fn merge_transcript(&mut self, delta: TranscriptDelta) -> bool {
        self.transcript_sequence = delta.sequence;
        let first_visible_id = delta.first_visible_message_id.unwrap_or(i64::MIN);
        let mut changed = false;
        if let Some(has_earlier) = delta.has_earlier.or(delta.reset.then_some(false))
            && has_earlier != self.has_earlier_messages
        {
            self.has_earlier_messages = has_earlier;
            changed = true;
        }
        if delta.reset {
            self.is_transcript_resync_pending = false;
            changed |= !self.rows.is_empty();
            self.rows.clear();
        } else {
            let expired_count = self.rows.partition_point(|row| row.id < first_visible_id);
            if expired_count > 0 {
                self.rows.drain(..expired_count);
                changed = true;
            }
        }
        for row in delta.rows {
            if row.id < first_visible_id {
                continue;
            }
            let row_index = self.rows.partition_point(|existing_row| existing_row.id < row.id);
            match self.rows.get(row_index) {
                Some(existing_row) if **existing_row == row => continue,
                Some(existing_row) if existing_row.id == row.id => self.rows[row_index] = Arc::new(row),
                _ => self.rows.insert(row_index, Arc::new(row)),
            }
            changed = true;
        }
        for append in delta.appends {
            let row_index = self.rows.partition_point(|row| row.id < append.id);
            Arc::make_mut(&mut self.rows[row_index]).text.push_str(&append.text);
            changed = true;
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
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn row(id: i64, text: &str) -> Value {
        json!({"id": id, "conversationId": "c1", "actorId": "main", "role": "assistant", "text": text, "recordedAt": "2026-12-02T00:00:00Z"})
    }

    #[test]
    fn agent_display_follows_plugin_updates_and_reuses_the_cache_for_other_deltas() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"plugins": [
            {"id": "first", "name": "First"},
            {"id": "new-agent", "name": "New Agent", "display": {
                "brandColor": {"light": 0x123456, "dark": 0xabcdef},
                "icon": "new.svg", "preservesIconColors": true, "dashboardOrder": 0,
            }},
        ]}})).unwrap();
        let initial = store.agents.clone();
        assert_eq!(initial.ids(), ["first", "new-agent"]);
        assert_eq!(initial.dashboard_ids(), ["new-agent", "first"]);
        assert_eq!(initial.name("new-agent"), "New Agent");
        assert_eq!(initial.name("unknown"), "unknown");
        assert!(initial.icon("first").is_none());
        let icon = initial.icon("new-agent").unwrap();
        assert_eq!(icon.path, "providers/new.svg");
        assert!(icon.preserves_colors);
        assert_eq!(initial.color("new-agent", false), Some(gpui_kit::rgb(0x123456).into()));
        assert_eq!(initial.color("new-agent", true), Some(gpui_kit::rgb(0xabcdef).into()));

        store.event("snapshot", json!({"principal": {"busy": true}})).unwrap();
        assert!(Arc::ptr_eq(&store.agents, &initial));
        store.event("snapshot", json!({"plugins": [{"id": "new-agent", "name": "Renamed"}]})).unwrap();
        assert_eq!(store.agents.name("new-agent"), "Renamed");
        assert_eq!(store.agents.name("first"), "first");
        store.event("snapshot", json!({"plugins": null})).unwrap();
        assert!(store.agents.ids().is_empty());
    }

    #[test]
    fn feature_catalog_revision_moves_only_when_manifests_flags_or_locale_change() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"locale": "pt", "features": {"git": true}, "featureManifests": [{"id": "git"}]}})).unwrap();
        let after_ready = store.feature_catalog_revision;
        store.event("snapshot", json!({"principal": {"busy": true}, "features": {"git": true}, "locale": "pt"})).unwrap();
        assert_eq!(store.feature_catalog_revision, after_ready);
        store.event("snapshot", json!({"features": {"git": false}})).unwrap();
        assert_eq!(store.feature_catalog_revision, after_ready + 1);
        store.event("snapshot", json!({"locale": "en"})).unwrap();
        assert_eq!(store.feature_catalog_revision, after_ready + 2);
        store.event("snapshot", json!({"featureManifests": [{"id": "git"}, {"id": "lsp"}]})).unwrap();
        assert_eq!(store.feature_catalog_revision, after_ready + 3);
    }

    #[test]
    fn snapshot_merges_like_the_webview() {
        let mut store = Store::default();
        assert_eq!(store.apply_snapshot(json!({"notice": "x"}).as_object().unwrap().clone(), false), Changed::default());
        store.ready(json!({
            "snapshot": {"version": "1", "conversation": {"id": "c1", "workspace": {"id": "w1"}}, "principal": {"busy": false},
                         "tasks": [{"id": "a", "v": 1}, {"id": "b", "v": 1}], "usage": {"main": 1, "a": 2}, "notice": "old"},
            "transcript": {"conversationId": "c1", "reset": true, "rows": [row(1, "hi")]}
        })).unwrap();
        assert_eq!(store.rows.len(), 1);
        store.event("snapshot", json!({"principal": {"busy": true}, "notice": null, "taskUpdates": [{"id": "a", "v": 2}], "usageUpdates": {"a": null, "b": 3}})).unwrap();
        assert!(store.busy());
        assert_eq!(store.snapshot.get("notice"), None);
        assert_eq!(store.snapshot["tasks"], json!([{"id": "b", "v": 1}, {"id": "a", "v": 2}]));
        assert_eq!(store.snapshot["usage"], json!({"main": 1, "b": 3}));
        store.event("snapshot", json!({"tasks": [{"id": "c"}], "conversation": {"id": "c2", "workspace": {"id": "w2"}}})).unwrap();
        assert_eq!(store.snapshot["tasks"], json!([{"id": "c"}]));
        assert!(store.rows.is_empty());
    }

    #[test]
    fn a_failed_reload_keeps_the_previous_conversation_and_transcript() {
        let mut store = Store::default();
        store.ready(json!({
            "snapshot": {"conversation": {"id": "c1"}},
            "transcript": {"conversationId": "c1", "reset": true, "rows": [row(1, "original")]}
        })).unwrap();
        for invalid_reply in [
            json!({"snapshot": {"conversation": {"id": "c2"}}, "sessions": false}),
            json!({"snapshot": {"conversation": {"id": "c2"}}, "transcript": false}),
            json!({"snapshot": {"conversation": {"id": "c2"}},
                "transcript": {"conversationId": "c1", "reset": true, "rows": []}}),
            json!({"snapshot": {"conversation": {"id": "c2"}},
                "transcript": {"conversationId": "c2", "reset": true, "rows": [],
                    "sequence": 3, "appends": [{"id": 1, "text": "partial"}]}}),
            json!({"snapshot": null}),
        ] {
            assert!(store.ready(invalid_reply).is_err());
            assert_eq!(store.conversation_id(), Some("c1"));
            assert_eq!(store.rows[0].text, "original");
        }
    }

    #[test]
    fn sequenced_appends_keep_unicode_and_preserve_shared_rows() {
        let mut store = Store::default();
        let mut reasoning = row(2, "cafe");
        reasoning["role"] = json!("reasoning");
        store.ready(json!({"snapshot": {"conversation": {"id": "c1"}},
            "transcript": {"conversationId": "c1", "reset": true, "sequence": 1,
                "rows": [row(1, "Olá 🧑"), reasoning, row(3, "unchanged")]}})).unwrap();
        let previous_reply = store.rows[0].clone();
        let unchanged = store.rows[2].clone();
        let delta = json!({"conversationId": "c1", "reset": false, "sequence": 2, "rows": [],
            "appends": [{"id": 1, "text": "‍💻 世界"}, {"id": 2, "text": "\u{301}"}]});
        assert!(store.event("transcript", delta.clone()).unwrap().transcript);
        assert_eq!(store.rows[0].text, "Olá 🧑‍💻 世界");
        assert_eq!(store.rows[1].text, "cafe\u{301}");
        assert_eq!(previous_reply.text, "Olá 🧑");
        assert!(Arc::ptr_eq(&unchanged, &store.rows[2]));
        assert_eq!(store.event("transcript", delta).unwrap(), Changed::default());
    }

    #[test]
    fn a_gap_keeps_the_previous_transcript_until_a_full_reset() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"conversation": {"id": "c1"}},
            "transcript": {"conversationId": "c1", "reset": true, "sequence": 1,
                "rows": [row(1, "old"), row(2, "trim me")]}})).unwrap();
        let gap = json!({"conversationId": "c1", "reset": false, "sequence": 3, "firstVisibleMessageId": 2,
            "rows": [row(4, "new")], "appends": [{"id": 2, "text": " suffix"}]});
        let change = store.event("transcript", gap.clone()).unwrap();
        assert!(change.transcript_resync);
        assert!(!change.transcript);
        assert_eq!(store.event("transcript", gap).unwrap(), Changed::default());
        assert_eq!(store.rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(), ["old", "trim me"]);
        store.event("transcript", json!({"conversationId": "c1", "reset": true, "sequence": 4,
            "rows": [row(2, "edited in the missing event suffix"), row(3, "also missed"), row(4, "new")]})).unwrap();
        assert_eq!(store.rows.iter().map(|row| row.id).collect::<Vec<_>>(), [2, 3, 4]);
        assert!(!store.is_transcript_resync_pending);
        let change = store.event("transcript", json!({"conversationId": "c1", "reset": false, "sequence": 5,
            "firstVisibleMessageId": 3, "rows": [row(3, "shorter")], "appends": [{"id": 4, "text": " ✅"}]})).unwrap();
        assert!(change.transcript);
        assert_eq!(store.rows.iter().map(|row| row.text.as_str()).collect::<Vec<_>>(), ["shorter", "new ✅"]);
    }

    #[test]
    fn a_session_change_rejects_old_rows_and_unavailable_append_bases() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"conversation": {"id": "c1", "workspace": {"id": "w"}}},
            "transcript": {"conversationId": "c1", "reset": true, "sequence": 1, "rows": [row(1, "before")]}})).unwrap();
        store.event("snapshot", json!({"conversation": {"id": "c2", "workspace": {"id": "w"}}})).unwrap();
        assert!(store.rows.is_empty());
        let stale = json!({"conversationId": "c1", "reset": false, "sequence": 2,
            "rows": [], "appends": [{"id": 1, "text": " stale"}]});
        assert_eq!(store.event("transcript", stale).unwrap(), Changed::default());
        let unavailable = json!({"conversationId": "c2", "reset": false, "sequence": 2,
            "rows": [], "appends": [{"id": 1, "text": " without a base"}]});
        assert!(store.event("transcript", unavailable).unwrap().transcript_resync);
        let mut new_row = row(1, "other");
        new_row["conversationId"] = json!("c2");
        store.event("transcript", json!({"conversationId": "c2", "reset": true, "sequence": 3, "rows": [new_row]})).unwrap();
        assert_eq!(store.rows[0].text, "other");
    }

    #[test]
    fn transcript_patches_rows_in_place() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"version": "1", "conversation": {"id": "c1", "workspace": {"id": "w"}}},
                           "transcript": {"conversationId": "c1", "reset": true, "rows": [row(1, "a"), row(3, "c")]}})).unwrap();
        let kept = store.rows[0].clone();
        assert!(store.event("transcript", json!({"conversationId": "c1", "reset": false, "rows": [row(1, "a"), row(3, "cd"), row(2, "b")]})).unwrap().transcript);
        assert!(std::sync::Arc::ptr_eq(&kept, &store.rows[0]));
        assert_eq!(store.rows.iter().map(|row| (row.id, row.text.as_str())).collect::<Vec<_>>(), [(1, "a"), (2, "b"), (3, "cd")]);
        assert!(!store.event("transcript", json!({"conversationId": "c1", "reset": false, "rows": [row(3, "cd")]})).unwrap().transcript);
        assert!(!store.event("transcript", json!({"conversationId": "other", "reset": false, "rows": [row(9, "x")]})).unwrap().transcript);
        store.event("transcript", json!({"conversationId": "c1", "reset": false, "firstVisibleMessageId": 2, "rows": [row(4, "d")]})).unwrap();
        assert_eq!(store.rows.iter().map(|row| row.id).collect::<Vec<_>>(), [2, 3, 4]);
    }

    #[test]
    fn sessions_follow_ids_and_reset() {
        let row = |id: &str, title: &str| json!({"id": id, "title": title, "engine": "codex", "createdAt": "t", "current": false, "heldElsewhere": false});
        let mut store = Store::default();
        store.event("sessions", json!({"workspaceId": "w", "reset": true, "ids": ["a", "b"], "rows": [row("a", "A"), row("b", "B")]})).unwrap();
        let untouched = store.sessions.as_ref().unwrap().list[1].clone();
        store.event("sessions", json!({"workspaceId": "w", "reset": false, "ids": ["b", "a"], "rows": [row("a", "A2")]})).unwrap();
        let list = &store.sessions.as_ref().unwrap().list;
        assert_eq!(list.iter().map(|row| row.title.as_str()).collect::<Vec<_>>(), ["B", "A2"]);
        assert!(std::sync::Arc::ptr_eq(&untouched, &list[0]));
        store.event("sessions", json!({"workspaceId": "w", "reset": false, "ids": ["a"], "rows": []})).unwrap();
        assert_eq!(store.sessions.as_ref().unwrap().list.len(), 1);
        assert_eq!(store.sessions.as_ref().unwrap().rows_by_id.len(), 1);
        store.ready(json!({"snapshot": {"version": 1, "conversation": {"id": "c", "workspace": {"id": "w"}}}})).unwrap();
        assert_eq!(store.sessions_here().map(|sessions| sessions.list.len()), Some(1));
        store.event("snapshot", json!({"conversation": {"id": "d", "workspace": {"id": "v"}}})).unwrap();
        assert!(store.sessions_here().is_none());
    }
}

#[cfg(test)]
mod workspace_scope_tests {
    use super::*;
    use serde_json::json;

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
    fn independent_sessions_have_separate_terminal_scopes() {
        let mut store = Store::default();
        let session = |root: &str| json!({"snapshot":{"conversation":{
            "id":root, "workspace":{"id":"machine","activeRootId":root}
        }}});
        store.ready(session("first")).unwrap();
        store.ui.panel = true;
        store.ui.panel_tab = None;
        assert!(store.ready(session("second")).unwrap().ui);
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
