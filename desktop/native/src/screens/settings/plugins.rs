use crate::design::ViewStyle;
use crate::screens::extensions::ui::IconButtonLabel;
use crate::screens::settings::ui::SettingsRequest;
use gpui_kit::component::Disableable as _;
use gpui_kit::component::input::{Input, InputEvent, InputState};
use gpui_kit::component::switch::Switch;
use gpui_kit::*;
use serde_json::{Value, json};

use super::ui;
use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

use crate::screens::{FEATURE_SCREENS, find_feature_screen};
use crate::shell::views::{feature_manifests, is_feature_on, localized_feature_text};

#[derive(PartialEq)]
pub(super) struct PluginSection {
    pub id: &'static str,
    pub label: String,
    pub host_section: Option<String>,
    pub icon: String,
}

fn read_section(snapshot: &Value, locale: &str, id: &'static str, manifest: &Value) -> Option<PluginSection> {
    let settings = manifest["settings"].as_object()?;
    if !is_feature_on(snapshot, id, manifest["requiresEnabledFlag"] == true) {
        return None;
    }
    Some(PluginSection {
        id,
        label: localized_feature_text(&manifest["name"], locale)?.to_owned(),
        host_section: settings.get("within").and_then(Value::as_str).map(str::to_owned),
        icon: manifest["icon"].as_str()?.to_owned(),
    })
}

pub(super) fn read_sections(snapshot: &Value, locale: &str) -> Vec<PluginSection> {
    FEATURE_SCREENS.iter().filter(|screen| screen.settings.is_some()).filter_map(|screen| {
        let (_, manifest) = feature_manifests(snapshot).find(|(id, _)| *id == screen.id)?;
        read_section(snapshot, locale, screen.id, manifest)
    }).collect()
}

pub fn build(id: &str, model: Entity<Model>, window: &mut Window, cx: &mut App) -> Option<AnyView> {
    let settings = find_feature_screen(id)?.settings.as_ref()?;
    Some((settings.section)(model, window, cx))
}

pub(crate) fn build_extension(id: &str, model: Entity<Model>, window: &mut Window, cx: &mut App) -> Option<AnyView> {
    let settings = find_feature_screen(id)?.settings.as_ref()?;
    Some((settings.extension.unwrap_or(settings.section))(model, window, cx))
}

pub(in crate::screens) fn build_language_servers(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| LanguageServers::new(model, window, cx)).into()
}

pub(in crate::screens) fn build_hello(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| Hello::new(model, window, cx)).into()
}

struct Hello {
    model: Entity<Model>,
    count: u64,
    _changes: Subscription,
}

impl Hello {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| {
            if let ModelEvent::Other(name, payload) = event
                && name == "plugin" && payload["id"] == "hello" && payload["name"] == "greeted"
            {
                this.count = payload["payload"]["count"].as_u64().unwrap_or(this.count);
                cx.notify();
            }
        });
        ui::request(
            SettingsRequest { model: &model, command: "plugin", input: json!({"id": "hello", "name": "count"}) },
            window,
            cx,
            |this, answer, _, _| {
                this.count = answer.ok().and_then(|value| value.as_u64()).unwrap_or(0);
            },
        );
        Self { model, count: 0, _changes }
    }
}

impl Render for Hello {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let text = pick(locale_code, "{count} cumprimentos", "{count} greetings").replace("{count}", &self.count.to_string());
        let reset =
            ui::button("hello-reset", pick(locale_code, "Zerar", "Reset")).on_click(cx.listener(|this, _, window, cx| {
                ui::request(
                    SettingsRequest { model: &this.model, command: "plugin", input: json!({"id": "hello", "name": "reset"}) },
                    window,
                    cx,
                    |this, answer, window, cx| match answer {
                        Ok(_) => this.count = 0,
                        Err(error) => ui::toast_error(error, window, cx),
                    },
                );
            }));
        ui::panel(&theme)
            .child(ui::panel_header(pick(locale_code, "Olá", "Hello"), None, &theme))
            .child(div().p(px(12.)).flex().items_center().gap(px(12.)).child(div().flex_1().child(text)).child(reset))
    }
}

