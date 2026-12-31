mod appearance;
mod memory;
pub(crate) mod plugins;
mod prefs;
mod remote;
mod secrets;
mod storage;
pub(crate) mod ui;
mod voice;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use std::rc::Rc;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::host::store::Store;
use serde_json::Value;

use crate::design::theme::Theme;

pub use prefs::restore as restore_appearance;
pub(crate) use prefs::{ZoomStep, zoom};
pub(crate) use remote::open as open_remote;

pub(crate) use crate::shell::open_settings;

const SECTION_BEFORE_FEATURES: &str = "secrets";
const SECTIONS: [(&str, &str, &str, &str); 8] = [
    ("appearance", "Aparência", "Appearance", "TextCursorInput"),
    ("editor", "Editor", "Editor", "FileCode"),
    ("voice", "Voz e ligação", "Voice and calls", "Mic"),
    ("remote", "Celular", "Phone", "Smartphone"),
    ("memory", "Memória", "Memory", "Brain"),
    ("secrets", "Segredos", "Secrets", "Lock"),
    ("storage", "Armazenamento", "Storage", "Settings"),
    ("about", "Sobre", "About", "Info"),
];

fn provider_plugins(plugins: &Value) -> impl Iterator<Item = &Value> {
    plugins
        .as_array()
        .into_iter()
        .flatten()
        .filter(|plugin| !plugin["id"].as_str().is_some_and(|id| id.contains('@')))
}

struct About(Entity<Model>);

impl Render for About {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.0.read(cx).store;
        let locale_code = store.locale().to_owned();
        let version = store.snapshot["version"].as_str().unwrap_or_default().to_owned();
        let agents: Vec<(String, String, String)> = provider_plugins(&store.snapshot["plugins"])
            .map(|plugin| {
                let text = |key: &str| plugin[key].as_str().unwrap_or_default().to_owned();
                (text("id"), text("name"), text("homepage"))
            })
            .collect();
        let links = div().flex().flex_wrap().gap(px(4.)).children(agents.into_iter().enumerate().map(|(index, (id, name, url))| {
            let hover = theme.hover;
            div().id(("about-agent", index)).tab_index(0).size(theme.control.xs).flex().items_center().justify_center().rounded(theme.radius_pill)
                .hover(move |style| style.bg(hover))
                .tooltip(crate::design::key_badge::tooltip(name))
                .child(ui::engine(&id, theme.icon.sm.into(), &theme))
                .on_click(cx.listener(move |this, _, window, cx| crate::shell::open_external(&this.0, &url, window, cx).detach()))
        }));
        let brand = div().p(px(16.)).flex().items_center().gap(px(24.)).border_b_1().border_color(theme.line_subtle)
            .child(div().text_size(theme.text_xl.size).font_weight(FontWeight::BOLD).child("CodeBun"))
            .child(div().flex_1())
            .child(div().font_family(theme.mono.clone()).text_color(theme.muted).child(format!("v{version}")));
        ui::panel(&theme).child(brand).child(ui::row(pick(&locale_code, "Documentação dos agentes", "Agent documentation"), None, &theme).border_b_0().child(links))
    }
}

pub struct SettingsView {
    model: Entity<Model>,
    built: (String, Vec<AnyView>),
    feature_sections: Rc<[plugins::PluginSection]>,
    shown_feature_catalog_revision: u64,
    _changes: Subscription,
}

fn read_feature_sections(store: &Store) -> Rc<[plugins::PluginSection]> {
    plugins::read_sections(&store.snapshot, store.locale()).into()
}

impl SettingsView {
    fn build(&mut self, section: &str, feature_sections: &[plugins::PluginSection], window: &mut Window, cx: &mut Context<Self>) {
        let editor_sections = || feature_sections.iter().filter(|section| section.host_section.as_deref() == Some("editor"));
        let is_feature_section = feature_sections.iter().any(|entry| entry.host_section.is_none() && entry.id == section);
        let key = match section {
            "editor" => format!("{section} {:?}", editor_sections().map(|section| section.id).collect::<Vec<_>>()),
            _ => format!("{section} {is_feature_section}"),
        };
        if self.built.0 == key {
            return;
        }
        let model = self.model.clone();
        let views: Vec<AnyView> = match section {
            "appearance" => vec![cx.new(|cx| appearance::Appearance::new(model, window, cx)).into()],
            "editor" => editor_sections()
                .filter_map(|plugin_section| plugins::build(plugin_section.id, model.clone(), window, cx))
                .collect(),
            "voice" => vec![cx.new(|cx| voice::Voice::new(model, window, cx)).into()],
            "remote" => vec![cx.new(|cx| remote::Remote::new(model, window, cx)).into()],
            "memory" => vec![cx.new(|cx| memory::Memory::new(model, window, cx)).into()],
            "secrets" => vec![cx.new(|cx| secrets::Secrets::new(model, window, cx)).into()],
            "storage" => vec![cx.new(|cx| storage::Storage::new(model, window, cx)).into()],
            "about" => vec![cx.new(|_| About(model)).into()],
            other if is_feature_section => plugins::build(other, model, window, cx).into_iter().collect(),
            _ => Vec::new(),
        };
        self.built = (key, views);
    }
}

