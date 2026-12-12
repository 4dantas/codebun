use std::sync::Arc;

use super::{TOOL_KINDS, ToolKind, ToolState, ToolStep, is_agent_row, is_subagent_to_principal, parse_step, same_speaker, step_status};
use crate::design::i18n::pick;
use crate::host::store::Message;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ItemKind {
    Tool(ToolKind),
    Reasoning,
    SubagentMessage,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TrailItem {
    pub row: Arc<Message>,
    pub kind: ItemKind,
    pub state: ToolState,
    pub seconds: u64,
    pub step: Option<ToolStep>,
}

pub fn trail_end<'a>(rows: &[Arc<Message>], next: Option<&'a Message>) -> Option<&'a str> {
    let next = next.filter(|row| is_agent_row(row) && !is_subagent_to_principal(row))?;
    let same_turn = match rows.iter().rfind(|row| !is_subagent_to_principal(row)) {
        Some(host) => same_speaker(host, next),
        None => rows
            .first()
            .is_some_and(|first| first.actor_id == next.actor_id),
    };
    same_turn.then_some(next.recorded_at.as_str())
}

fn timestamp_ms(timestamp: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(timestamp).ok().map(|at| at.timestamp_millis())
}

pub(super) fn gap(from: &str, to: Option<&str>) -> u64 {
    match (timestamp_ms(from), to.and_then(timestamp_ms)) {
        (Some(from), Some(to)) => ((to - from + 500) / 1000).max(0) as u64,
        _ => 0,
    }
}

pub fn trail_items(
    rows: &[Arc<Message>],
    next_at: Option<&str>,
    current: bool,
    writing: bool,
) -> Vec<TrailItem> {
    rows.iter()
        .enumerate()
        .map(|(index, row)| {
            let end = rows.get(index + 1).map(|next| next.recorded_at.as_str()).or(next_at);
            let (kind, state, step) = if is_subagent_to_principal(row) {
                (ItemKind::SubagentMessage, ToolState::Done, None)
            } else if row.role == "reasoning" {
                let state = if writing && index + 1 == rows.len() {
                    ToolState::Running
                } else {
                    ToolState::Done
                };
                (ItemKind::Reasoning, state, None)
            } else {
                let step = parse_step(&row.text);
                let mut state = step_status(&step.state);
                if state == ToolState::Running && !current {
                    state = ToolState::Stale;
                }
                (
                    ItemKind::Tool(step.kind.unwrap_or(ToolKind::Other)),
                    state,
                    Some(step),
                )
            };
            TrailItem {
                row: Arc::clone(row),
                kind,
                state,
                seconds: gap(&row.recorded_at, end),
                step,
            }
        })
        .collect()
}

#[derive(Clone, Debug, PartialEq)]
pub struct TrailPart {
    pub text: String,
    pub compact: String,
    pub kind: Option<ItemKind>,
    pub failed: bool,
}

pub fn trail_summary(items: &[TrailItem], locale: &str) -> Vec<TrailPart> {
    let mut parts = Vec::new();
    let mut thoughts = items
        .iter()
        .filter(|item| item.kind == ItemKind::Reasoning)
        .peekable();
    if thoughts.peek().is_some() {
        let seconds = thoughts
            .map(|item| item.seconds)
            .fold(0, u64::saturating_add);
        let thought = pick(locale, "Pensou", "Thought");
        let text = if seconds > 0 {
            format!("{thought} {}", duration(seconds))
        } else {
            thought.to_owned()
        };
        parts.push(TrailPart {
            text,
            compact: (seconds > 0).then(|| duration(seconds)).unwrap_or_default(),
            kind: None,
            failed: false,
        });
    }

    for kind in
        std::iter::once(ItemKind::SubagentMessage).chain(TOOL_KINDS.into_iter().map(ItemKind::Tool))
    {
        let (portuguese, english) = match kind {
            ItemKind::SubagentMessage => (
                ("mensagem de subagente", "mensagens de subagentes"),
                ("subagent message", "subagent messages"),
            ),
            ItemKind::Tool(ToolKind::Read) => (("leitura", "leituras"), ("read", "reads")),
            ItemKind::Tool(ToolKind::Search) => (("busca", "buscas"), ("search", "searches")),
            ItemKind::Tool(ToolKind::List) => (("listagem", "listagens"), ("listing", "listings")),
            ItemKind::Tool(ToolKind::Run) => (("comando", "comandos"), ("command", "commands")),
            ItemKind::Tool(ToolKind::Edit) => (("edição", "edições"), ("edit", "edits")),
            ItemKind::Tool(ToolKind::Write) => (
                ("arquivo criado", "arquivos criados"),
                ("file written", "files written"),
            ),
            ItemKind::Tool(ToolKind::Web) => (
                ("consulta na web", "consultas na web"),
                ("web lookup", "web lookups"),
            ),
            ItemKind::Tool(ToolKind::Other) => (("ferramenta", "ferramentas"), ("tool", "tools")),
            ItemKind::Tool(ToolKind::Delegate) | ItemKind::Reasoning => continue,
        };
        let count = items.iter().filter(|item| item.kind == kind).count();
        if count > 0 {
            let word = plural(locale, count, portuguese, english);
            parts.push(TrailPart {
                text: format!("{count} {word}"),
                compact: count.to_string(),
                kind: Some(kind),
                failed: false,
            });
        }
    }

    let failed = items
        .iter()
        .filter(|item| item.state == ToolState::Failed)
        .count();
    if failed > 0 {
        let word = plural(locale, failed, ("falhou", "falharam"), ("failed", "failed"));
        parts.push(TrailPart {
            text: format!("{failed} {word}"),
            compact: failed.to_string(),
            kind: None,
            failed: true,
        });
    }
    parts
}

fn plural(
    locale: &str,
    count: usize,
    pt: (&'static str, &'static str),
    en: (&'static str, &'static str),
) -> &'static str {
    if count == 1 {
        pick(locale, pt.0, en.0)
    } else {
        pick(locale, pt.1, en.1)
    }
}

pub(crate) use crate::design::format::format_duration_seconds as duration;

pub fn live_item(items: &[TrailItem]) -> Option<&TrailItem> {
    items
        .iter()
        .rev()
        .find(|item| item.state == ToolState::Running)
}

pub fn trail_open(items: &[TrailItem], expanded: bool) -> bool {
    expanded || items.iter().any(|item| item.state == ToolState::Failed)
}
