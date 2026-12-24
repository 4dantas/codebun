use serde::Deserialize;

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct DashboardData {
    pub days: u32,
    pub scope: String,
    pub project_name: String,
    pub since: String,
    pub until: String,
    pub dates: Vec<String>,
    pub metrics: Metrics,
    pub rtk: RtkReport,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Metrics {
    pub performance: Option<Performance>,
    pub previous_performance: Option<Performance>,
    pub usage: Vec<UsageBucket>,
    pub delegates: Vec<DelegateBucket>,
    pub native_agents: Vec<DelegateBucket>,
    pub models: Vec<ModelBucket>,
    pub tools: Vec<ToolBucket>,
    pub permissions: Permissions,
    pub calls: Calls,
    pub dictations: Dictations,
    pub errors: u64,
    pub approximate: bool,
    pub tool_retention_days: u32,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Performance {
    pub goal_turns: u64,
    pub automatic_turns: u64,
    pub stalled_turns: u64,
    pub bridge_failures: u64,
    pub bridge_recoveries: u64,
    pub git_refreshes: u64,
    pub git_commands: u64,
    pub git_shared: u64,
    pub git_p95_ms: Option<f64>,
    pub resource_samples: u64,
    pub peak_bytes: Option<u64>,
    pub critical_samples: u64,
    pub peak_builds: u64,
    pub memory_kills: Option<u64>,
    pub queue_samples: u64,
    pub queue_p95_ms: Option<f64>,
    pub finished_tasks: u64,
    pub completed_tasks: u64,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct UsageBucket {
    pub day: String,
    pub engine: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub input_tokens: Option<f64>,
    pub output_tokens: Option<f64>,
    pub cache_read_tokens: Option<f64>,
    pub cache_creation_tokens: Option<f64>,
    pub cost_usd: Option<f64>,
    pub cost_partial: bool,
    pub reports: u64,
    pub approximate: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct DelegateBucket {
    pub engine: String,
    pub outcome: String,
    pub editing: bool,
    pub count: u64,
    pub duration_ms: f64,
    pub timed_count: u64,
    pub approximate: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct ModelBucket {
    pub engine: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub sessions: u64,
    pub approximate: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct ToolBucket {
    pub engine: Option<String>,
    pub kind: String,
    pub count: u64,
    pub failed: u64,
    pub approximate: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Permissions {
    pub asked: u64,
    pub allowed: u64,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct Calls {
    pub started: u64,
    pub duration_ms: f64,
    pub approximate: bool,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct Dictations {
    pub count: u64,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct RtkReport {
    pub savings: Option<RtkSavings>,
    pub project: Option<RtkSavings>,
}

#[derive(Deserialize, Default, Clone)]
#[serde(default)]
pub struct RtkSavings {
    pub tokens: f64,
    pub percent: f64,
    pub daily: Option<Vec<RtkDay>>,
}

#[derive(Deserialize, Default, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct RtkDay {
    pub day: String,
    pub commands: f64,
    pub input_tokens: f64,
    pub output_tokens: f64,
    pub tokens: f64,
    pub percent: f64,
    pub filtered_input_tokens: Option<f64>,
    pub filtered_saved_tokens: Option<f64>,
}
