use std::collections::HashMap;

use gpui_kit::*;
use serde_json::Value;

#[derive(Debug, Default, Eq, PartialEq)]
pub struct Agents {
    by_id: HashMap<String, AgentDisplay>,
    ids: Vec<SharedString>,
    dashboard_ids: Vec<SharedString>,
}

#[derive(Debug, Eq, PartialEq)]
struct AgentDisplay {
    name: SharedString,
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
    fn read(plugin: &Value, engine: &str) -> Self {
        let display = &plugin["display"];
        let color = |mode: &str| display["brandColor"][mode].as_u64()
            .filter(|&color| color <= 0xff_ff_ff).map(|color| color as u32);
        Self {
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
