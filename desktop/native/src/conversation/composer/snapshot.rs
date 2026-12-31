use serde_json::Value;

use crate::host::store::Store;

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Choice {
    pub(super) id: String,
    pub(super) name: String,
    pub(super) connected: bool,
    pub(super) offered: bool,
    pub(super) account_tag: Option<String>,
    pub(super) description: String,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct ComposerSnapshot {
    pub(super) locale: String,
    pub(super) conversation: String,
    pub(super) root_id: String,
    pub(super) space_id: String,
    pub(super) space_projects: Vec<String>,
    pub(super) connected: bool,
    pub(super) welcome: bool,
    pub(super) is_principal_connected: bool,
    pub(super) busy: bool,
    pub(super) working: bool,
    pub(super) first_queued_id: Option<String>,
    pub(super) has_active_turn: bool,
    pub(super) can_steer: bool,
    pub(super) can_control_computer: bool,
    pub(super) can_use_autopilot: bool,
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
    let model = select_model(
        snapshot,
        fetched,
        ModelSwitch {
            engine: &engine,
            is_switching_engine,
            current_model_id: text(conversation, "model"),
            requested_model_id: text(target, "model"),
        },
    );
    let agents = list_agents(snapshot);
    let welcome = flag(snapshot, "/welcome");
    let (toolkit, toolkit_stamp) = toolkit_scope(
        snapshot,
        conversation,
        &agents,
        EngineStatus { engine: conversation_engine.as_deref(), is_switching: switching, is_busy: store.busy() },
    );
    let space_id = text(&snapshot["projectSpaces"], "currentId").unwrap_or_default();
    let space_projects = list(snapshot, "/projectSpaces/spaces").iter()
        .find(|space| space["id"] == space_id)
        .map(|space| list(space, "/workspaceIds").iter().filter_map(|project| project.as_str().map(str::to_owned)).collect())
        .unwrap_or_default();
    ComposerSnapshot {
        space_id,
        space_projects,
        locale: store.locale().to_owned(),
        root_id: store.workspace_scope().active_root_id().to_owned(),
        conversation: store.conversation_id().unwrap_or_default().to_owned(),
        connected: !welcome && agents.iter().any(|agent| agent.connected),
        can_control_computer: !switching && flag(snapshot, "/canControlComputer"),
        can_use_autopilot: !switching && flag(snapshot, "/canUseAutopilot"),
        welcome,
        is_principal_connected: agents
            .iter()
            .any(|agent| Some(&agent.id) == conversation_engine.as_ref() && agent.connected),
        busy: store.busy(),
        working: store.busy() || crate::shell::active_tasks(store) > 0,
        first_queued_id: list(snapshot, "/queue").first().and_then(|queued| text(queued, "id")),
        has_active_turn: super::prioritize::has_active_turn(snapshot),
        can_steer: snapshot["principal"]["state"] == "running"
            && matches!(snapshot["principal"]["engine"].as_str().and_then(|engine| engine.split('@').next()), Some("codex" | "claude")),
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

struct ModelSwitch<'a> {
    engine: &'a str,
    is_switching_engine: bool,
    current_model_id: Option<String>,
    requested_model_id: Option<String>,
}

fn select_model(
    snapshot: &Value,
    fetched: Option<&(String, Vec<Value>)>,
    ModelSwitch { engine, is_switching_engine, current_model_id, requested_model_id }: ModelSwitch<'_>,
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
    })
    .or_else(|| models.first().filter(|_| requested_model_id.is_none()));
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
        account_tag: text(option, "accountTag"),
        description: text(option, "description").unwrap_or_default(),
        id,
    }
}

fn list_agents(snapshot: &Value) -> Vec<Choice> {
    let available = list(snapshot, "/availability/agents");
    let restrictions = ["/availability/space/agents", "/availability/workspace/agents", "/availability/session/agents"];
    list(snapshot, "/plugins")
        .iter()
        .filter(|plugin| restrictions.iter().all(|path| snapshot.pointer(path)
            .and_then(Value::as_array).is_none_or(|allowed| allowed.contains(&plugin["id"]))))
        .map(|plugin| {
            let mut agent = decode_choice(plugin);
            agent.offered = available.iter().any(|id| id.as_str() == Some(&agent.id));
            agent
        })
        .collect()
}

struct EngineStatus<'a> {
    engine: Option<&'a str>,
    is_switching: bool,
    is_busy: bool,
}

fn toolkit_scope(
    snapshot: &Value,
    conversation: &Value,
    agents: &[Choice],
    EngineStatus { engine, is_switching, is_busy }: EngineStatus<'_>,
) -> (String, String) {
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

#[cfg(test)]
mod account_tests {
    use super::{list_agents, select_model};
    use serde_json::json;

    #[test]
    fn a_reopened_conversation_names_the_model_the_host_would_pick_from_the_saved_catalogue() {
        let snapshot = json!({"modelCatalogue": {"engine": "claude", "models": [
            {"id": "opus", "name": "Opus", "efforts": []},
            {"id": "sonnet", "name": "Sonnet", "efforts": []}
        ]}});
        let unchosen = select_model(
            &snapshot,
            None,
            super::ModelSwitch { engine: "claude", is_switching_engine: false, current_model_id: None, requested_model_id: None },
        );
        assert_eq!((unchosen.name.as_deref(), unchosen.id.as_deref()), (Some("Opus"), Some("opus")));
        let gone = select_model(
            &snapshot,
            None,
            super::ModelSwitch {
                engine: "claude",
                is_switching_engine: false,
                current_model_id: Some("haiku".into()),
                requested_model_id: Some("haiku".into()),
            },
        );
        assert_eq!(gone.name.as_deref(), Some("haiku"));
    }

    #[test]
    fn the_agent_menu_keeps_one_choice_per_permitted_login() {
        let mut snapshot = json!({
            "plugins": [
                {"id":"claude","name":"Claude Code","connected":true},
                {"id":"claude@work","name":"Claude Code · Trabalho","accountTag":"Trabalho","connected":true}
            ],
            "availability":{"agents":["claude","claude@work"]}
        });
        let choices = list_agents(&snapshot);
        assert_eq!(choices.len(), 2);
        assert_eq!(choices[0].name, "Claude Code");
        assert!(choices[0].account_tag.is_none());
        assert_eq!(choices[1].account_tag.as_deref(), Some("Trabalho"));
        for scope in ["space", "workspace", "session"] {
            snapshot["availability"][scope] = json!({"agents":["claude@work"]});
            assert_eq!(list_agents(&snapshot), choices[1..]);
            snapshot["availability"][scope] = serde_json::Value::Null;
        }
    }
}