fn language_server_input(id: String, name: &str, extensions: &str, command: &str) -> Option<Value> {
    let extensions: Vec<&str> = extensions
        .split(|c: char| c.is_whitespace() || c == ',')
        .map(|item| item.strip_prefix('.').unwrap_or(item))
        .filter(|item| !item.is_empty())
        .collect();
    let command: Vec<&str> = command.split_whitespace().collect();
    let name = name.trim();
    (!name.is_empty() && !extensions.is_empty() && !command.is_empty())
        .then(|| json!({"id": id, "name": name, "extensions": extensions, "command": command, "enabled": true}))
}

struct LanguageServers {
    model: Entity<Model>,
    servers: Vec<Value>,
    draft_inputs: [Entity<InputState>; 3],
    _subscriptions: Vec<Subscription>,
}

impl LanguageServers {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let changes = cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| match event {
            ModelEvent::Other(name, payload) if name == "plugin" && payload["id"] == "lsp" && payload["name"] == "server" => {
                let update = &payload["payload"];
                if let Some(server) = this.servers.iter_mut().find(|server| server["id"] == update["id"]) {
                    server["running"] = update["running"].clone();
                    server["error"] = update["error"].clone();
                    cx.notify();
                }
            }
            ModelEvent::Changed(changed) if changed.snapshot => cx.notify(),
            _ => {}
        });
        let locale = model.read(cx).store.locale().to_owned();
        let draft_inputs = [pick(&locale, "Nome", "Name"), "py", "pyright-langserver --stdio"]
            .map(|placeholder| cx.new(|cx| InputState::new(window, cx).placeholder(placeholder)));
        let mut _subscriptions = vec![changes];
        _subscriptions.extend(draft_inputs.each_ref().map(|field| {
            cx.subscribe(field, |_, _, event: &InputEvent, cx| {
                if matches!(event, InputEvent::Change) {
                    cx.notify();
                }
            })
        }));
        let mut this = Self { model, servers: Vec::new(), draft_inputs, _subscriptions };
        this.send_lsp_request(json!({"id": "lsp", "name": "servers"}), false, window, cx);
        this
    }

    fn send_lsp_request(&mut self, input: Value, added: bool, window: &mut Window, cx: &mut Context<Self>) {
        ui::request(SettingsRequest { model: &self.model, command: "plugin", input }, window, cx, move |this, answer, window, cx| match answer {
            Ok(Value::Array(servers)) => {
                this.servers = servers;
                if added {
                    for field in &this.draft_inputs {
                        field.update(cx, |state, cx| state.set_value("", window, cx));
                    }
                }
            }
            Ok(_) => {}
            Err(error) => ui::toast_error(error, window, cx),
        });
    }

    fn configure(&mut self, input: Value, added: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.send_lsp_request(json!({"id": "lsp", "name": "configure", "input": input}), added, window, cx);
    }

    fn draft_server_input(&self, cx: &App) -> Option<Value> {
        let [name, extensions, command] = self.draft_inputs.each_ref().map(|field| field.read(cx).value().to_string());
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_nanos());
        language_server_input(format!("{:08x}", nanos as u32), &name, &extensions, &command)
    }
}

