use serde_json::Value;

use crate::host::store::Store;

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Choice {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) connected: bool,
    pub(super) offered: bool,
    pub(super) description: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct ComposerSnapshot {
    pub(super) locale: String,
    pub(super) conversation: String,
    pub(super) root_id: String,
    pub(super) connected: bool,
    pub(super) welcome: bool,
    pub(super) is_principal_connected: bool,
    pub(super) busy: bool,
    pub(super) working: bool,
    pub(super) first_queued_id: Option<String>,
    pub(super) has_active_turn: bool,
    pub(super) can_steer: bool,
    pub(super) cancelling: bool,
    pub(super) switching: bool,
    pub(super) dictation: Option<String>,
    pub(super) calling: bool,
    pub(super) voice: (bool, bool),
    pub(super) has_pending_card: bool,
    pub(super) engine: String,
    pub(super) is_switching_engine: bool,
    pub(super) agents: Vec<Choice>,
    pub(super) models: Vec<Choice>,
    pub(super) model_id: Option<String>,
    pub(super) model_name: Option<String>,
    pub(super) efforts: Vec<String>,
    pub(super) effort: Option<String>,
    pub(super) mode: String,
    pub(super) ultracode: bool,
    pub(super) ultracode_offered: bool,
    pub(super) toolkit: String,
    pub(super) toolkit_stamp: String,
}

pub(super) fn toolkit_count(resources: &Value) -> usize {
    ["/skills", "/commands", "/agents"]
        .iter()
        .map(|key| list(resources, key).len())
        .sum()
}

pub(super) fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key)?.as_str().map(str::to_owned)
}

pub(super) fn flag(value: &Value, pointer: &str) -> bool {
    value.pointer(pointer).and_then(Value::as_bool).unwrap_or(false)
}

pub(super) fn list<'a>(value: &'a Value, pointer: &str) -> &'a [Value] {
    value
        .pointer(pointer)
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice)
}

pub(super) fn read_snapshot(store: &Store, fetched: Option<&(String, Vec<Value>)>) -> ComposerSnapshot {
    let snapshot = &store.snapshot;
    let conversation = &snapshot["conversation"];
    let voice = &snapshot["voice"];
    let can_dictate = voice["canDictate"].as_bool().unwrap_or_else(|| flag(voice, "/installed"));
    let switching = flag(snapshot, "/switching");
    let target = snapshot
        .get("switchTarget")
        .filter(|_| switching)
        .unwrap_or(conversation);
    let engine = text(target, "engine").unwrap_or_default();
    let conversation_engine = text(conversation, "engine");
    let is_switching_engine = conversation_engine.as_deref().unwrap_or_default() != engine;
    let model = select_model(snapshot, fetched, &engine, is_switching_engine, text(conversation, "model"), text(target, "model"));
    let agents = list_agents(snapshot);
    let welcome = flag(snapshot, "/welcome");
    let (toolkit, toolkit_stamp) = toolkit_scope(snapshot, conversation, &agents, conversation_engine.as_deref(), switching, store.busy());
    ComposerSnapshot {
        locale: store.locale().to_owned(),
        root_id: store.workspace_scope().active_root_id().to_owned(),
        conversation: store.conversation_id().unwrap_or_default().to_owned(),
        connected: !welcome && agents.iter().any(|agent| agent.connected),
        welcome,
        is_principal_connected: agents
            .iter()
            .any(|agent| Some(&agent.id) == conversation_engine.as_ref() && agent.connected),
        busy: store.busy(),
        working: store.busy() || crate::shell::active_tasks(store) > 0,
        first_queued_id: list(snapshot, "/queue").first().and_then(|queued| text(queued, "id")),
        has_active_turn: super::prioritize::has_active_turn(snapshot),
        can_steer: snapshot["principal"]["state"] == "running"
            && matches!(snapshot["principal"]["engine"].as_str(), Some("codex" | "claude")),
        cancelling: snapshot.pointer("/principal/state").and_then(Value::as_str) == Some("cancelling"),
        switching,
        dictation: text(voice, "dictation"),
        calling: snapshot.pointer("/voice/call").is_some_and(Value::is_object),
        voice: (flag(voice, "/supported"), can_dictate),
        has_pending_card: !list(snapshot, "/loginRequests").is_empty()
            || list(snapshot, "/permissions")
                .iter()
                .any(|pending| list(pending, "/questions").is_empty()),
        agents,
        models: model.choices,
        model_name: model.name,
        model_id: model.id,
        effort: text(target, "effort").or(model.default_effort),
        mode: match text(target, "mode").as_deref() {
            Some("goal") => "goal",
            Some("plan") => "plan",
            _ => "auto",
        }
        .to_owned(),
        ultracode: flag(target, "/ultracode"),
        ultracode_offered: model.supports_thinking,
        efforts: model.efforts,
        engine,
        is_switching_engine,
        toolkit,
        toolkit_stamp,
    }
}

