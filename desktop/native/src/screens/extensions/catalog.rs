use crate::design::format::CompactSuffix;
use serde_json::Value;

use crate::design::i18n::pick;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Agent,
    Tool,
    Mcp,
    Skill,
    Language,
    Feature,
    Theme,
    Icons,
}

pub const KINDS: [Kind; 8] = [Kind::Agent, Kind::Tool, Kind::Mcp, Kind::Skill, Kind::Language, Kind::Feature, Kind::Theme, Kind::Icons];

impl Kind {
    pub fn group(self, locale: &str) -> &'static str {
        match self {
            Kind::Agent => pick(locale, "Agentes", "Agents"),
            Kind::Tool => pick(locale, "Ferramentas", "Tools"),
            Kind::Mcp => pick(locale, "Servidores MCP", "MCP servers"),
            Kind::Skill => "Skills",
            Kind::Language => pick(locale, "Linguagens", "Languages"),
            Kind::Feature => pick(locale, "Funcionalidades", "Features"),
            Kind::Theme => pick(locale, "Temas", "Themes"),
            Kind::Icons => pick(locale, "Conjuntos de ícones", "Icon packs"),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum State {
    Checking,
    NotInstalled,
    Installing,
    Enabled,
    Disabled,
    Attention,
    Unsupported,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Actions {
    pub install: bool,
    pub uninstall: bool,
    pub enable: bool,
    pub disable: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Extension {
    pub id: String,
    pub kind: Kind,
    pub name: String,
    pub publisher: String,
    pub description: String,
    pub version: Option<String>,
    pub state: State,
    pub actions: Actions,
    pub engine: Option<String>,
    pub theme: Option<(String, Vec<String>)>,
    pub icon: Option<String>,
    pub contributes: Vec<String>,
    pub homepage: Option<String>,
    pub license: Option<String>,
    pub problem: Option<String>,
    pub progress: Option<(f64, Option<f64>)>,
    pub language: Option<LanguageServer>,
    pub mcp_server: Option<Value>,
}

pub(crate) struct ExtensionMetadata<'a> {
    pub(crate) name: &'a str,
    pub(crate) publisher: &'a str,
    pub(crate) description: &'a str,
}

impl Extension {
    pub(super) fn new(id: String, kind: Kind, ExtensionMetadata { name, publisher, description }: ExtensionMetadata<'_>) -> Self {
        Self {
            id,
            kind,
            name: name.into(),
            publisher: publisher.into(),
            description: description.into(),
            version: None,
            state: State::Checking,
            actions: Actions::default(),
            engine: None,
            theme: None,
            icon: None,
            contributes: Vec::new(),
            homepage: None,
            license: None,
            problem: None,
            progress: None,
            language: None,
            mcp_server: None,
        }
    }

    pub fn installed(&self) -> bool {
        matches!(self.state, State::Enabled | State::Disabled | State::Attention)
    }

    pub fn feature_id(&self) -> &str {
        self.id.strip_prefix("feature:").unwrap_or_default()
    }
}

pub(super) fn text(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

pub(super) fn flag(value: &Value, key: &str) -> bool {
    value.get(key) == Some(&Value::Bool(true))
}

fn description(id: &str, locale: &str) -> &'static str {
    match id {
        "tool:lightpanda" => {
            pick(locale, "Navegador sem interface para os agentes lerem a web.", "A headless browser the agents use to read the web.")
        }
        "tool:codegraph" => {
            pick(locale, "Mapa de arquivos e símbolos para explorar o código.", "A map of files and symbols to explore the code.")
        }
        "tool:rtk" => pick(locale, "Compacta a saída dos comandos para economizar tokens.", "Compacts command output to save tokens."),
        "icons:solar" => pick(locale, "Ícones duotone para toda a interface.", "Duotone icons for the entire interface."),
        _ => "",
    }
}

fn agent(plugin: &Value, locale: &str) -> Extension {
    let engine = text(plugin, "id").unwrap_or_default();
    let id = format!("agent:{engine}");
    let mut extension = Extension::new(
        id.clone(),
        Kind::Agent,
        ExtensionMetadata {
            name: &text(plugin, "name").unwrap_or_else(|| engine.clone()),
            publisher: &text(plugin, "vendor").unwrap_or_default(),
            description: crate::design::agents::Agents::description(plugin, locale),
        },
    );
    let probe = plugin.get("probe").filter(|probe_status| probe_status.is_object());
    let is_connected = flag(plugin, "connected");
    let is_available = probe.is_some_and(|probe_status| flag(probe_status, "available"));
    let is_signed_out = is_available && probe.and_then(|probe_status| probe_status.get("authenticated")) == Some(&Value::Bool(false));
    let error = probe.and_then(|probe_status| text(probe_status, "error"));
    extension.state = match () {
        _ if probe.is_none() => State::Checking,
        _ if !is_available => State::NotInstalled,
        _ if !is_connected => State::Disabled,
        _ if is_signed_out || error.is_some() => State::Attention,
        _ => State::Enabled,
    };
    extension.version = probe.and_then(|probe_status| text(probe_status, "version"));
    extension.actions = Actions {
        install: probe.is_some() && !is_available,
        uninstall: engine.starts_with("acp:") && plugin["registryManaged"] != false,
        enable: is_available && !is_connected,
        disable: is_connected,
    };
    if extension.state == State::Attention {
        extension.problem = if is_signed_out { probe.and_then(|probe_status| text(probe_status, "auth")) } else { error };
    }
    extension.engine = Some(engine);
    extension.homepage = text(plugin, "homepage");
    extension
}

fn progress(status: &Value) -> (f64, Option<f64>) {
    let at = |key: &str| status.pointer(&format!("/progress/{key}")).and_then(Value::as_f64);
    (at("received").unwrap_or(0.), at("total").filter(|total| *total > 0.))
}

struct ToolDetails<'a> {
    id: &'a str,
    name: &'a str,
    publisher: &'a str,
    homepage: &'a str,
}

fn managed_tool(
    ToolDetails { id, name, publisher, homepage }: ToolDetails<'_>,
    status: Option<&Value>,
    locale: &str,
) -> Extension {
    let mut extension =
        Extension::new(id.into(), Kind::Tool, ExtensionMetadata { name, publisher, description: description(id, locale) });
    extension.homepage = Some(homepage.into());
    let Some(status) = status else { return extension };
    let kind = text(status, "state").unwrap_or_else(|| match status["available"].as_bool() {
        Some(true) => "ready".into(),
        Some(false) => "absent".into(),
        None => String::new(),
    });
    let error = status.get("error").filter(|failure| failure.is_object());
    let is_enabled = flag(status, "enabled");
    let is_ready = kind == "ready";
    extension.state = match kind.as_str() {
        "absent" | "error" => State::NotInstalled,
        "installing" => State::Installing,
        "unsupported" => State::Unsupported,
        _ if error.is_some() => State::Attention,
        _ if is_enabled => State::Enabled,
        _ => State::Disabled,
    };
    extension.version = if is_ready { text(status, "version") } else { None };
    extension.actions = Actions {
        install: extension.state == State::NotInstalled,
        uninstall: is_ready && text(status, "source").as_deref() == Some("managed"),
        enable: is_ready && !is_enabled,
        disable: is_ready && is_enabled,
    };
    if matches!(extension.state, State::Attention | State::NotInstalled | State::Unsupported) {
        extension.problem = error.and_then(|failure| text(failure, "detail").or_else(|| text(failure, "code")));
    }
    if extension.state == State::Installing {
        extension.progress = Some(progress(status));
    }
    extension
}

fn rtk_tool(rtk: Option<&Value>, locale: &str) -> Extension {
    managed_tool(
        ToolDetails { id: "tool:rtk", name: "RTK", publisher: "rtk-ai", homepage: "https://www.rtk-ai.app/" },
        rtk,
        locale,
    )
}

fn feature(manifest: &Value, features: &Value, locale: &str) -> Option<Extension> {
    let id = manifest["id"].as_str()?;
    let is_installed = features[id].as_bool()?;
    let mut extension = Extension::new(
        format!("feature:{id}"),
        Kind::Feature,
        ExtensionMetadata {
            name: manifest["name"][locale].as_str().or_else(|| manifest["name"]["en"].as_str()).unwrap_or(id),
            publisher: manifest["publisher"].as_str().unwrap_or("CodeBun"),
            description: manifest["description"][locale]
                .as_str()
                .or_else(|| manifest["description"]["en"].as_str())
                .unwrap_or_default(),
        },
    );
    extension.homepage = text(manifest, "homepage");
    extension.license = text(manifest, "license");
    extension.version = text(manifest, "version");
    extension.icon = text(manifest, "icon");
    extension.contributes = manifest["contributes"]
        .as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
    extension.state = if is_installed { State::Enabled } else { State::NotInstalled };
    extension.actions = Actions { install: !is_installed, uninstall: is_installed, ..Actions::default() };
    Some(extension)
}

fn appearance(extension: &mut Extension, id: &str, snapshot: Option<&Value>) {
    let is_installed = snapshot
        .and_then(|appearance_snapshot| appearance_snapshot.get("installed"))
        .and_then(Value::as_array)
        .is_some_and(|list| list.iter().any(|installed_id| installed_id == id));
    let is_active = is_installed && snapshot.and_then(|appearance_snapshot| appearance_snapshot.get("active")) == Some(&Value::String(id.into()));
    extension.state = match () {
        _ if !is_installed => State::NotInstalled,
        _ if is_active => State::Enabled,
        _ => State::Disabled,
    };
    extension.actions = Actions { install: !is_installed, uninstall: is_installed, enable: is_installed && !is_active, disable: is_active };
}

pub(crate) struct ManagedTools<'a> {
    pub(crate) browser: Option<&'a Value>,
    pub(crate) codegraph: Option<&'a Value>,
}

pub fn extensions(
    snapshot: &Value,
    catalog: &Value,
    ManagedTools { browser, codegraph }: ManagedTools<'_>,
    locale: &str,
) -> Vec<Extension> {
    let mut list: Vec<Extension> = snapshot["plugins"].as_array().into_iter().flatten()
        .filter(|plugin| plugin["provider"].is_null() || plugin["provider"] == plugin["id"])
        .map(|plugin| agent(plugin, locale)).collect();
    list.push(managed_tool(ToolDetails { id: "tool:lightpanda", name: "Lightpanda", publisher: "Lightpanda", homepage: "https://lightpanda.io/" }, browser, locale));
    list.push(managed_tool(
        ToolDetails { id: "tool:codegraph",
        name: "CodeGraph",
        publisher: "colbymchenry",
        homepage: "https://github.com/colbymchenry/codegraph" },
        codegraph,
        locale,
    ));
    list.push(rtk_tool(snapshot.get("rtk").filter(|v| v.is_object()), locale));
    list.extend(snapshot["featureManifests"].as_array().into_iter().flatten()
        .filter_map(|manifest| feature(manifest, &snapshot["features"], locale)));
    list.extend(catalog.as_array().into_iter().flatten()
        .filter(|theme| theme.get("builtin") == Some(&Value::Bool(false)))
        .map(|theme| theme_extension(theme, snapshot.get("themes"), locale)));
    list.push(solar_icon_pack(snapshot.get("iconPacks"), locale));
    list
}

fn theme_extension(theme: &Value, appearance_snapshot: Option<&Value>, locale: &str) -> Extension {
    let id = text(theme, "id").unwrap_or_default();
    let mut extension = Extension::new(
        format!("theme:{id}"),
        Kind::Theme,
        ExtensionMetadata {
            name: &text(theme, "name").unwrap_or_else(|| id.clone()),
            publisher: &text(theme, "publisher").unwrap_or_default(),
            description: &theme.get("description").and_then(|description| text(description, locale)).unwrap_or_default(),
        },
    );
    appearance(&mut extension, &id, appearance_snapshot);
    extension.version = text(theme, "version");
    extension.homepage = text(theme, "homepage");
    let preview = theme["preview"].as_array().into_iter().flatten().filter_map(|color| color.as_str().map(str::to_owned)).collect();
    extension.theme = Some((text(theme, "scheme").unwrap_or_default(), preview));
    extension
}

fn solar_icon_pack(icon_pack_snapshot: Option<&Value>, locale: &str) -> Extension {
    let mut solar = Extension::new(
        "icons:solar".into(),
        Kind::Icons,
        ExtensionMetadata { name: "Solar", publisher: "480 Design", description: description("icons:solar", locale) },
    );
    solar.homepage = Some("https://www.figma.com/community/file/1166831539721848736".into());
    solar.license = Some("CC BY 4.0".into());
    appearance(&mut solar, "solar", icon_pack_snapshot);
    solar
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Filter {
    Installed,
    Available,
    #[default]
    All,
}

pub fn matches(extension: &Extension, filter: Filter, kind: Option<Kind>, query: &str) -> bool {
    let needle = query.trim().to_lowercase();
    let keywords: &[&str] = match extension.kind {
        Kind::Language => &language::SEARCH_KEYWORDS,
        Kind::Mcp => &mcp::SEARCH_KEYWORDS,
        Kind::Skill => &["skills", "skills.sh"],
        _ => &[],
    };
    (filter == Filter::All || (filter == Filter::Installed) == extension.installed())
        && kind.is_none_or(|kind| kind == extension.kind)
        && (needle.is_empty()
            || [&extension.name, &extension.publisher, &extension.description].iter().any(|label| label.to_lowercase().contains(&needle))
            || keywords.iter().any(|keyword| keyword.contains(&needle)))
}

pub fn filtered_display_order(list: &[Extension], filter: Filter, kind: Option<Kind>, query: &str) -> Vec<usize> {
    let only_kind = kind;
    KINDS
        .iter()
        .flat_map(|kind| {
            list.iter().enumerate().filter(move |(_, extension)| extension.kind == *kind && matches(extension, filter, only_kind, query))
        })
        .map(|(extension_index, _)| extension_index)
        .collect()
}

pub fn neighbor_id<'a>(ids: &[&'a str], current: &str, delta: isize) -> Option<&'a str> {
    if ids.is_empty() {
        return None;
    }
    let current_index = ids.iter().position(|id| *id == current);
    let next = current_index.map_or(0, |current_index| (current_index as isize + delta).rem_euclid(ids.len() as isize) as usize);
    Some(ids[next])
}