impl LanguageServers {
    fn language_server_row(
        &self,
        index: usize,
        server: &Value,
        ViewStyle { locale: locale_code, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let text = |key: &str| server[key].as_str().unwrap_or_default().to_owned();
        let join = |key: &str| server[key].as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
        let (label, color) = if server["running"] == true {
            (pick(locale_code, "rodando", "running"), theme.success)
        } else if server["found"].as_str().is_some_and(|path| !path.is_empty()) {
            (pick(locale_code, "instalado", "installed"), theme.muted)
        } else {
            (pick(locale_code, "não encontrado", "not found"), theme.warning)
        };
        let id = server["id"].clone();
        let about = div().flex_1().min_w_0()
            .child(div().flex().items_center().gap(px(8.)).child(text("name")).child(ui::badge(label, color, theme)))
            .child(ui::mono(format!("{} · {}", join("extensions"), join("command")), theme).truncate())
            .children(server["error"].as_str().map(|error| div().text_color(theme.error).child(error.to_owned())));
        let mut row = div().min_h(theme.control.lg).px(px(12.)).py(px(8.)).flex().items_center().gap(px(16.)).border_b_1().border_color(theme.line_subtle)
            .child(about);
        if server["builtin"] != true {
            let id = id.clone();
            row = row.child(ui::icon_action(
                ("lsp-remove", index),
                IconButtonLabel { name: "Trash2", label: pick(locale_code, "Remover", "Remove"), is_disabled: false, theme },
                cx.listener(move |this, _, window, cx| this.configure(json!({"id": id, "remove": true}), false, window, cx)),
            ));
        }
        row.child(Switch::new(("lsp-enabled", index)).checked(server["enabled"] == true)
            .on_click(cx.listener(move |this, on: &bool, window, cx| this.configure(json!({"id": id, "enabled": on}), false, window, cx))))
    }
}

impl Render for LanguageServers {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale_code = locale.as_str();
        let mut panel = ui::panel(&theme).child(ui::panel_header(pick(locale_code, "Servidores de linguagem", "Language servers"), None, &theme));
        for (index, server) in self.servers.iter().enumerate() {
            panel = panel.child(self.language_server_row(index, server, ViewStyle { locale: locale_code, theme: &theme }, cx));
        }
        let is_valid = self.draft_server_input(cx).is_some();
        let [name, extensions, command] = &self.draft_inputs;
        let add = ui::button("lsp-add", pick(locale_code, "Adicionar", "Add")).disabled(!is_valid).on_click(cx.listener(|this, _, window, cx| {
            if let Some(input) = this.draft_server_input(cx) {
                this.configure(input, true, window, cx);
            }
        }));
        panel.child(div().px(px(12.)).py(px(8.)).flex().flex_wrap().items_center().gap(px(8.))
            .child(div().w(px(128.)).child(Input::new(name)))
            .child(div().w(px(96.)).child(Input::new(extensions)))
            .child(div().flex_1().min_w(px(192.)).child(Input::new(command)))
            .child(add))
    }
}

#[cfg(test)]
mod tests {
    use super::{language_server_input, read_sections};
    use crate::shell::views::feature_flag_cases;
    use serde_json::json;

    #[test]
    fn sections_follow_the_features_and_their_host_section() {
        let mut snapshot = json!({"features": {"hello": false}, "featureManifests": [
            {"id": "lsp", "name": {"pt": "Problemas", "en": "Problems"}, "settings": {"within": "editor"}, "icon": "CircleAlert"},
            {"id": "hello", "name": {"en": "Hello"}, "settings": {}, "icon": "Zap", "requiresEnabledFlag": true}
        ]});
        let sections = read_sections(&snapshot, "pt");
        assert_eq!(sections.len(), 1);
        assert_eq!((sections[0].id, sections[0].label.as_str(), sections[0].host_section.as_deref()), ("lsp", "Problemas", Some("editor")));
        for (flags, default_on, requires_true) in feature_flag_cases() {
            snapshot["features"] = flags.get("flag").map_or_else(|| json!({}), |flag| json!({"lsp": flag, "hello": flag}));
            let sections = read_sections(&snapshot, "pt");
            for (id, expected) in [("lsp", default_on), ("hello", requires_true)] {
                assert_eq!(sections.iter().any(|section| section.id == id), expected, "{id}: {flags}");
            }
        }
        snapshot["features"] = json!({"lsp": false, "hello": true});
        let sections = read_sections(&snapshot, "en");
        assert_eq!(sections.len(), 1);
        assert_eq!((sections[0].id, sections[0].label.as_str(), sections[0].host_section.as_deref()), ("hello", "Hello", None));
    }

    #[test]
    fn a_server_needs_name_extensions_and_command() {
        assert_eq!(language_server_input("a".into(), "Py", "", "x"), None);
        assert_eq!(language_server_input("a".into(), " ", "py", "x"), None);
        let input = language_server_input("a".into(), " Py ", ".py, pyi", "pyright --stdio").unwrap();
        assert_eq!(input["extensions"], json!(["py", "pyi"]));
        assert_eq!(input["command"], json!(["pyright", "--stdio"]));
        assert_eq!(input["name"], "Py");
    }
}
