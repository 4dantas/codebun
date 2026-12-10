use std::collections::HashMap;
use std::sync::Arc;

use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value, json};

use crate::design::format::format_duration;
use crate::host::store::Message;

pub use crate::design::format::{bytes_from_integer as bytes, compact_through_millions, usd_without_grouping};
pub use crate::host::delegation::{ChangeSet, Finding, NativeAgent, Task, is_active, read_snapshot_list};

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

pub fn task_tree<'a>(tasks: &[&'a Task], natives: &[&'a NativeAgent]) -> Vec<TreeRow<'a>> {
    fn push_subtree_rows<'a>(
        own: Vec<&'a NativeAgent>,
        children: Vec<&'a Task>,
        trail: &[Guide],
        all: (&[&'a Task], &[&'a NativeAgent]),
        rows: &mut Vec<TreeRow<'a>>,
    ) {
        let count = own.len() + children.len();
        let first = own.len();
        let with = |guide| trail.iter().copied().chain([guide]).collect::<Vec<_>>();
        for (index, native) in own.into_iter().enumerate() {
            let guide = if index + 1 == count { Guide::Elbow } else { Guide::Tee };
            rows.push((with(guide), Member::Native(native)));
        }
        for (index, task) in children.into_iter().enumerate() {
            let last = first + index + 1 == count;
            rows.push((with(if last { Guide::Elbow } else { Guide::Tee }), Member::Task(task)));
            push_subtree_rows(
                all.1.iter().copied().filter(|agent| agent.actor_id == task.id).collect(),
                all.0.iter().copied().filter(|child| child.parent_id == task.id && child.id != task.id).collect(),
                &with(if last { Guide::Blank } else { Guide::Line }),
                all,
                rows,
            );
        }
    }
    let known = |id: &str| tasks.iter().any(|task| task.id == id);
    let mut rows = Vec::new();
    push_subtree_rows(
        natives.iter().copied().filter(|agent| !known(&agent.actor_id)).collect(),
        tasks.iter().copied().filter(|task| !known(&task.parent_id)).collect(),
        &[],
        (tasks, natives),
        &mut rows,
    );
    rows
}

pub fn board<'a>(tasks: &'a [Task], natives: &'a [NativeAgent]) -> (Vec<TreeRow<'a>>, Vec<Member<'a>>) {
    let live: Vec<&Task> = tasks.iter().filter(|task| is_live(task)).collect();
    let running: Vec<&NativeAgent> = natives.iter().filter(|agent| agent.state == "running").collect();
    let mut finished: Vec<Member> = tasks
        .iter()
        .filter(|task| !is_live(task))
        .map(Member::Task)
        .chain(natives.iter().filter(|agent| agent.state != "running").map(Member::Native))
        .collect();
    finished.sort_by_key(|member| std::cmp::Reverse(member.ended()));
    (task_tree(&live, &running), finished)
}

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

pub fn task_agent(task: &Task, step: Option<ToolStep>, usage: Option<Usage>) -> AgentView {
    let live = is_live(task);
    let created = millis(&task.created_at);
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
        since: created.filter(|_| live && task.state != "queued"),
        took: (!live).then(|| millis(&task.updated_at).zip(created).map(|(end, start)| end - start)).flatten(),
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

pub fn agents_of(value: &Value) -> Option<Vec<&str>> {
    value.get("agents")?.as_array().map(|list| list.iter().filter_map(Value::as_str).collect())
}

pub fn models_of<'a>(value: &'a Value, engine: &str) -> Option<Vec<&'a str>> {
    value.get("models")?.get(engine)?.as_array().map(|list| list.iter().filter_map(Value::as_str).collect())
}

pub fn with_agent(value: &Value, engine: &str, on: bool, catalogue: &crate::design::agents::Agents) -> Value {
    let kept = agents_of(value);
    let agents: Vec<&str> = catalogue.ids().iter().map(|id| id.as_str())
        .filter(|&id| if id == engine { on } else { kept.as_ref().is_none_or(|kept| kept.contains(&id)) })
        .collect();
    if agents.is_empty() {
        return value.clone();
    }
    let mut next = value.as_object().cloned().unwrap_or_default();
    next.remove("agents");
    if agents.len() != catalogue.ids().len() {
        next.insert("agents".into(), json!(agents));
    }
    Value::Object(next)
}

pub fn with_no_models(value: &Value, engine: &str) -> Value {
    let mut next = value.clone();
    next["models"][engine] = json!([]);
    next
}

