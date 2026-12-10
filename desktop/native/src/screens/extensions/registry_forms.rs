use serde_json::{Map, Value, json};

use super::catalog::{flag, text};

pub fn parse_env_lines(text: &str) -> Map<String, Value> {
    text.lines()
        .filter_map(|line| line.trim().split_once('='))
        .filter(|(key, _)| !key.is_empty())
        .map(|(key, value)| (key.trim().to_owned(), Value::String(value.to_owned())))
        .collect()
}

#[derive(Clone, Debug, PartialEq)]
pub struct McpForm {
    pub name: String,
    pub uses_http: bool,
    pub is_project_scoped: bool,
    pub command: String,
    pub arguments: String,
    pub url: String,
    pub environment: String,
    pub description: String,
    pub enabled: bool,
    pub preserved_settings: Map<String, Value>,
}

impl Default for McpForm {
    fn default() -> Self {
        Self {
            name: String::new(),
            uses_http: false,
            is_project_scoped: false,
            command: String::new(),
            arguments: String::new(),
            url: String::new(),
            environment: String::new(),
            description: String::new(),
            enabled: true,
            preserved_settings: Map::new(),
        }
    }
}

impl McpForm {
    fn common(server: &Value) -> Self {
        let arguments = server["args"].as_array().map_or_else(String::new, |arguments| {
            arguments.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")
        });
        Self {
            name: text(server, "name").unwrap_or_default(),
            uses_http: server["transport"] == "http",
            command: text(server, "command").unwrap_or_default(),
            arguments,
            url: text(server, "url").unwrap_or_default(),
            description: text(server, "description").unwrap_or_default(),
            ..Self::default()
        }
    }

    pub fn edit(server: &Value) -> Self {
        let environment = server["env"].as_object().map_or_else(String::new, |environment| {
            environment.iter().map(|(variable, setting)| format!("{variable}={}", setting.as_str().unwrap_or_default())).collect::<Vec<_>>().join("\n")
        });
        let preserved_settings = ["headers", "projectPath", "installedAt"]
            .into_iter()
            .filter_map(|key| server.get(key).map(|preserved_value| (key.to_owned(), preserved_value.clone())))
            .collect();
        Self { is_project_scoped: server["scope"] == "project", environment, enabled: flag(server, "enabled"), preserved_settings, ..Self::common(server) }
    }

    pub fn curated(server: &Value) -> Self {
        let environment = server["envKeys"].as_array().map_or_else(String::new, |keys| {
            keys.iter().filter_map(Value::as_str).map(|variable| format!("{variable}=")).collect::<Vec<_>>().join("\n")
        });
        Self { environment, ..Self::common(server) }
    }

    pub fn complete(&self) -> bool {
        let target = if self.uses_http { &self.url } else { &self.command };
        !self.name.trim().is_empty() && !target.trim().is_empty()
    }

    pub fn input(&self, project_path: Option<&str>) -> Value {
        let mut input = json!({
            "name": self.name.trim(),
            "enabled": self.enabled,
            "scope": if self.is_project_scoped { "project" } else { "global" },
            "transport": if self.uses_http { "http" } else { "stdio" },
        });
        let host_fields = input.as_object_mut().expect("an object");
        let original_project_path = self.preserved_settings.get("projectPath").and_then(Value::as_str);
        if let Some(path) = original_project_path.or(project_path).filter(|_| self.is_project_scoped) {
            host_fields.insert("projectPath".into(), path.into());
        }
        if let Some(installed_at) = self.preserved_settings.get("installedAt") {
            host_fields.insert("installedAt".into(), installed_at.clone());
        }
        if let Some(headers) = self.preserved_settings.get("headers").filter(|_| self.uses_http) {
            host_fields.insert("headers".into(), headers.clone());
        }
        if self.uses_http {
            host_fields.insert("url".into(), self.url.trim().into());
        } else {
            host_fields.insert("command".into(), self.command.trim().into());
            host_fields.insert("args".into(), self.arguments.split_whitespace().collect::<Vec<_>>().into());
            host_fields.insert("env".into(), Value::Object(parse_env_lines(&self.environment)));
        }
        if !self.description.trim().is_empty() {
            host_fields.insert("description".into(), self.description.trim().into());
        }
        input
    }
}
