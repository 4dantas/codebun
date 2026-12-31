use crate::screens::extensions::catalog::ExtensionMetadata;
use serde_json::Value;

use crate::design::glyph::mcp_server_glyph;

use super::{Actions, Extension, Kind, State, flag, text};

const ID_PREFIX: &str = "mcp:";
pub(in crate::screens::extensions) const SEARCH_KEYWORDS: [&str; 1] = ["mcp"];

pub(in crate::screens::extensions) struct McpRegistry<'a> {
    pub servers: &'a [Value],
    pub curated: &'a [Value],
    pub discovered: &'a [Value],
}

pub(in crate::screens::extensions) fn mcp_glyph(server: &Value) -> &'static str {
    mcp_server_glyph(server["name"].as_str().unwrap_or_default(), server["transport"] == "http")
}

fn server_extension(server: &Value, curated: Option<&Value>, is_installed: bool) -> Extension {
    let name = text(server, "name").unwrap_or_default();
    let description = text(server, "description").or_else(|| curated.and_then(|suggested| text(suggested, "description")));
    let mut extension = Extension::new(
        format!("{ID_PREFIX}{name}"),
        Kind::Mcp,
        ExtensionMetadata { name: &name, publisher: "", description: &description.unwrap_or_default() },
    );
    let is_enabled = flag(server, "enabled");
    extension.state = match () {
        _ if !is_installed => State::NotInstalled,
        _ if is_enabled => State::Enabled,
        _ => State::Disabled,
    };
    extension.actions = Actions { install: !is_installed, uninstall: is_installed, enable: is_installed && !is_enabled, disable: is_enabled };
    extension.homepage = text(server, "homepage").or_else(|| curated.and_then(|suggested| text(suggested, "homepage")));
    extension.mcp_server = Some(server.clone());
    extension
}

fn agent_suggestions<'a>(registry: &'a McpRegistry) -> Vec<&'a Value> {
    let mut suggestions: Vec<&Value> = Vec::new();
    for server in registry.discovered {
        let is_known = registry.servers.iter().chain(suggestions.iter().copied()).any(|known| known["name"] == server["name"]);
        if !is_known && server["unsupported"].is_null() && server["name"].is_string() {
            suggestions.push(server);
        }
    }
    suggestions
}

pub(in crate::screens::extensions) fn mcp_extensions(registry: &McpRegistry) -> Vec<Extension> {
    let curated_named = |name: &Value| registry.curated.iter().find(|suggested| suggested["name"] == *name);
    let installed = registry.servers.iter().map(|server| server_extension(server, curated_named(&server["name"]), true));
    let from_agents = agent_suggestions(registry);
    let is_listed = |name: &Value| registry.servers.iter().chain(from_agents.iter().copied()).any(|server| server["name"] == *name);
    let suggested_from_agents = from_agents.iter().map(|server| server_extension(server, curated_named(&server["name"]), false));
    let curated = registry
        .curated
        .iter()
        .filter(|suggested| !is_listed(&suggested["name"]))
        .map(|suggested| server_extension(suggested, None, false));
    let mut servers: Vec<_> = installed.chain(suggested_from_agents).chain(curated).collect();
    servers.sort_by_key(|extension| super::super::registry_controls::server_group(extension));
    servers
}