mod language;
mod mcp;
mod presentation;

pub(super) use language::{LanguageServer, language_command, language_extensions};
pub(super) use mcp::{McpRegistry, mcp_extensions, mcp_glyph};

pub fn megabytes(bytes: f64) -> String {
    format!("{:.1}", bytes / 1e6)
}

pub fn abbreviate_home_dir(path: &str) -> String {
    for root in ["/home/", "/Users/"] {
        if let Some(rest) = path.strip_prefix(root) {
            let home_end = root.len() + rest.find('/').unwrap_or(rest.len());
            return crate::design::format::abbreviate_home_under(path, &path[..home_end]);
        }
    }
    path.into()
}

pub fn compact_with_regular_spaces(value: f64, locale: &str) -> String {
    use crate::design::format::{compact_unit, decimal_tenth, format_compact_suffix};

    match compact_unit(value.abs(), 1., false) {
        Some((scale, english, portuguese)) => {
            let scaled = decimal_tenth(value / scale, locale);
            format_compact_suffix(&scaled, locale, CompactSuffix { english, portuguese, portuguese_space: ' ' })
        }
        None => decimal_tenth(value, locale),
    }
}

pub fn group_models_by_family(models: &[Value]) -> (Vec<(String, Value, Vec<Value>)>, Vec<Value>) {
    let mut grouped: Vec<(String, Vec<Value>)> = Vec::new();
    let mut unprofiled = Vec::new();
    for model in models {
        let Some(family) = model.pointer("/profile/family").and_then(Value::as_str) else {
            unprofiled.push(model.clone());
            continue;
        };
        match grouped.iter_mut().find(|(family_id, _)| family_id == family) {
            Some((_, family_models)) => family_models.push(model.clone()),
            None => grouped.push((family.to_owned(), vec![model.clone()])),
        }
    }
    let families = grouped
        .into_iter()
        .map(|(family, mut family_models)| {
            let newest = family_models.iter().position(|model| flag(model, "newest")).unwrap_or(0);
            let newest = family_models.remove(newest);
            (family, newest, family_models)
        })
        .collect();
    (families, unprofiled)
}

