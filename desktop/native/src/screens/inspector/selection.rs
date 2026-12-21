use super::avatar::AvatarPalette;
use super::detail::SelectedTask;
use super::model::{Member, NativeAgent, Task};
use serde_json::{Value, json};

pub(super) fn selection_key(member: Member<'_>) -> String {
    match member {
        Member::Task(task) => task.id.clone(),
        Member::Native(agent) => format!("native:{}", json!([agent.actor_id, agent.id])),
    }
}

pub(super) fn selected_member<'a>(
    selected: Option<&str>,
    tasks: &'a [Task],
    natives: &'a [NativeAgent],
) -> Option<Member<'a>> {
    let key = selected?;
    tasks
        .iter()
        .map(Member::Task)
        .chain(natives.iter().map(Member::Native))
        .find(|member| selection_key(*member) == key)
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum DetailTarget {
    Task(String),
    Native {
        conversation_id: String,
        actor_id: String,
        id: String,
    },
}

impl DetailTarget {
    pub(super) fn is_native(&self) -> bool {
        matches!(self, Self::Native { .. })
    }

    pub(super) fn detail_request(&self) -> (&'static str, Value) {
        match self {
            Self::Task(id) => ("taskDetail", json!({ "id": id })),
            Self::Native {
                conversation_id,
                actor_id,
                id,
            } => (
                "nativeAgentDetail",
                json!({ "conversationId": conversation_id, "actorId": actor_id, "id": id }),
            ),
        }
    }

    pub(super) fn message_request(&self, text: &str) -> (&'static str, Value) {
        let (_, mut input) = self.detail_request();
        input["text"] = json!(text);
        let command = if self.is_native() {
            "nativeAgentMessage"
        } else {
            "taskMessage"
        };
        (command, input)
    }
}

pub(super) fn select_detail(
    member: Member<'_>,
    conversation_id: &str,
    palette: &AvatarPalette,
) -> SelectedTask {
    let (task, target) = match member {
        Member::Task(task) => (task.clone(), DetailTarget::Task(task.id.clone())),
        Member::Native(agent) => (
            native_summary(agent),
            DetailTarget::Native {
                conversation_id: conversation_id.to_owned(),
                actor_id: agent.actor_id.clone(),
                id: agent.id.clone(),
            },
        ),
    };
    SelectedTask {
        avatar: palette.avatar(&task.id, &task.state),
        task,
        target,
    }
}

fn native_summary(agent: &NativeAgent) -> Task {
    let timestamp = |millis| {
        chrono::DateTime::from_timestamp_millis(millis)
            .map(|time| time.to_rfc3339())
            .unwrap_or_default()
    };
    Task {
        id: agent.id.clone(),
        name: agent.name.clone(),
        engine: agent.engine.clone(),
        prompt: agent.title.clone(),
        state: agent.state.clone(),
        created_at: timestamp(agent.started_at),
        updated_at: timestamp(agent.updated_at),
        ..Task::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_cards_route_activity_and_messages_to_their_own_actor_even_after_completion() {
        let tasks = [Task {
            id: "same".into(),
            ..Task::default()
        }];
        let mut natives = ["first", "second"].map(|actor_id| NativeAgent {
            actor_id: actor_id.into(),
            id: "same".into(),
            state: "running".into(),
            ..NativeAgent::default()
        });
        let key = selection_key(Member::Native(&natives[1]));
        let palette = AvatarPalette::default();
        let select = |agents: &[NativeAgent]| {
            let member = selected_member(Some(&key), &tasks, agents).unwrap();
            select_detail(member, "chat", &palette)
        };
        let selected = select(&natives);
        let address = json!({"conversationId":"chat","actorId":"second","id":"same"});
        assert_eq!(
            selected.target.detail_request(),
            ("nativeAgentDetail", address.clone())
        );
        let mut message = address;
        message["text"] = json!("status?");
        assert_eq!(
            selected.target.message_request("status?"),
            ("nativeAgentMessage", message)
        );
        natives[1].state = "completed".into();
        assert_eq!(select(&natives).task.state, "completed");
        assert!(selected_member(Some(&key), &tasks, &natives[..1]).is_none());
        let managed = selected_member(Some("same"), &tasks, &natives).unwrap();
        let target = select_detail(managed, "chat", &palette).target;
        assert_eq!(
            target.detail_request(),
            ("taskDetail", json!({"id":"same"}))
        );
        assert_eq!(
            target.message_request("ok"),
            ("taskMessage", json!({"id":"same","text":"ok"}))
        );
    }
}
