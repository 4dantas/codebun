use serde_json::Value;

use crate::design::i18n::pick;

use super::{Actions, Extension, Kind, State, flag, text};

const ID_PREFIX: &str = "mcp:";
pub(in crate::screens::extensions) const PROXY_ID: &str = "tool:mcp-proxy";
pub(in crate::screens::extensions) const SEARCH_KEYWORDS: [&str; 1] = ["mcp"];

pub(in crate::screens::extensions) struct McpRegistry<'a> {
    pub servers: &'a [Value],
    pub curated: &'a [Value],
    pub proxy_targets: &'a [Value],
}

pub(in crate::screens::extensions) fn mcp_glyph(server: &Value) -> &'static str {
    match server["name"].as_str().unwrap_or_default() {
        "filesystem" => "FolderOpen",
        "context7" => "FileText",
        "github" => "GitBranch",
        "fetch" => "Globe",
        "memory" => "Brain",
        "sequential-thinking" => "ListChecks",
        "playwright" => "AppWindow",
        _ if server["transport"] == "http" => "Globe",
        _ => "Server",
    }
}

fn server_extension(server: &Value, curated: Option<&Value>, is_installed: bool) -> Extension {
    let name = text(server, "name").unwrap_or_default();
    let description = text(server, "description").or_else(|| curated.and_then(|suggested| text(suggested, "description")));
    let mut extension = Extension::new(format!("{ID_PREFIX}{name}"), Kind::Mcp, &name, "", &description.unwrap_or_default());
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

fn proxy_extension(proxy_targets: &[Value], locale: &str) -> Extension {
    let mut proxy = Extension::new(
        PROXY_ID.into(),
        Kind::Mcp,
        pick(locale, "Proxy MCP", "MCP proxy"),
        "CodeBun",
        pick(
            locale,
            "Leva estes servidores e suas Skills ao Claude Code, Codex, Antigravity e Cursor por um único servidor (codebun-proxy).",
            "Brings these servers and your Skills to Claude Code, Codex, Antigravity and Cursor through one server (codebun-proxy).",
        ),
    );
    let is_connected = proxy_targets.iter().any(|target| flag(target, "connected"));
    proxy.state = if is_connected { State::Enabled } else { State::Disabled };
    proxy
}

pub(in crate::screens::extensions) fn mcp_extensions(registry: &McpRegistry, locale: &str) -> Vec<Extension> {
    let curated_named = |name: &Value| registry.curated.iter().find(|suggested| suggested["name"] == *name);
    let installed = registry.servers.iter().map(|server| server_extension(server, curated_named(&server["name"]), true));
    let suggested = registry
        .curated
        .iter()
        .filter(|suggested| !registry.servers.iter().any(|server| server["name"] == suggested["name"]))
        .map(|suggested| server_extension(suggested, None, false));
    installed.chain(suggested).chain([proxy_extension(registry.proxy_targets, locale)]).collect()
}