pub fn rtk_agent_status_text(rtk: &Value, engine: &str, locale: &str) -> &'static str {
    if rtk.pointer(&format!("/engines/{engine}/configured")) == Some(&Value::Bool(true)) {
        if engine == "antigravity" {
            pick(locale, "Configurado neste projeto; vale fora do CodeBun.", "Configured for this project; applies outside CodeBun.")
        } else {
            pick(locale, "Configurado globalmente; vale fora do CodeBun.", "Configured globally; applies outside CodeBun.")
        }
    } else if !flag(rtk, "enabled") {
        pick(locale, "Desligado", "Off")
    } else if engine == "claude" {
        pick(locale, "Comandos passam pelo RTK nesta sessão.", "Commands use RTK in this session.")
    } else {
        pick(locale, "Instruído a usar RTK nesta sessão.", "Instructed to use RTK in this session.")
    }
}

#[cfg(test)]
use super::managed_tool_state::{Index, Request, ManagedToolState};
#[cfg(test)]
use super::registry_forms::{McpForm, parse_env_lines};
pub(super) use presentation::{Tab, Verb, command, header_verbs, needs_confirmation, should_activate, state_label, tabs, verb_label};

#[cfg(test)]
mod tests {
    use super::{
        Filter, Index, Kind, McpForm, Request, State, Tab, ManagedToolState, Verb, should_activate, command, compact_with_regular_spaces, needs_confirmation,
        parse_env_lines, extensions, group_models_by_family, rtk_agent_status_text, filtered_display_order, neighbor_id, McpRegistry, mcp_extensions, tabs, abbreviate_home_dir, header_verbs, language_command, language_extensions,
    };
    use serde_json::{Value, json};

