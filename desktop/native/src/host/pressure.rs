use serde::Deserialize;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PressureKind {
    Memory,
    Disk,
    Cpu,
    Io,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PressureSeverity {
    Warning,
    Critical,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HeaviestAgent {
    pub actor_id: String,
    pub session_id: String,
    pub name: String,
    pub engine: String,
    #[serde(default)]
    pub model: Option<String>,
    pub memory_bytes: u64,
    pub cpu_percent: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HostPressure {
    pub kinds: Vec<PressureKind>,
    pub severity: PressureSeverity,
    #[serde(default)]
    pub memory_available_bytes: Option<u64>,
    #[serde(default)]
    pub memory_total_bytes: Option<u64>,
    #[serde(default)]
    pub disk_free_bytes: Option<u64>,
    #[serde(default)]
    pub disk_total_bytes: Option<u64>,
    #[serde(default)]
    pub disk_path: Option<String>,
    #[serde(default)]
    pub heaviest_agent: Option<HeaviestAgent>,
}

impl HostPressure {
    pub fn main_kind(&self) -> Option<PressureKind> {
        self.kinds.first().copied()
    }
}
