use serde_json::Value;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum ToolKind {
    Read,
    Search,
    List,
    Run,
    Edit,
    Write,
    Web,
    Delegate,
    Other,
}

pub const TOOL_KINDS: [ToolKind; 9] = [
    ToolKind::Read,
    ToolKind::Search,
    ToolKind::List,
    ToolKind::Run,
    ToolKind::Edit,
    ToolKind::Write,
    ToolKind::Web,
    ToolKind::Delegate,
    ToolKind::Other,
];

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ToolStep {
    pub title: String,
    pub state: String,
    pub kind: Option<ToolKind>,
    pub target: Option<String>,
    pub detail: Option<String>,
    pub server: Option<String>,
    pub progress: Option<String>,
    pub duration_ms: Option<u64>,
    pub path: Option<String>,
    pub line: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ToolState {
    Running,
    Done,
    Failed,
    Cancelled,
    Stale,
}

pub fn parse_step(text: &str) -> ToolStep {
    if let Ok(step) = serde_json::from_str::<Value>(text)
        && let Some(activity) = read_step(&step)
    {
        return activity;
    }
    ToolStep {
        title: text.to_owned(),
        state: "unknown".into(),
        ..ToolStep::default()
    }
}

pub fn read_step(step: &Value) -> Option<ToolStep> {
    let title = step["title"].as_str()?;
    let kind = match step["kind"].as_str() {
        Some("read") => Some(ToolKind::Read),
        Some("search") => Some(ToolKind::Search),
        Some("list") => Some(ToolKind::List),
        Some("run") => Some(ToolKind::Run),
        Some("edit") => Some(ToolKind::Edit),
        Some("write") => Some(ToolKind::Write),
        Some("web") => Some(ToolKind::Web),
        Some("delegate") => Some(ToolKind::Delegate),
        Some("other") => Some(ToolKind::Other),
        _ => None,
    };
    Some(ToolStep {
        title: title.to_owned(),
        state: step["state"].as_str().unwrap_or("unknown").to_owned(),
        kind,
        target: step["target"].as_str().map(str::to_owned),
        detail: step["detail"].as_str().map(str::to_owned),
        server: step["server"].as_str().map(str::to_owned),
        progress: step["progress"].as_str().map(str::to_owned),
        duration_ms: step["durationMs"].as_u64(),
        path: step["path"].as_str().map(str::to_owned),
        line: step["line"].as_u64().and_then(|line| u32::try_from(line).ok()).filter(|line| *line > 0),
    })
}

pub fn step_status(state: &str) -> ToolState {
    match state.to_ascii_lowercase().as_str() {
        "complete" | "completed" | "success" | "succeeded" | "done" => ToolState::Done,
        "failed" | "fail" | "failure" | "error" | "declined" | "rejected" => ToolState::Failed,
        "canceled" | "cancelled" | "interrupted" | "aborted" => ToolState::Cancelled,
        _ => ToolState::Running,
    }
}
