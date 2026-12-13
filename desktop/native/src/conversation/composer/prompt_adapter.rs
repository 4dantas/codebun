use super::prompt_model::learning::{Correction, Learning, Updates};
use super::prompt_model::ranking::{Features, Feedback};
use super::prompt_model::{ContextHints, PromptModel, Scope, safe_line};
use crate::host::store::Store;
use serde::Deserialize;
use serde_json::{Value, json};

const TOPIC_MESSAGES: usize = 3;
const TOPIC_CHARACTERS: usize = 384;
const MAX_VOCABULARY: usize = 64;

#[derive(Deserialize)]
struct RecordedFeedback {
    fingerprint: String,
    features: Features,
    retained: f32,
    saved: usize,
}

impl RecordedFeedback {
    fn decode(self) -> Option<Feedback> {
        Some(Feedback {
            fingerprint: u64::from_str_radix(&self.fingerprint, 16).ok()?,
            features: self.features,
            retained: self.retained,
            saved: self.saved,
        })
    }
}

#[derive(Deserialize)]
struct HistoryEntry {
    text: String,
    scope: String,
}

impl HistoryEntry {
    fn scoped(self) -> (String, Scope) {
        let scope = match self.scope.as_str() {
            "session" => Scope::Session,
            "project" => Scope::Project,
            _ => Scope::Personal,
        };
        (self.text, scope)
    }
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PromptContext {
    root_id: String,
    conversation_id: String,
    history: Vec<HistoryEntry>,
    feedback: Vec<RecordedFeedback>,
    corrections: Vec<Correction>,
}

pub(super) fn load_context(reply: Value, conversation: &str, root: &str) -> (PromptModel, Learning) {
    let context = serde_json::from_value::<PromptContext>(reply)
        .ok()
        .filter(|context| context.conversation_id == conversation && context.root_id == root)
        .unwrap_or_default();
    let history = context.history.into_iter().map(HistoryEntry::scoped).collect();
    let feedback = context.feedback.into_iter().filter_map(RecordedFeedback::decode).collect();
    (PromptModel::from_history(history), Learning::restore(feedback, context.corrections))
}

pub(super) fn encode_updates(root: &str, updates: Updates) -> Value {
    let feedback: Vec<_> = updates
        .feedback
        .iter()
        .map(|signal| {
            json!({
                "fingerprint": format!("{:016x}", signal.fingerprint),
                "features": signal.features,
                "retained": signal.retained,
                "saved": signal.saved,
            })
        })
        .collect();
    json!({ "rootId": root, "feedback": feedback, "corrections": updates.corrections })
}

pub(super) fn context_hints(store: &Store, attachments: &[Value]) -> ContextHints {
    let mut hints = ContextHints::default();
    let conversation = store.conversation_id().unwrap_or_default();
    let recent = store
        .rows
        .iter()
        .rev()
        .filter(|message| {
            message.conversation_id == conversation
                && matches!(message.role.as_str(), "user" | "assistant")
                && message.sender.is_none()
                && !message.actor_id.starts_with("call:")
        })
        .take(TOPIC_MESSAGES);
    for message in recent.collect::<Vec<_>>().into_iter().rev() {
        let excerpt: String = message.text.chars().take(TOPIC_CHARACTERS).collect();
        for line in excerpt.lines().filter(|line| safe_line(line)) {
            hints.topic.push_str(line);
            hints.topic.push(' ');
            if message.role == "user" {
                add_technical_terms(&mut hints.vocabulary, line);
            }
        }
    }
    let workspace = &store.snapshot["conversation"]["workspace"];
    if let Some(name) = workspace["name"].as_str() {
        hints.vocabulary.push(name.to_owned());
    }
    if let Some(root) = store.workspace_scope().active_folder().and_then(|folder| folder["name"].as_str()) {
        hints.vocabulary.push(root.to_owned());
    }
    for attachment in attachments.iter().take(MAX_VOCABULARY) {
        if let Some(name) = attachment["name"].as_str() {
            hints.vocabulary.push(name.to_owned());
            hints.topic.push_str(name);
            hints.topic.push(' ');
        }
    }
    hints
}

fn add_technical_terms(vocabulary: &mut Vec<String>, line: &str) {
    let technical = line
        .split(|letter: char| !letter.is_alphanumeric() && !matches!(letter, '_' | '.'))
        .map(|term| term.trim_matches('.'))
        .filter(|term| term.contains(['.', '_']) || term.chars().skip(1).any(char::is_uppercase))
        .take(MAX_VOCABULARY.saturating_sub(vocabulary.len()));
    vocabulary.extend(technical.map(str::to_owned));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrong_conversation_and_wrong_project_cannot_provide_predictions() {
        let context = json!({
            "conversationId": "chat", "rootId": "project", "feedback": [], "corrections": [],
            "history": [{"text": "zarpe o navio agora", "scope": "session"}]
        });
        for (conversation, root) in [("elsewhere", "project"), ("chat", "other")] {
            let (model, _) = load_context(context.clone(), conversation, root);
            assert_eq!(model.continuation("zarpe o navio ", 0.4), None);
        }
        let (model, _) = load_context(context, "chat", "project");
        assert_eq!(model.continuation("zarpe o navio ", 0.4).as_deref(), Some("agora"));
    }

    #[test]
    fn feedback_roundtrip_uses_a_stable_identifier_instead_of_the_draft() {
        let signal = Feedback { fingerprint: u64::MAX, features: [0.5; 6], saved: 0, retained: 0. };
        let mut reply = encode_updates("project", Updates { feedback: vec![signal; 3], corrections: vec![] });
        assert_eq!(reply["feedback"][0]["fingerprint"], "ffffffffffffffff");
        reply["conversationId"] = json!("chat");
        reply["history"] = json!([]);
        let (_, learning) = load_context(reply, "chat", "project");
        assert_eq!(learning.ranker.affinity(u64::MAX), None);
    }
}
