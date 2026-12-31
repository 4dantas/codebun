mod tree;
pub use tree::board;
#[cfg(test)]
pub use tree::task_tree;
mod selection;
pub use selection::{agents_of, models_of, with_agent, with_no_models, with_model};

use std::collections::HashMap;
use std::sync::Arc;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use crate::design::format::{format_duration, seed_hash};
use crate::host::store::Message;

pub use crate::design::format::{bytes_from_integer as bytes, compact_through_millions, usd_without_grouping};
pub use crate::host::delegation::{ChangeSet, Finding, NativeAgent, Task, is_active, latest_review, read_snapshot_list};

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: Option<f64>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct ToolStep {
    pub title: String,
    pub state: String,
    pub kind: Option<String>,
    pub target: Option<String>,
    pub detail: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Plugin {
    pub id: String,
    pub connected: bool,
    pub probe: Option<Probe>,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
#[serde(default)]
pub struct Probe {
    pub available: bool,
    pub authenticated: Option<bool>,
}

pub fn read_snapshot_value<T: DeserializeOwned + Default>(snapshot: &Value, pointer: &str) -> T {
    snapshot.pointer(pointer).and_then(|value| T::deserialize(value).ok()).unwrap_or_default()
}

pub fn usage_of(snapshot: &Value, id: &str) -> Option<Usage> {
    snapshot.get("usage")?.get(id).and_then(|value| Usage::deserialize(value).ok())
}

pub fn step_of(snapshot: &Value, id: &str) -> Option<ToolStep> {
    snapshot.get("activity")?.get(id).and_then(|value| ToolStep::deserialize(value).ok())
}

pub fn terminal(state: &str) -> bool {
    matches!(state, "completed" | "failed" | "cancelled" | "unknown")
}

pub fn is_live(task: &Task) -> bool {
    !terminal(&task.state)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Guide {
    Line,
    Blank,
    Tee,
    Elbow,
}

#[derive(Clone, Copy, Debug)]
pub enum Member<'a> {
    Task(&'a Task),
    Native(&'a NativeAgent),
}

impl Member<'_> {
    #[cfg(test)]
    fn label(&self) -> String {
        match self {
            Member::Task(task) => task.id.clone(),
            Member::Native(agent) => format!("*{}", agent.id),
        }
    }

    pub fn state(&self) -> &str {
        match self {
            Member::Task(task) => &task.state,
            Member::Native(agent) => &agent.state,
        }
    }

    fn ended(&self) -> i64 {
        match self {
            Member::Task(task) => millis(&task.updated_at).unwrap_or(0),
            Member::Native(agent) => agent.updated_at,
        }
    }
}

pub type TreeRow<'a> = (Vec<Guide>, Member<'a>);

pub fn model_label(model: Option<&str>, effort: Option<&str>) -> Option<String> {
    let parts: Vec<&str> = [model, effort].into_iter().flatten().filter(|part| !part.is_empty()).collect();
    (!parts.is_empty()).then(|| parts.join(" · "))
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Role {
    Principal,
    #[default]
    Task,
    Native,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct AgentView {
    pub role: Role,
    pub id: String,
    pub name: String,
    pub task_id: Option<String>,
    pub engine: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub title: String,
    pub state: String,
    pub step: Option<ToolStep>,
    pub error: Option<String>,
    pub since: Option<i64>,
    pub took: Option<i64>,
    pub tokens: u64,
    pub cost_usd: Option<f64>,
    pub editing: bool,
    pub changes: Option<String>,
}

impl AgentView {
    pub fn label(&self) -> String {
        [Some(self.name.as_str()), self.model.as_deref(), self.effort.as_deref()]
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" · ")
    }
}

pub fn millis(iso: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(iso).ok().map(|at| at.timestamp_millis())
}

pub fn tokens(usage: Option<Usage>) -> u64 {
    usage.map_or(0, |usage| usage.input_tokens + usage.output_tokens)
}

pub fn task_duration(task: &Task) -> Option<i64> {
    let span = |from: Option<&str>, to: Option<&str>| Some((millis(to?)? - millis(from?)?).max(0));
    let (started, completed) = (task.started_at.as_deref(), task.completed_at.as_deref());
    span(started, completed).or_else(|| {
        terminal(&task.state)
            .then(|| span(started.or(Some(&task.created_at)), completed.or(Some(&task.updated_at))))
            .flatten()
    })
}

pub fn task_agent(task: &Task, step: Option<ToolStep>, usage: Option<Usage>) -> AgentView {
    let live = is_live(task);
    let started = millis(task.started_at.as_deref().unwrap_or(&task.created_at));
    let status = task.change_set.as_ref().map(|set| set.status.as_str());
    AgentView {
        role: Role::Task,
        id: task.id.clone(),
        name: agent_name(&task.id, task.name.as_deref()),
        task_id: Some(task.id.clone()),
        engine: task.engine.clone(),
        model: task.model.clone(),
        effort: task.effort.clone(),
        title: task.prompt.trim().lines().next().unwrap_or_default().to_owned(),
        state: task.state.clone(),
        step: step.filter(|_| live),
        error: task.error.clone(),
        since: started.filter(|_| live && task.state != "queued"),
        took: task_duration(task).filter(|_| !live),
        tokens: tokens(usage),
        cost_usd: usage.and_then(|usage| usage.cost_usd),
        editing: task.editing,
        changes: status.filter(|status| !live && matches!(*status, "pending" | "conflict")).map(str::to_owned),
    }
}

pub fn native_agent(agent: &NativeAgent) -> AgentView {
    let running = agent.state == "running";
    let detail = agent.detail.clone().filter(|detail| !detail.is_empty());
    AgentView {
        role: Role::Native,
        id: agent.id.clone(),
        name: agent_name(&agent.id, agent.name.as_deref()),
        engine: agent.engine.clone(),
        title: agent.title.clone(),
        state: agent.state.clone(),
        step: detail
            .clone()
            .filter(|_| running)
            .map(|title| ToolStep { title, state: "running".into(), ..ToolStep::default() }),
        error: detail.filter(|_| agent.state == "failed"),
        since: running.then_some(agent.started_at),
        took: (!running).then_some(agent.updated_at - agent.started_at),
        ..AgentView::default()
    }
}

#[allow(dead_code)]
pub fn match_native<'a>(target: &str, agents: &'a [NativeAgent]) -> Option<&'a NativeAgent> {
    (!target.is_empty()).then(|| agents.iter().rfind(|agent| agent.title == target)).flatten()
}

#[allow(dead_code)]
pub fn delegate_run(kinds: &[&str], index: usize) -> Option<(usize, bool)> {
    let delegate = |step_kind: usize| kinds.get(step_kind) == Some(&"delegate");
    if !delegate(index) {
        return None;
    }
    let (mut start, mut end) = (index, index);
    while start > 0 && delegate(start - 1) {
        start -= 1;
    }
    while delegate(end + 1) {
        end += 1;
    }
    (end > start).then(|| (end - start + 1, start == index))
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Mark {
    Done,
    Doing,
    Todo,
}

fn parse_plan_line(line: &str) -> Option<(Mark, &str)> {
    let line = line.trim_start();
    let digits = line.len() - line.trim_start_matches(|c: char| c.is_ascii_digit()).len();
    let bullet = line.strip_prefix(['-', '*', '+']).or_else(|| (digits > 0).then(|| line[digits..].strip_prefix(['.', ')'])).flatten());
    let (mark, rest) = match bullet {
        Some(rest) => {
            let boxed = rest.starts_with(char::is_whitespace).then(|| rest.trim_start())?;
            let mut chars = boxed.strip_prefix('[')?.chars();
            let mark = match chars.next()? {
                ' ' => Mark::Todo,
                'x' | 'X' => Mark::Done,
                _ => return None,
            };
            (mark, chars.as_str().strip_prefix(']')?)
        }
        None => {
            let (word, rest) = line.split_once(':')?;
            let mark = match word.trim_end().to_ascii_lowercase().as_str() {
                "pending" => Mark::Todo,
                "completed" => Mark::Done,
                "inprogress" | "in_progress" | "in progress" => Mark::Doing,
                _ => return None,
            };
            (mark, rest)
        }
    };
    let text = rest.trim();
    (rest.starts_with(char::is_whitespace) && !text.is_empty()).then_some((mark, text))
}

pub fn plan_items(plan: &str) -> Option<Vec<(Mark, String)>> {
    let items = plan
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| parse_plan_line(line).map(|(mark, text)| (mark, text.to_owned())))
        .collect::<Option<Vec<_>>>()?;
    (!items.is_empty()).then_some(items)
}

pub fn running_native(agents: &[NativeAgent]) -> usize {
    agents.iter().filter(|agent| agent.state == "running").count()
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Tone {
    Neutral,
    Accent,
    Success,
    Warning,
    Error,
    Info,
}

pub fn state_style(state: &str) -> (Tone, &'static str, &'static str) {
    match state {
        "idle" => (Tone::Neutral, "pronto", "ready"),
        "queued" => (Tone::Neutral, "na fila", "queued"),
        "starting" => (Tone::Info, "iniciando", "starting"),
        "running" => (Tone::Accent, "trabalhando", "working"),
        "waiting" => (Tone::Warning, "aguardando", "waiting"),
        "cancelling" => (Tone::Warning, "interrompendo", "stopping"),
        "completed" => (Tone::Success, "concluída", "done"),
        "failed" => (Tone::Error, "falhou", "failed"),
        "cancelled" => (Tone::Neutral, "cancelada", "cancelled"),
        _ => (Tone::Error, "desconhecido", "unknown"),
    }
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Connection {
    Connected,
    Login,
    Missing,
    Off,
    Checking,
}

impl Connection {
    pub fn style(self) -> (Tone, &'static str, &'static str) {
        match self {
            Self::Connected => (Tone::Success, "conectado", "connected"),
            Self::Login => (Tone::Warning, "precisa de login", "needs sign-in"),
            Self::Missing => (Tone::Error, "não instalado", "not installed"),
            Self::Off => (Tone::Neutral, "não conectado", "not connected"),
            Self::Checking => (Tone::Neutral, "verificando…", "checking…"),
        }
    }
}

pub fn connection(plugin: Option<&Plugin>) -> Connection {
    let Some((plugin, probe)) = plugin.and_then(|plugin| Some((plugin, plugin.probe.as_ref()?))) else {
        return Connection::Checking;
    };
    if !probe.available {
        Connection::Missing
    } else if !plugin.connected {
        Connection::Off
    } else if probe.authenticated == Some(false) {
        Connection::Login
    } else {
        Connection::Connected
    }
}

pub fn merge_rows(old: &[Arc<Message>], next: Vec<Message>) -> Option<Vec<Arc<Message>>> {
    let known: HashMap<i64, &Arc<Message>> = old.iter().map(|row| (row.id, row)).collect();
    let rows: Vec<Arc<Message>> = next
        .into_iter()
        .map(|row| match known.get(&row.id) {
            Some(same) if ***same == row => (*same).clone(),
            _ => Arc::new(row),
        })
        .collect();
    let same = rows.len() == old.len() && rows.iter().zip(old).all(|(previous, next_message)| Arc::ptr_eq(previous, next_message));
    (!same).then_some(rows)
}

pub(crate) struct ModelChange<'a> {
    pub(crate) engine: &'a str,
    pub(crate) shown: &'a [String],
    pub(crate) id: Option<&'a str>,
    pub(crate) on: bool,
}

const FIRST_NAMES: [&str; 32] = [
    "Alex", "Ari", "Bento", "Bia", "Caio", "Clara", "Davi", "Dora", "Eli", "Eva", "Flora", "Gael", "Hugo", "Iara",
    "Ivo", "Jade", "Lia", "Lina", "Luca", "Luna", "Maia", "Mila", "Nara", "Nico", "Noa", "Otto", "Ravi", "Rita",
    "Rosa", "Theo", "Tina", "Yuri",
];

pub fn agent_name(id: &str, name: Option<&str>) -> String {
    name.filter(|name| name.chars().count() <= 80 && !name.chars().any(char::is_control))
        .and_then(|name| name.split_whitespace().next())
        .map_or_else(|| FIRST_NAMES[seed_hash(id) as usize % FIRST_NAMES.len()].to_owned(), str::to_owned)
}

pub fn duration(milliseconds: i64) -> String {
    format_duration(milliseconds, false)
}

fn mentions_tests(line: &str) -> bool {
    let line = line.to_lowercase();
    let commands = ["bun test", "npm test", "pnpm test", "yarn test", "pytest", "cargo test", "go test", "vitest", "jest"];
    let words: Vec<&str> = line.split(|c: char| !c.is_alphanumeric()).filter(|word| !word.is_empty()).collect();
    commands.iter().any(|command| line.contains(command))
        || words.iter().any(|word| matches!(*word, "test" | "teste" | "testes" | "tests"))
        || words.windows(2).any(|pair| {
            pair[0].chars().all(|c| c.is_ascii_digit()) && (pair[1].starts_with("pass") || pair[1].starts_with("fail"))
        })
}

pub fn test_report(result: Option<&str>) -> Option<String> {
    let lines: Vec<&str> = result?
        .lines()
        .map(|line| line.trim_start_matches(|c: char| "-*+#>".contains(c) || c.is_whitespace()).trim())
        .filter(|line| !line.is_empty())
        .collect();
    let matched: Vec<&str> = lines.iter().copied().filter(|line| mentions_tests(line)).take(2).collect();
    let picked = if matched.is_empty() { (*lines.last()?).to_owned() } else { matched.join(" · ") };
    Some(match picked.char_indices().nth(160) {
        Some(_) => picked.chars().take(159).chain(['…']).collect(),
        None => picked,
    })
}

#[derive(Debug, PartialEq)]
pub struct Participant {
    pub task: Task,
    pub status: String,
    pub duration_ms: Option<i64>,
    pub tokens: u64,
    pub cost_usd: Option<f64>,
    pub files: u64,
    pub added: u64,
    pub removed: u64,
    pub test_report: Option<String>,
    pub can_choose: bool,
}

#[derive(Debug, PartialEq)]
pub struct Comparison {
    pub prompt: String,
    pub participants: Vec<Participant>,
}

pub fn group_comparisons(tasks: &[Task], snapshot: &Value) -> Vec<Comparison> {
    let mut order: Vec<&str> = Vec::new();
    let mut groups: HashMap<&str, Vec<&Task>> = HashMap::new();
    for task in tasks {
        let Some(group_id) = task.group.as_deref().filter(|group_id| !group_id.is_empty()) else { continue };
        let group_tasks = groups.entry(group_id).or_default();
        if group_tasks.is_empty() {
            order.push(group_id);
        }
        group_tasks.push(task);
    }
    order
        .into_iter()
        .rev()
        .map(|group_id| {
            let mut group_tasks = groups.remove(group_id).unwrap_or_default();
            group_tasks.sort_by(|first_task, second_task| first_task.created_at.cmp(&second_task.created_at).then_with(|| first_task.id.cmp(&second_task.id)));
            let has_winner = group_tasks.iter().any(|task| task.change_set.as_ref().is_some_and(|set| set.status == "applied"));
            let participants = group_tasks
                .iter()
                .map(|task| comparison_participant(task, snapshot, has_winner))
                .collect();
            Comparison { prompt: group_tasks.first().map(|task| task.prompt.clone()).unwrap_or_default(), participants }
        })
        .collect()
}

fn comparison_participant(task: &Task, snapshot: &Value, has_winner: bool) -> Participant {
    let usage = usage_of(snapshot, &task.id);
    let change = task.change_set.as_ref();
    let (files, added, removed) = change.map_or((0, 0, 0), |set| {
        (set.files_changed.unwrap_or(0), set.lines_added.unwrap_or(0), set.lines_removed.unwrap_or(0))
    });
    Participant {
        status: if task.discarded {
            "discarded".into()
        } else {
            change.map_or_else(|| "pending".into(), |set| set.status.clone())
        },
        duration_ms: task_duration(task),
        tokens: tokens(usage),
        cost_usd: usage.and_then(|usage| usage.cost_usd),
        files,
        added,
        removed,
        test_report: test_report(task.result.as_deref()),
        can_choose: !has_winner
            && !task.discarded
            && change.is_some_and(|set| {
                set.status == "pending" && (set.result_commit.is_some() || task.state == "completed")
            }),
        task: task.clone(),
    }
}

#[cfg(test)]
mod tests;
