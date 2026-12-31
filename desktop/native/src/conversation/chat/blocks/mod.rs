mod retries;
mod tools;
mod trail;

#[cfg(test)]
mod tests;

use serde_json::Value;
use std::sync::Arc;

use crate::host::store::Message;

pub(super) use retries::retry_summary;
use retries::is_retry_notice;
pub use tools::{TOOL_KINDS, ToolKind, ToolState, ToolStep, parse_step, read_step, step_status};
pub use trail::{ItemKind, TrailItem, live_item, trail_end, trail_items, trail_open, trail_summary};
pub(crate) use trail::duration;

#[derive(Clone, Debug, PartialEq)]
pub struct Block {
    pub key: i64,
    pub head: bool,
    pub body: BlockBody,
}

#[derive(Clone, Debug, PartialEq)]
pub enum BlockBody {
    Row(Arc<Message>),
    Steps(Vec<Arc<Message>>),
    Retries(Vec<Arc<Message>>),
}

impl Block {
    pub(super) fn rows(&self) -> &[Arc<Message>] {
        match &self.body {
            BlockBody::Row(row) => std::slice::from_ref(row),
            BlockBody::Steps(rows) | BlockBody::Retries(rows) => rows,
        }
    }
}

fn has_sender(row: &Message) -> bool {
    match row.sender.as_ref() {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(value)) => value.as_f64().is_some_and(|value| value != 0.0),
        Some(Value::String(value)) => !value.is_empty(),
        Some(_) => true,
    }
}

pub(super) fn is_notice(row: &Message) -> bool {
    row.role == "system" && row.sender.is_none()
}

pub(crate) fn is_agent_row(row: &Message) -> bool {
    has_sender(row)
        || matches!(
            row.role.as_str(),
            "assistant" | "reasoning" | "activity" | "tool"
        )
}

fn sender_field<'a>(row: &'a Message, field: &str) -> Option<&'a Value> {
    row.sender.as_ref()?.get(field)
}

fn speaker_engine(row: &Message) -> Option<&str> {
    sender_field(row, "engine")
        .and_then(Value::as_str)
        .or(row.engine.as_deref())
}

fn same_speaker(first: &Message, second: &Message) -> bool {
    first.actor_id == second.actor_id
        && speaker_engine(first) == speaker_engine(second)
        && ["id", "model", "effort"]
            .into_iter()
            .all(|field| sender_field(first, field) == sender_field(second, field))
}

pub(crate) fn is_subagent_to_principal(row: &Message) -> bool {
    row.role == "assistant"
        && row.actor_id.starts_with("principal:")
        && has_sender(row)
        && sender_field(row, "id").and_then(Value::as_str) != Some(row.actor_id.as_str())
}

#[cfg(test)]
pub fn group_rows(rows: &[Arc<Message>]) -> Vec<Block> {
    group_tail(Vec::new(), rows, None)
}

fn contains_only_subagents(block: &Block) -> bool {
    match &block.body {
        BlockBody::Steps(steps) => steps.iter().all(|row| is_subagent_to_principal(row)),
        BlockBody::Row(_) | BlockBody::Retries(_) => false,
    }
}

fn group_tail<'a>(
    mut blocks: Vec<Block>,
    rows: &'a [Arc<Message>],
    mut host_previous: Option<&'a Message>,
) -> Vec<Block> {
    let mut subagents_only = blocks.last().is_some_and(contains_only_subagents);
    for row in rows {
        if is_retry_notice(row) {
            append_retry(&mut blocks, row);
            subagents_only = false;
            host_previous = Some(row);
            continue;
        }
        let last = blocks.last_mut();
        if is_subagent_to_principal(row) {
            if let Some(Block {
                body: BlockBody::Steps(steps),
                ..
            }) = last
                && steps[0].actor_id == row.actor_id
            {
                steps.push(Arc::clone(row));
            } else {
                let head = !host_previous
                    .is_some_and(|host| is_agent_row(host) && host.actor_id == row.actor_id);
                blocks.push(Block {
                    key: row.id,
                    head,
                    body: BlockBody::Steps(vec![Arc::clone(row)]),
                });
                subagents_only = true;
            }
            continue;
        }

        let in_trail = matches!(row.role.as_str(), "activity" | "reasoning");
        let continues_subagent_trail = subagents_only
            && last
                .as_ref()
                .is_some_and(|block| block.rows()[0].actor_id == row.actor_id);
        let head = is_agent_row(row)
            && !host_previous.is_some_and(|host| is_agent_row(host) && same_speaker(host, row))
            && !(continues_subagent_trail
                && !in_trail
                && last.as_ref().is_some_and(|block| block.head));
        if !in_trail {
            blocks.push(Block {
                key: row.id,
                head,
                body: BlockBody::Row(Arc::clone(row)),
            });
        } else if let Some(Block {
            body: BlockBody::Steps(steps),
            ..
        }) = last
            && (!head || continues_subagent_trail)
        {
            steps.push(Arc::clone(row));
        } else {
            blocks.push(Block {
                key: row.id,
                head,
                body: BlockBody::Steps(vec![Arc::clone(row)]),
            });
        }
        subagents_only = false;
        host_previous = Some(row);
    }
    blocks
}

fn append_retry(blocks: &mut Vec<Block>, row: &Arc<Message>) {
    if let Some(Block { body: BlockBody::Retries(notices), .. }) = blocks.last_mut()
        && notices[0].conversation_id == row.conversation_id
        && same_speaker(&notices[0], row)
    {
        notices.push(Arc::clone(row));
    } else {
        blocks.push(Block {
            key: row.id,
            head: false,
            body: BlockBody::Retries(vec![Arc::clone(row)]),
        });
    }
}

pub fn regroup_rows(previous: &[Block], rows: &[Arc<Message>]) -> Vec<Block> {
    let mut tail = rows;
    let prefix = previous
        .iter()
        .take_while(|block| {
            let Some((candidate, rest)) = tail.split_at_checked(block.rows().len()) else {
                return false;
            };
            if !block
                .rows()
                .iter()
                .zip(candidate)
                .all(|(old, new)| Arc::ptr_eq(old, new))
            {
                return false;
            }
            tail = rest;
            true
        })
        .count();

    let mut blocks = previous[..prefix].to_vec();
    if tail.is_empty() {
        return blocks;
    }
    let mut old_rows = previous[prefix..].iter().flat_map(Block::rows);
    let has_matching_rows = tail.iter().all(|row| {
        old_rows.next().is_some_and(|old| {
            if Arc::ptr_eq(old, row) {
                return true;
            }
            let same_message = old.id == row.id && old.role == row.role && old.conversation_id == row.conversation_id;
            same_message && same_speaker(old, row) && is_retry_notice(old) == is_retry_notice(row)
        })
    });
    let same_structure = has_matching_rows && old_rows.next().is_none();

    if same_structure {
        for old in &previous[prefix..] {
            let (updated, rest) = tail.split_at(old.rows().len());
            let body = match &old.body {
                BlockBody::Row(_) => BlockBody::Row(Arc::clone(&updated[0])),
                BlockBody::Steps(_) => BlockBody::Steps(updated.to_vec()),
                BlockBody::Retries(_) => BlockBody::Retries(updated.to_vec()),
            };
            blocks.push(Block {
                key: old.key,
                head: old.head,
                body,
            });
            tail = rest;
        }
        return blocks;
    }

    let host_previous = rows[..rows.len() - tail.len()]
        .iter()
        .rev()
        .map(Arc::as_ref)
        .find(|row| !is_subagent_to_principal(row));
    group_tail(blocks, tail, host_previous)
}