    fn snapshot() -> Value {
        json!({
            "plugins": [
                {"id": "codex", "name": "Codex", "vendor": "OpenAI", "connected": true,
                 "probe": {"available": true, "authenticated": false, "auth": "login required"}},
                {"id": "claude", "name": "Claude Code", "vendor": "Anthropic", "connected": false,
                 "probe": {"available": false}},
                {"id": "cursor", "name": "Cursor", "vendor": "Anysphere", "connected": false},
            ],
            "features": {"git": false, "lsp": true, "custom": true, "host-only": true},
            "featureManifests": [
                {"id": "git", "name": {"en": "Source control"}, "icon": "GitBranch"},
                {"id": "lsp", "name": {"en": "Problems"}, "contributes": ["panel", "settings"]},
                {"id": "custom", "name": {"pt": "Extensão nova", "en": "New extension"},
                 "publisher": "Example", "icon": "Zap", "version": "0.1", "contributes": ["commands"]},
            ],
            "themes": {"active": "dracula", "installed": ["dracula"]},
        })
    }

    fn list() -> Vec<super::Extension> {
        let catalog = json!([
            {"id": "codebun", "builtin": true},
            {"id": "dracula", "builtin": false, "name": "Dracula", "publisher": "CodeBun",
             "description": {"pt": "Tema", "en": "Theme"}, "preview": ["#000000"]},
        ]);
        let browser = json!({"state": "ready", "enabled": false, "source": "path", "version": "1"});
        extensions(&snapshot(), &catalog, super::ManagedTools { browser: Some(&browser), codegraph: None }, "en")
    }