pub fn with_model(value: &Value, engine: &str, shown: &[String], id: Option<&str>, on: bool) -> Value {
    let mut models: Map<String, Value> = value.get("models").and_then(Value::as_object).cloned().unwrap_or_default();
    match id {
        None if on => {
            models.remove(engine);
        }
        None if !shown.is_empty() => {
            models.insert(engine.into(), json!(shown));
        }
        None => {}
        Some(id) => {
            let kept = models_of(value, engine);
            let list: Vec<&String> = shown
                .iter()
                .filter(|item| {
                    if item.as_str() == id { on } else { kept.as_ref().is_none_or(|kept| kept.contains(&item.as_str())) }
                })
                .collect();
            if list.is_empty() {
                return value.clone();
            }
            models.insert(engine.into(), json!(list));
        }
    }
    let mut next = value.as_object().cloned().unwrap_or_default();
    next.remove("models");
    if !models.is_empty() {
        next.insert("models".into(), Value::Object(models));
    }
    Value::Object(next)
}

pub fn latest_review<'a>(tasks: &'a [Task], review_target: &str, root_id: Option<&str>) -> Option<&'a Task> {
    let mut latest: Option<&Task> = None;
    for task in tasks {
        if task.review.as_ref().is_some_and(|review| review.review_target == review_target)
            && (review_target != "local" || Some(task.root_id.as_str()) == root_id)
            && latest.is_none_or(|latest| task.created_at > latest.created_at)
        {
            latest = Some(task);
        }
    }
    latest
}

const FIRST_NAMES: [&str; 32] = [
    "Alex", "Ari", "Bento", "Bia", "Caio", "Clara", "Davi", "Dora", "Eli", "Eva", "Flora", "Gael", "Hugo", "Iara",
    "Ivo", "Jade", "Lia", "Lina", "Luca", "Luna", "Maia", "Mila", "Nara", "Nico", "Noa", "Otto", "Ravi", "Rita",
    "Rosa", "Theo", "Tina", "Yuri",
];

pub fn seed_hash(seed: &str) -> u32 {
    seed.encode_utf16().fold(2166136261, |hash: u32, unit| (hash ^ u32::from(unit)).wrapping_mul(16777619))
}

pub fn agent_name(id: &str, name: Option<&str>) -> String {
    name.filter(|name| name.chars().count() <= 80 && !name.chars().any(char::is_control))
        .and_then(|name| name.split_whitespace().next())
        .map_or_else(|| FIRST_NAMES[seed_hash(id) as usize % FIRST_NAMES.len()].to_owned(), str::to_owned)
}

pub fn duration(milliseconds: i64) -> String {
    format_duration(milliseconds, false)
}

pub fn patch_stats(patch: &str) -> (u64, u64, u64) {
    let (mut files, mut added, mut removed) = (0, 0, 0);
    let (mut in_hunk, mut has_header) = (false, false);
    let lines: Vec<&str> = patch.lines().collect();
    for (index, line) in lines.iter().enumerate() {
        if line.starts_with("diff --git a/") || line.starts_with("diff --cc ") || line.starts_with("diff --combined ") {
            files += 1;
            (has_header, in_hunk) = (true, false);
        } else if line.starts_with("--- ") && lines.get(index + 1).is_some_and(|next| next.starts_with("+++ ")) {
            if !has_header {
                files += 1;
            }
            (has_header, in_hunk) = (false, false);
        } else if line.starts_with("@@") {
            files = files.max(1);
            in_hunk = true;
        } else if in_hunk && line.starts_with('+') {
            added += 1;
        } else if in_hunk && line.starts_with('-') {
            removed += 1;
        }
    }
    (files, added, removed)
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
    let (files, added, removed) = match change {
        Some(set) if set.files_changed.is_some() => (
            set.files_changed.unwrap_or(0),
            set.lines_added.unwrap_or(0),
            set.lines_removed.unwrap_or(0),
        ),
        _ => patch_stats(change.and_then(|set| set.patch.as_deref()).unwrap_or_default()),
    };
    let span = |from: Option<&str>, to: Option<&str>| {
        Some((millis(to?)? - millis(from?)?).max(0))
    };
    let (started, completed) = (task.started_at.as_deref(), task.completed_at.as_deref());
    let duration_ms = span(started, completed).or_else(|| {
        terminal(&task.state)
            .then(|| span(started.or(Some(&task.created_at)), completed.or(Some(&task.updated_at))))
            .flatten()
    });
    Participant {
        status: if task.discarded {
            "discarded".into()
        } else {
            change.map_or_else(|| "pending".into(), |set| set.status.clone())
        },
        duration_ms,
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