struct ModelSelection {
    choices: Vec<Choice>,
    id: Option<String>,
    name: Option<String>,
    efforts: Vec<String>,
    default_effort: Option<String>,
    supports_thinking: bool,
}

fn select_model(
    snapshot: &Value,
    fetched: Option<&(String, Vec<Value>)>,
    engine: &str,
    is_switching_engine: bool,
    current_model_id: Option<String>,
    requested_model_id: Option<String>,
) -> ModelSelection {
    let is_changing_model = requested_model_id != current_model_id;
    let models: &[Value] =
        if text(&snapshot["modelCatalogue"], "engine").as_deref() == Some(engine) {
            list(snapshot, "/modelCatalogue/models")
        } else {
            fetched
                .filter(|(owner, _)| owner == engine)
                .map_or(&[], |(_, models)| models)
        };
    let catalogue_match = models.iter().find(|catalogue_model| match &requested_model_id {
        Some(id) => text(catalogue_model, "id").as_ref() == Some(id),
        None => flag(catalogue_model, "/isDefault"),
    });
    let current_model = snapshot.get("model").filter(|model| model.is_object());
    let selected_model = if is_switching_engine || is_changing_model {
        catalogue_match
    } else {
        current_model.or(catalogue_match)
    };
    let effort_source = selected_model.or(if is_switching_engine { None } else { current_model });
    let efforts: Vec<String> = effort_source
        .map(|model| {
            list(model, "/efforts")
                .iter()
                .filter_map(|effort| effort.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let selected_model_id = selected_model.and_then(|model| text(model, "id"));
    let model_id = if is_switching_engine || is_changing_model {
        requested_model_id.clone().or(selected_model_id)
    } else {
        current_model
            .and_then(|model| text(model, "id"))
            .or_else(|| requested_model_id.clone())
            .or(selected_model_id)
    };

    ModelSelection {
        choices: models.iter().map(decode_choice).collect(),
        name: selected_model.and_then(|model| text(model, "name")).or(requested_model_id),
        id: model_id,
        default_effort: selected_model.and_then(|model| text(model, "defaultEffort")),
        supports_thinking: !efforts.is_empty() || effort_source.is_some_and(|model| flag(model, "/supportsThinking")),
        efforts,
    }
}

fn decode_choice(option: &Value) -> Choice {
    let id = text(option, "id").unwrap_or_default();
    Choice {
        name: text(option, "name").unwrap_or_else(|| id.clone()),
        connected: flag(option, "/connected"),
        offered: false,
        description: text(option, "description").unwrap_or_default(),
        id,
    }
}

fn list_agents(snapshot: &Value) -> Vec<Choice> {
    let available = list(snapshot, "/availability/agents");
    list(snapshot, "/plugins")
        .iter()
        .map(|plugin| {
            let mut agent = decode_choice(plugin);
            agent.offered = available.iter().any(|id| id.as_str() == Some(&agent.id));
            agent
        })
        .collect()
}

fn toolkit_scope(snapshot: &Value, conversation: &Value, agents: &[Choice], engine: Option<&str>, is_switching: bool, is_busy: bool) -> (String, String) {
    let workspace = &conversation["workspace"];
    let field_or_empty = |record: &Value, key: &str| text(record, key).unwrap_or_default();
    let toolkit = [
        engine.unwrap_or_default().to_owned(),
        field_or_empty(workspace, "id"),
        field_or_empty(workspace, "activeRootId"),
    ]
    .join("\0");
    let toolkit_stamp = format!(
        "{toolkit}\0{}\0{}:{}\0{is_switching}\0{}",
        field_or_empty(conversation, "id"),
        snapshot.pointer("/principal/state").and_then(Value::as_str).unwrap_or_default(),
        is_busy,
        agents
            .iter()
            .filter(|agent| agent.connected)
            .map(|agent| agent.id.as_str())
            .collect::<Vec<_>>()
            .join(","),
    );
    (toolkit, toolkit_stamp)
}

pub(super) fn models_scope(view: &ComposerSnapshot) -> Option<(String, String)> {
    (!view.is_switching_engine).then(|| (view.conversation.clone(), view.engine.clone()))
}