    fn of<'a>(list: &'a [super::Extension], id: &str) -> &'a super::Extension {
        list.iter().find(|item| item.id == id).unwrap()
    }

    #[test]
    fn only_registry_agents_offer_uninstall() {
        for (engine, can_uninstall) in [("acp:example", true), ("codex", false)] {
            let extension = super::agent(&json!({"id": engine, "probe": {"available": true}}), "en");
            assert_eq!(extension.actions.uninstall, can_uninstall);
        }
        for registry_managed in [false, true] {
            let plugin = json!({"id": "acp:qwen-code", "registryManaged": registry_managed, "probe": {"available": true}});
            assert_eq!(super::agent(&plugin, "en").actions.uninstall, registry_managed);
        }
    }

    #[test]
    fn catalogue_uses_host_manifests_for_new_features() {
        let list = list();
        let feature = of(&list, "feature:custom");
        assert_eq!(feature.name, "New extension");
        assert_eq!(feature.publisher, "Example");
        assert_eq!(feature.icon.as_deref(), Some("Zap"));
        assert_eq!(feature.version.as_deref(), Some("0.1"));
        assert_eq!(feature.contributes, ["commands"]);
        assert_eq!(feature.state, State::Enabled);
        assert!(!list.iter().any(|extension| extension.id == "feature:host-only"));
    }

    #[test]
    fn catalogue_reflects_extension_availability_and_allowed_actions() {
        let list = list();
        let codex = of(&list, "agent:codex");
        assert_eq!((codex.state, codex.problem.as_deref()), (State::Attention, Some("login required")));
        assert!(codex.actions.disable && !codex.actions.install);
        assert!(of(&list, "agent:claude").actions.install);
        assert_eq!(of(&list, "agent:cursor").state, State::Checking);
        let browser = of(&list, "tool:lightpanda");
        assert!(browser.state == State::Disabled && browser.actions.enable && !browser.actions.uninstall);
        assert_eq!(of(&list, "tool:codegraph").state, State::Checking);
        assert_eq!(of(&list, "feature:git").state, State::NotInstalled);
        assert!(of(&list, "feature:lsp").actions.uninstall);
        assert!(!list.iter().any(|item| item.id == "feature:hello" || item.id == "theme:codebun"));
        assert_eq!(of(&list, "theme:dracula").state, State::Enabled);
        assert_eq!(of(&list, "icons:solar").state, State::NotInstalled);
    }

    #[test]
    fn rtk_catalogue_actions_follow_installation_state_and_source() {
        let installed = super::rtk_tool(Some(&json!({"state": "ready", "source": "managed", "enabled": true})), "en");
        assert_eq!(header_verbs(&installed), [(Verb::Disable, false), (Verb::Uninstall, false)]);
        let on_path = super::rtk_tool(Some(&json!({"available": true, "source": "path", "enabled": true})), "en");
        assert_eq!(header_verbs(&on_path), [(Verb::Disable, false)]);
        let installing = super::rtk_tool(Some(&json!({"state": "installing", "progress": {"received": 5, "total": 10}})), "en");
        assert_eq!(header_verbs(&installing), [(Verb::Cancel, false)]);
        assert_eq!(installing.progress, Some((5., Some(10.))));
        let failed = super::rtk_tool(Some(&json!({"state": "error", "error": {"code": "checksum"}})), "en");
        assert_eq!(header_verbs(&failed), [(Verb::Install, true)]);
        assert_eq!(failed.problem.as_deref(), Some("checksum"));
    }

    fn language_server(overrides: Value) -> Value {
        let mut server = json!({"id": "python", "name": "Python", "extensions": ["py", "pyi"],
            "command": ["basedpyright-langserver"], "enabled": false, "builtin": true, "running": false});
        for (key, replacement) in overrides.as_object().unwrap() {
            server[key] = replacement.clone();
        }
        server
    }

    fn language(overrides: Value) -> super::Extension {
        language_extensions(&[language_server(overrides)], "en").remove(0)
    }

    #[test]
    fn language_server_states_choose_their_actions() {
        let missing = language(json!({"installCommand": ["npm", "i", "-g", "basedpyright"]}));
        assert_eq!((missing.state, header_verbs(&missing)), (State::NotInstalled, vec![(Verb::Install, true)]));
        assert_eq!(missing.language.unwrap().install_command.as_deref(), Some("npm i -g basedpyright"));
        assert!(missing.problem.is_none());
        let manual = language(json!({}));
        assert!(header_verbs(&manual).is_empty());
        assert_eq!(manual.problem.as_deref(), Some("Install it from a terminal: npm install -g basedpyright"));
        let installing = language(json!({"installing": true}));
        assert_eq!((installing.state, header_verbs(&installing)), (State::Installing, Vec::new()));
        let off = language(json!({"found": "/bin/x"}));
        assert_eq!((off.state, header_verbs(&off)), (State::Disabled, vec![(Verb::Enable, true)]));
        let on = language(json!({"found": "/bin/x", "enabled": true}));
        assert_eq!((on.state, header_verbs(&on)), (State::Enabled, vec![(Verb::Disable, false)]));
        let broken = language(json!({"found": "/bin/x", "enabled": true, "error": "crashed"}));
        assert_eq!((broken.state, broken.problem.as_deref()), (State::Attention, Some("crashed")));
        assert_eq!(header_verbs(&broken), [(Verb::Disable, false)]);
        let rustup_proxy = language(json!({"found": "/bin/x", "enabled": true, "error": "Unknown binary",
            "installCommand": ["rustup", "component", "add", "rust-analyzer"]}));
        assert_eq!(rustup_proxy.state, State::Attention);
        assert_eq!(header_verbs(&rustup_proxy), [(Verb::Install, true), (Verb::Disable, false)]);
        assert_eq!(rustup_proxy.problem.as_deref(), Some("Unknown binary"));
        assert!(needs_confirmation(Kind::Language, Verb::Install) && !needs_confirmation(Kind::Language, Verb::Enable));
        assert!(tabs(&broken).is_empty());
    }

    #[test]
    fn language_actions_call_the_lsp_plugin() {
        assert_eq!(language_command("language:go", Verb::Install), json!({"id": "lsp", "name": "install", "input": {"id": "go"}}));
        assert_eq!(
            language_command("language:go", Verb::Disable),
            json!({"id": "lsp", "name": "configure", "input": {"id": "go", "enabled": false}}),
        );
    }

    #[test]
    fn only_builtin_servers_are_listed_and_found_by_language() {
        let servers = [
            language_server(json!({"id": "typescript", "name": "TypeScript", "extensions": ["ts", "js"]})),
            language_server(json!({"id": "rust", "name": "Rust", "extensions": ["rs"]})),
            language_server(json!({})),
            language_server(json!({"id": "go", "name": "Go", "extensions": ["go"]})),
            language_server(json!({"id": "a1b2", "name": "Custom", "builtin": false})),
        ];
        let list = language_extensions(&servers, "pt");
        let ids = |query| filtered_display_order(&list, Filter::All, None, query).iter().map(|&i| list[i].id.as_str()).collect::<Vec<_>>();
        assert_eq!(list.len(), 4);
        assert_eq!(ids("python"), ["language:python"]);
        assert_eq!(ids("go"), ["language:go"]);
        assert_eq!(ids("rust"), ["language:rust"]);
        assert_eq!(ids("typescript"), ["language:typescript"]);
        assert_eq!(ids("JavaScript"), ["language:typescript"]);
        for query in ["lsp", "linguagem", "language"] {
            assert_eq!(ids(query).len(), 4, "{query}");
        }
    }

    #[test]
    fn catalogue_filters_preserve_kind_order_and_keyboard_navigation_wraps() {
        let list = list();
        let ids = |filter, query| filtered_display_order(&list, filter, None, query).iter().map(|&i| list[i].id.as_str()).collect::<Vec<_>>();
        assert_eq!(ids(Filter::All, "  OPENAI "), ["agent:codex"]);
        assert!(ids(Filter::Available, "codex").is_empty());
        assert!(ids(Filter::Installed, "").contains(&"theme:dracula"));
        assert!(ids(Filter::Available, "").contains(&"agent:claude"));
        assert_eq!(ids(Filter::All, "").len(), list.len());
        assert_eq!(neighbor_id(&["a", "b"], "b", 1), Some("a"));
        assert_eq!(neighbor_id(&["a", "b"], "a", -1), Some("b"));
        assert_eq!(neighbor_id(&["a", "b"], "gone", 1), Some("a"));
        assert_eq!(neighbor_id(&[], "a", 1), None);
    }

    #[test]
    fn mcp_edits_keep_hidden_fields_and_omit_project_path_for_global_servers() {
        let saved = json!({"name": "api", "transport": "http", "url": "https://x", "scope": "project",
            "projectPath": "/a", "headers": {"Authorization": "k"}, "installedAt": "t", "enabled": false});
        let input = McpForm::edit(&saved).input(Some("/other")).unwrap();
        for key in ["projectPath", "headers", "installedAt", "enabled", "url"] {
            assert_eq!(input[key], saved[key], "{key}");
        }
        let global = McpForm { is_project_scoped: false, ..McpForm::edit(&saved) }.input(Some("/other")).unwrap();
        assert!(global.get("projectPath").is_none());
    }

    #[test]
    fn extension_actions_choose_buttons_confirmation_tabs_and_host_commands() {
        let list = list();
        assert_eq!(header_verbs(of(&list, "tool:lightpanda")), [(Verb::Enable, true)]);
        assert_eq!(header_verbs(of(&list, "theme:dracula")), [(Verb::Disable, false), (Verb::Uninstall, false)]);
        let mut installing = of(&list, "agent:claude").clone();
        installing.state = State::Installing;
        assert_eq!(header_verbs(&installing), [(Verb::Cancel, false)]);
        assert!(needs_confirmation(Kind::Agent, Verb::Install) && needs_confirmation(Kind::Agent, Verb::Disable));
        assert!(needs_confirmation(Kind::Feature, Verb::Uninstall) && !needs_confirmation(Kind::Tool, Verb::Install));
        assert!(should_activate(Verb::Cancel, 1) && !should_activate(Verb::Cancel, 2) && should_activate(Verb::Install, 2));
        assert_eq!(tabs(of(&list, "agent:codex")), [Tab::Details, Tab::Settings, Tab::Models]);
        assert!(tabs(of(&list, "icons:solar")).is_empty());
        assert_eq!(command("theme:x", Verb::Disable, false), ("extensionEnable", json!({"id": "theme:x", "enabled": false})));
        assert_eq!(command("feature:git", Verb::Uninstall, true).1, json!({"id": "feature:git", "purge": true}));
    }

    #[test]
    fn registry_forms_encode_mcp_host_payloads() {
        assert_eq!(Value::Object(parse_env_lines("A=1\r\n\n B =c=d ").unwrap()), json!({"A": "1", "B": "c=d"}));
        let curated = McpForm::curated(&json!({"name": "ctx", "transport": "stdio", "command": "npx",
            "args": ["-y", "pkg"], "envKeys": ["KEY"], "description": "d"}));
        assert!(curated.complete() && !McpForm::default().complete());
        assert_eq!(curated.input(Some("/p")).unwrap(), json!({"name": "ctx", "createOnly": true, "enabled": true, "scope": "global",
            "transport": "stdio", "command": "npx", "args": ["-y", "pkg"], "env": {"KEY": ""}, "description": "d"}));
        let edit = McpForm::edit(&json!({"name": "h", "transport": "http", "scope": "project", "url": "u", "enabled": false}));
        assert_eq!(edit.input(Some("/p")).unwrap(), json!({"name": "h", "createOnly": false, "enabled": false, "scope": "project",
            "projectPath": "/p", "transport": "http", "url": "u", "headers": {}}));
    }

    #[test]
    fn mcp_servers_list_as_extensions_with_their_own_filter() {
        let servers = [json!({"name": "context7", "transport": "stdio", "command": "npx", "enabled": false}),
            json!({"name": "mine", "transport": "http", "url": "https://x", "enabled": true})];
        let curated = [json!({"name": "context7", "description": "Docs", "homepage": "https://c7"}), json!({"name": "github"})];
        let discovered = [json!({"name": "mine", "agents": ["Codex"]}), json!({"name": "linear", "agents": ["Claude Code", "Codex"]}),
            json!({"name": "linear", "agents": ["Cursor"]}), json!({"name": "old-sse", "unsupported": "sse"}), json!({"name": "github", "agents": ["Codex"]})];
        let mut list = list();
        list.extend(mcp_extensions(&McpRegistry { servers: &servers, curated: &curated, discovered: &discovered }));
        let context7 = of(&list, "mcp:context7");
        assert_eq!((context7.state, context7.description.as_str(), context7.homepage.as_deref()), (State::Disabled, "Docs", Some("https://c7")));
        assert_eq!(header_verbs(context7), [(Verb::Enable, true), (Verb::Uninstall, false)]);
        assert_eq!(header_verbs(of(&list, "mcp:github")), [(Verb::Install, true)]);
        assert_eq!(of(&list, "mcp:mine").state, State::Enabled);
        assert_eq!(tabs(context7), [Tab::Details, Tab::Settings]);
        let mcp_ids = |filter, query| filtered_display_order(&list, filter, Some(Kind::Mcp), query).iter().map(|&i| list[i].id.as_str()).collect::<Vec<_>>();
        assert_eq!(mcp_ids(Filter::All, ""), ["mcp:context7", "mcp:mine", "mcp:linear", "mcp:github"]);
        assert_eq!(mcp_ids(Filter::Available, ""), ["mcp:linear", "mcp:github"]);
        assert_eq!(of(&list, "mcp:linear").mcp_server.as_ref().unwrap()["agents"], json!(["Claude Code", "Codex"]));
        assert_eq!(of(&list, "mcp:github").mcp_server.as_ref().unwrap()["agents"], json!(["Codex"]));
        assert_eq!(mcp_ids(Filter::All, "github"), ["mcp:github"]);
        assert!(mcp_ids(Filter::All, "openai").is_empty());
        assert_eq!(filtered_display_order(&list, Filter::All, None, "mcp").len(), 4);
    }

    #[test]
    fn model_families_prefer_the_newest_model_and_labels_follow_locale() {
        let (grouped, rest) = group_models_by_family(&[
            json!({"model": {"id": "a1"}, "profile": {"family": "a"}}),
            json!({"model": {"id": "x"}}),
            json!({"model": {"id": "a2"}, "profile": {"family": "a"}, "newest": true}),
        ]);
        assert_eq!(grouped[0].1.pointer("/model/id"), Some(&json!("a2")));
        assert_eq!((grouped.len(), grouped[0].2.len(), rest.len()), (1, 1, 1));
        assert_eq!(compact_with_regular_spaces(48_200., "en"), "48.2K");
        assert_eq!(compact_with_regular_spaces(48_200., "pt"), "48,2 mil");
        assert_eq!(compact_with_regular_spaces(1_000_000., "en"), "1M");
        assert_eq!(abbreviate_home_dir("/home/ana/x"), "~/x");
        assert_eq!(abbreviate_home_dir("/srv/x"), "/srv/x");
        let rtk = json!({"enabled": true, "engines": {"codex": {"configured": false}}});
        assert_eq!(rtk_agent_status_text(&rtk, "codex", "en"), "Instructed to use RTK in this session.");
    }

    #[test]
    fn managed_tools_ignore_stale_install_and_poll_responses_after_cancel() {
        let ready = json!({"state": "ready", "enabled": false});
        let mut tool = ManagedToolState::default();
        let first = tool.query(false).unwrap();
        assert_eq!(tool.pending, Some(Request::Refresh));
        assert!(tool.query(true).is_none(), "one query at a time");
        tool.answered(first, Ok(json!({"state": "absent"})));
        let install = tool.start_request(Request::Install).unwrap();
        assert!(tool.polls() && tool.start_request(Request::Enable).is_none());
        let poll = tool.query(true).unwrap();
        let cancel = tool.start_request(Request::Cancel).unwrap();
        tool.answered(poll, Ok(ready.clone()));
        assert!(!tool.accept_action_answer(install, Ok(ready.clone())), "the cancelled install's reply is stale");
        assert!(tool.accept_action_answer(cancel, Ok(json!({"state": "absent"}))));
        assert_eq!(tool.state(), "absent");
        let install = tool.start_request(Request::Install).unwrap();
        tool.accept_action_answer(install, Err("offline".into()));
        assert_eq!((tool.state(), tool.failure.as_str()), ("absent", "offline"));
    }

    #[test]
    fn codegraph_discards_index_replies_after_switching_roots() {
        let mut tool = ManagedToolState::default();
        tool.select_root(Some(("a".into(), "/a".into())));
        let query_ticket = tool.query(true).unwrap();
        tool.answered(query_ticket, Ok(json!({"state": "ready", "project": {"root": "/other", "state": "ready"}})));
        assert_eq!(tool.index_state(), "", "another root's index is not shown");
        let (id, ticket) = tool.index(Index::Initialize).unwrap();
        assert!(id == "a" && tool.index_state() == "indexing" && tool.polls());
        assert!(tool.index(Index::Initialize).is_none() && tool.start_request(Request::Enable).is_none());
        assert!(tool.select_root(Some(("b".into(), "/b".into()))));
        tool.indexed(ticket, Ok(json!({"state": "ready", "project": {"root": "/b", "state": "ready"}})));
        assert_eq!(tool.index_state(), "");
        let (_, ticket) = tool.index(Index::Initialize).unwrap();
        tool.indexed(ticket, Err("no".into()));
        assert_eq!((tool.index_state(), tool.index_failure.as_str()), ("", "no"));
    }
}
