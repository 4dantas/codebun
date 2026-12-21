use std::collections::{HashMap, HashSet};

use gpui_kit::*;
use serde_json::Value;

use crate::design::i18n::pick;

#[derive(Debug, Default, Eq, PartialEq)]
pub struct Agents {
    by_id: HashMap<String, AgentDisplay>,
    ids: Vec<SharedString>,
    dashboard_ids: Vec<SharedString>,
}

#[derive(Debug, Eq, PartialEq)]
struct AgentDisplay {
    name: SharedString,
    account_tag: Option<SharedString>,
    light_color: Option<u32>,
    dark_color: Option<u32>,
    icon: Option<AgentIcon>,
    dashboard_order: u64,
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) struct AgentIcon {
    pub path: SharedString,
    pub preserves_colors: bool,
}

impl AgentDisplay {
    fn product_name(&self) -> &str {
        let name = self.name.as_ref();
        let without_tag = self.account_tag.as_ref().and_then(|tag| name.strip_suffix(tag.as_ref())?.strip_suffix(" · "));
        without_tag.unwrap_or(name)
    }

    fn read(plugin: &Value, engine: &str) -> Self {
        let display = &plugin["display"];
        let color = |mode: &str| display["brandColor"][mode].as_u64()
            .filter(|&color| color <= 0xff_ff_ff).map(|color| color as u32);
        Self {
            account_tag: plugin["accountTag"].as_str().map(SharedString::from),
            name: plugin["name"].as_str().filter(|name| !name.is_empty()).unwrap_or(engine).into(),
            light_color: color("light"),
            dark_color: color("dark"),
            icon: display["icon"].as_str()
                .filter(|file| file.ends_with(".svg") && !file.contains(['/', '\\']))
                .map(|file| AgentIcon {
                    path: format!("providers/{file}").into(),
                    preserves_colors: display["preservesIconColors"] == true,
                }),
            dashboard_order: display["dashboardOrder"].as_u64().unwrap_or(u64::MAX),
        }
    }
}

impl Agents {
    pub(crate) fn product_label(&self, engine: &str) -> SharedString {
        self.by_id.get(engine).map_or(engine, AgentDisplay::product_name).to_owned().into()
    }

    pub(crate) fn product_list(&self, locale: &str) -> String {
        let mut names: Vec<&str> = self
            .ids
            .iter()
            .filter_map(|id| self.by_id.get(id.as_ref()))
            .map(AgentDisplay::product_name)
            .collect();
        let mut listed = HashSet::new();
        names.retain(|name| listed.insert(*name));
        let Some(last) = names.pop() else { return String::new() };
        if names.is_empty() {
            return last.to_owned();
        }
        format!("{}{}{last}", names.join(", "), pick(locale, " e ", " and "))
    }

    pub(crate) fn read(plugins: &Value) -> Self {
        let mut agents = Self::default();
        for plugin in plugins.as_array().into_iter().flatten() {
            let Some(engine) = plugin["id"].as_str().filter(|id| !id.is_empty()) else { continue };
            agents.ids.push(engine.into());
            agents.by_id.insert(engine.to_owned(), AgentDisplay::read(plugin, engine));
        }
        agents.dashboard_ids.clone_from(&agents.ids);
        agents.dashboard_ids.sort_by_key(|id| agents.by_id[id.as_ref()].dashboard_order);
        agents
    }

    pub(crate) fn ids(&self) -> &[SharedString] {
        &self.ids
    }

    pub(crate) fn dashboard_ids(&self) -> &[SharedString] {
        &self.dashboard_ids
    }

    pub(crate) fn name<'catalogue>(&'catalogue self, engine: &'catalogue str) -> &'catalogue str {
        self.by_id.get(engine).map_or(engine, |display| display.name.as_ref())
    }

    pub(crate) fn label(&self, engine: &str) -> SharedString {
        self.by_id.get(engine).map_or_else(|| engine.into(), |display| display.name.clone())
    }

    pub(crate) fn account_tag(&self, engine: &str) -> Option<SharedString> {
        self.by_id.get(engine)?.account_tag.clone()
    }

    pub(crate) fn color(&self, engine: &str, is_dark: bool) -> Option<Hsla> {
        let display = self.by_id.get(engine)?;
        let color = if is_dark { display.dark_color } else { display.light_color };
        color.map(|color| rgb(color).into())
    }

    pub(crate) fn icon(&self, engine: &str) -> Option<&AgentIcon> {
        self.by_id.get(engine)?.icon.as_ref()
    }

    pub(crate) fn description<'plugin>(plugin: &'plugin Value, locale: &str) -> &'plugin str {
        let description = &plugin["display"]["description"];
        description[locale].as_str().or_else(|| description["en"].as_str()).unwrap_or_default()
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::Agents;

    #[test]
    fn each_product_is_listed_once_even_when_every_account_has_a_tag() {
        let agents = Agents::read(&json!([
            {"id": "codex", "name": "Codex"},
            {"id": "claude", "name": "Claude Code · work", "accountTag": "work"},
            {"id": "claude@1", "name": "Claude Code · home", "accountTag": "home", "provider": "claude"}
        ]));
        assert_eq!(agents.product_label("claude").as_ref(), "Claude Code");
        assert_eq!(agents.product_list("pt"), "Codex e Claude Code");
    }
}