const SECTION_TABS_WIDTH_IN_EMS: f32 = 15.;

impl SettingsView {
    fn section_tabs(&self, entries: Vec<(&str, &str, &str)>, section: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        ui::panel(theme).w(theme.font_size * SECTION_TABS_WIDTH_IN_EMS).flex_shrink_0().p(px(4.)).gap(px(2.)).children(entries.into_iter().enumerate().map(|(index, (id, label, glyph))| {
            let selected = id == section;
            let hover = theme.hover;
            let id = id.to_owned();
            div()
                .id(("settings-tab", index))
                .role(Role::Tab)
                .aria_label(label.to_owned())
                .aria_selected(selected)
                .tab_index(0)
                .focus_visible(|style| style.bg(if selected { theme.chrome } else { theme.raised }).shadow(kit::focus_ring(theme)))
                .relative()
                .h(theme.control.md)
                .pl(px(10.))
                .pr(px(8.))
                .flex()
                .items_center()
                .gap(px(8.))
                .rounded(theme.radius_md)
                .map(|tab| match selected {
                    true => tab.bg(theme.chrome).text_color(theme.fg).child(kit::selection_marker(theme)),
                    false => tab.text_color(theme.muted).hover(move |style| style.bg(hover)),
                })
                .child(kit::icon(glyph, theme.icon.md, if selected { theme.accent } else { theme.muted }))
                .child(div().truncate().child(label.to_owned()))
                .on_click(cx.listener(move |this, _, _, cx| {
                    let id = id.clone();
                    this.model.update(cx, |model, cx| model.set_ui(cx, |state| state.settings_section = Some(id)));
                    cx.notify();
                }))
        }))
    }
}

impl Render for SettingsView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let locale_code = locale.as_str();
        let section = store.ui.settings_section.clone().unwrap_or_else(|| "appearance".into());
        let feature_sections = self.feature_sections.clone();
        if !store.snapshot["features"].is_null() {
            self.build(&section, &feature_sections, window, cx);
        }

        let mut entries: Vec<(&str, &str, &str)> =
            SECTIONS.iter().map(|(id, portuguese, english, icon)| (*id, pick(locale_code, portuguese, english), *icon)).collect();
        let feature_position = entries.iter().position(|entry| entry.0 == SECTION_BEFORE_FEATURES).map_or(entries.len(), |index| index + 1);
        entries.splice(
            feature_position..feature_position,
            feature_sections.iter().filter(|entry| entry.host_section.is_none()).map(|entry| (entry.id, entry.label.as_str(), entry.icon.as_str())),
        );
        let title = entries.iter().find(|entry| entry.0 == section).map_or(section.clone(), |entry| entry.1.to_owned());
        let tabs = self.section_tabs(entries, &section, &theme, cx);
        let titled = !matches!(section.as_str(), "appearance" | "editor" | "voice" | "about");
        let content = div()
            .flex_1()
            .min_w_0()
            .flex()
            .flex_col()
            .gap(px(16.))
            .when(titled, |column| column.child(div().text_size(theme.text_md.size).font_weight(FontWeight::MEDIUM).child(title)))
            .children(self.built.1.iter().cloned());
        let page = div()
            .flex()
            .flex_col()
            .child(kit::page_header(pick(locale_code, "Configurações", "Settings"), &theme))
            .child(div().flex().items_start().gap(px(24.)).child(tabs).child(content));
        kit::page("settings", kit::WIDE_PAGE_WIDTH, page)
    }
}

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    if let Ok(section) = std::env::var("CODEBUN_UI_SETTINGS") {
        if section == "execution" {
            let redirect_model = model.clone();
            window.defer(cx, move |_, cx| crate::screens::orchestrator::show_execution(&redirect_model, cx));
        } else {
            model.update(cx, |model, cx| model.set_ui(cx, |state| state.settings_section = Some(section)));
        }
    }
    cx.new(|cx| {
        let _changes = cx.subscribe(&model, |view: &mut SettingsView, model, event: &ModelEvent, cx| {
            let ModelEvent::Changed(changed) = event else { return };
            let store = &model.read(cx).store;
            if changed.snapshot && store.feature_catalog_revision != view.shown_feature_catalog_revision {
                view.shown_feature_catalog_revision = store.feature_catalog_revision;
                view.feature_sections = read_feature_sections(store);
            }
            if changed.snapshot || changed.ui {
                cx.notify();
            }
        });
        let store = &model.read(cx).store;
        let (feature_sections, shown_feature_catalog_revision) = (read_feature_sections(store), store.feature_catalog_revision);
        SettingsView { model, built: Default::default(), feature_sections, shown_feature_catalog_revision, _changes }
    })
    .into()
}

#[cfg(test)]
mod about_tests {
    use super::provider_plugins;
    use serde_json::json;

    #[test]
    fn about_lists_one_entry_per_agent_even_with_extra_accounts() {
        let plugins = json!([{"id": "claude"}, {"id": "claude@extra"}, {"id": "codex"}]);
        let ids: Vec<_> = provider_plugins(&plugins).map(|plugin| plugin["id"].clone()).collect();
        assert_eq!(ids, [json!("claude"), json!("codex")]);
    }
}
