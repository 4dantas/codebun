mod accounts;
mod agent_registry;
mod catalog;
mod catalog_view;
mod confirmation_dialog;
mod extension_details;
mod hub_components;
mod language_servers;
mod managed_tool_commands;
mod managed_tool_state;
mod mcp_access;
mod mcp_servers;
mod models;
mod registry_controls;
mod mcp_discovered;
mod registry_forms;
mod settings;
mod repository;
mod skeletons;
mod skills;
pub mod ui;

use crate::design::WindowScope;
use crate::screens::extensions::catalog::ManagedTools;
use crate::shell::SessionObserver;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::dialog::Dialog;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::*;
use serde_json::{Value, json};

use crate::host::model::{Model, ModelEvent};
use crate::shell::watch;
use crate::host::store::Store;
use crate::design::theme::Theme;

use self::catalog::{Extension, Filter, Kind, Tab, Verb};
use self::managed_tool_state::{Request, ManagedToolState};

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    match std::env::var("CODEBUN_UI_HUB").as_deref() {
        Ok("mcps") => show_mcp_servers(&model, cx),
        Ok("skills") => show_skills(&model, cx),
        _ => {}
    }
    cx.new(|cx| ExtensionsScreen::new(model, window, cx)).into()
}

fn run_host_command(
    model: &Entity<Model>,
    name: &'static str,
    input: Value,
    WindowScope { window, cx }: WindowScope<'_, App>,
) -> Task<Option<Value>> {
    let answer = model.read(cx).call(name, input, cx);
    let handle = window.window_handle();
    cx.spawn(async move |cx| match answer.await {
        Ok(value) => Some(value),
        Err(error) => {
            let _ = handle.update(cx, |_, window, cx| crate::shell::toast_error(error, window, cx));
            None
        }
    })
}

fn dialog(title: SharedString, width: f32, body: AnyView, WindowScope { window, cx }: WindowScope<'_, App>) {
    window.open_dialog(cx, move |dialog, _, cx| {
        style_dialog(dialog, width, Theme::global(cx))
            .title(title.clone())
            .child(body.clone())
    });
}

fn style_dialog(dialog: Dialog, width: f32, theme: &Theme) -> Dialog {
    dialog
        .centered()
        .w(px(width))
        .bg(theme.overlay)
        .border_color(theme.line)
        .rounded(theme.radius_xl)
        .font_family(theme.sans.clone())
        .text_size(theme.text_base.size)
        .text_color(theme.fg)
}

fn footer() -> Div {
    div().flex().justify_end().gap(px(8.)).pt(px(8.))
}

#[derive(Default, PartialEq)]
struct ExtensionsSnapshot {
    locale: String,
    plugins: Value,
    features: Value,
    feature_manifests: Value,
    autopilot_setup: Value,
    themes: Value,
    icon_packs: Value,
    rtk: Value,
    login_requests: Value,
    logins: Vec<String>,
    root: Option<(String, String, bool)>,
}

impl ExtensionsSnapshot {
    fn read(store: &Store) -> Self {
        let snapshot = &store.snapshot;
        let get = |key: &str| snapshot.get(key).cloned().unwrap_or_default();
        let workspace = store.workspace_scope();
        let root = workspace.active_folder()
            .filter(|_| snapshot["welcome"] != true)
            .map(|folder| {
                let text = |key: &str| folder[key].as_str().unwrap_or_default().to_owned();
                (text("id"), text("path"), folder["available"] == true)
            });
        Self {
            locale: store.locale().to_owned(),
            plugins: get("plugins"),
            features: get("features"),
            feature_manifests: get("featureManifests"),
            autopilot_setup: get("autopilotSetup"),
            themes: get("themes"),
            icon_packs: get("iconPacks"),
            rtk: get("rtk"),
            login_requests: get("loginRequests"),
            logins: snapshot["terminals"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|t| t["kind"] == "login" && t["exitCode"].is_null())
                .filter_map(|t| t["engine"].as_str().map(str::to_owned))
                .collect(),
            root,
        }
    }

    fn catalogue_snapshot(&self, rtk: Option<&Value>) -> Value {
        json!({ "plugins": self.plugins, "features": self.features, "themes": self.themes,
            "featureManifests": self.feature_manifests, "iconPacks": self.icon_packs, "rtk": rtk.unwrap_or(&self.rtk) })
    }
}

#[derive(Clone, Copy, PartialEq)]
enum ManagedToolKind {
    Browser,
    Graph,
    Rtk,
}

impl ManagedToolKind {
    fn id(self) -> &'static str {
        match self {
            ManagedToolKind::Browser => "tool:lightpanda",
            ManagedToolKind::Graph => "tool:codegraph",
            ManagedToolKind::Rtk => "tool:rtk",
        }
    }

    fn of(id: &str) -> Option<Self> {
        [ManagedToolKind::Browser, ManagedToolKind::Graph, ManagedToolKind::Rtk].into_iter().find(|which| which.id() == id)
    }
}

struct KindFilterRequest(Option<Kind>);

impl Global for KindFilterRequest {}

pub fn show_skills(model: &Entity<Model>, cx: &mut App) {
    cx.set_global(KindFilterRequest(Some(Kind::Skill)));
    model.update(cx, |model, cx| model.navigate("plugins", cx));
}

pub fn show_mcp_servers(model: &Entity<Model>, cx: &mut App) {
    cx.set_global(KindFilterRequest(Some(Kind::Mcp)));
    model.update(cx, |model, cx| model.navigate("plugins", cx));
}

struct ExtensionsScreen {
    model: Entity<Model>,
    shown: ExtensionsSnapshot,
    selected: String,
    tab: Tab,
    filter: Filter,
    kind_filter: Option<Kind>,
    query: String,
    last_placeholder: &'static str,
    search: Entity<InputState>,
    pending: Option<String>,
    browser: ManagedToolState,
    graph: ManagedToolState,
    rtk: ManagedToolState,
    followed_rtk_snapshot: Value,
    language_servers: language_servers::LanguageServers,
    repositories: repository::Repositories,
    skills: skills::Skills,
    mcp: mcp_servers::McpServers,
    discovery: mcp_discovered::Discovery,
    tests: registry_controls::ServerTests,
    polls: [Option<Task<()>>; 3],
    agent_registry: Option<Entity<agent_registry::AgentRegistry>>,
    is_checking_agents: bool,
    agent_busy: bool,
    agent_error: String,
    feature: Option<(String, AnyView)>,
    models: Option<(String, Entity<models::Models>)>,
    list_focus: FocusHandle,
    _subscriptions: [Subscription; 6],
}

impl ExtensionsScreen {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let shown = ExtensionsSnapshot::read(&model.read(cx).store);
        let search = cx.new(|cx| InputState::new(window, cx));
        let subscriptions = Self::observe_extension_changes(&model, &search, window, cx);
        let requested_kind = cx.has_global::<KindFilterRequest>().then(|| cx.global_mut::<KindFilterRequest>().0.take()).flatten();
        let mut this = Self {
            selected: String::new(),
            tab: Tab::Details,
            filter: Filter::All,
            kind_filter: requested_kind,
            query: String::new(),
            last_placeholder: "",
            search,
            pending: None,
            browser: ManagedToolState::default(),
            graph: ManagedToolState::default(),
            rtk: ManagedToolState::default(),
            followed_rtk_snapshot: shown.rtk.clone(),
            language_servers: Default::default(),
            repositories: Default::default(),
            skills: Default::default(),
            mcp: Default::default(),
            discovery: Default::default(),
            tests: Default::default(),
            polls: [None, None, None],
            agent_registry: None,
            is_checking_agents: false,
            agent_busy: false,
            agent_error: String::new(),
            feature: None,
            models: None,
            list_focus: cx.focus_handle(),
            _subscriptions: subscriptions,
            shown,
            model,
        };
        this.load_initial_extensions(window, cx);
        if requested_kind == Some(Kind::Skill) {
            this.search_skills(cx);
        }
        this
    }

    fn observe_extension_changes(
        model: &Entity<Model>, search: &Entity<InputState>, window: &mut Window, cx: &mut Context<Self>,
    ) -> [Subscription; 6] {
        let search_changes = cx.subscribe(search, |this: &mut Self, input, event: &InputEvent, cx| {
            if matches!(event, InputEvent::Change) {
                this.query = input.read(cx).value().to_string();
                if this.kind_filter == Some(Kind::Skill) {
                    this.search_skills(cx);
                }
                cx.notify();
            }
        });
        let snapshot_changes = watch(
            model,
            cx,
            SessionObserver { sessions: false, read: ExtensionsSnapshot::read, state: |this: &mut Self| &mut this.shown },
        );
        let workspace_changes = cx.observe_self(|this, cx| {
            this.follow_root(cx);
            this.follow_language_feature(cx);
            this.follow_rtk_snapshot(cx);
        });
        let kind_requests = cx.observe_global_in::<KindFilterRequest>(window, |this, window, cx| {
            if cx.global::<KindFilterRequest>().0.is_some()
                && let Some(kind) = cx.global_mut::<KindFilterRequest>().0.take()
            {
                this.change_kind(Some(kind), window, cx);
            }
        });
        let server_notices = Self::observe_language_servers(model, cx);
        let registry_changes = cx.subscribe(model, |this: &mut Self, _, event: &ModelEvent, cx| {
            if matches!(event, ModelEvent::Other(name, _) if name == "mcpRegistryChanged") {
                this.reload_mcp_registry(cx);
            }
        });
        [registry_changes, search_changes, snapshot_changes, workspace_changes, kind_requests, server_notices]
    }

    fn load_initial_extensions(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.reload_skills(cx);
        self.graph.select_root(self.index_root());
        self.reload_discovery(cx);
        self.reload_mcp_registry(cx);
        self.refresh_tool(ManagedToolKind::Browser, false, cx);
        self.refresh_tool(ManagedToolKind::Graph, false, cx);
        self.refresh_tool(ManagedToolKind::Rtk, false, cx);
        self.follow_language_feature(cx);
        let has_unprobed_agent = self.shown.plugins.as_array().is_some_and(|plugins| plugins.iter().any(|plugin| plugin["probe"].is_null()));
        if has_unprobed_agent {
            self.is_checking_agents = true;
            let refresh = run_host_command(&self.model, "pluginsRefresh", Value::Null, WindowScope { window, cx });
            cx.spawn(async move |screen, cx| {
                refresh.await;
                let _ = screen.update(cx, |screen, cx| {
                    screen.is_checking_agents = false;
                    cx.notify();
                });
            }).detach();
        }
    }

    fn list(&self, cx: &App) -> Vec<Extension> {
        let mut list = catalog::extensions(
            &self.shown.catalogue_snapshot(self.rtk.status.as_ref()),
            &self.model.read(cx).catalog,
            ManagedTools { browser: self.browser.status.as_ref(), codegraph: self.graph.status.as_ref() },
            &self.shown.locale,
        );
        list.extend(self.skills.local_extensions());
        list.extend(catalog::mcp_extensions(&self.mcp.registry(&self.discovery.servers)));
        list.extend(catalog::language_extensions(&self.language_servers.listed, &self.shown.locale));
        self.repositories.fill_descriptions(&mut list);
        list
    }

    fn run_verb(
        &mut self,
        item: &Extension,
        verb: Verb,
        purge: bool,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        match item.kind {
            Kind::Language => return self.run_language_server_verb(&item.id, verb, window, cx),
            Kind::Mcp => return self.run_mcp_verb(item, verb, window, cx),
            _ => {}
        }
        let tool = ManagedToolKind::of(&item.id);
        if let Some(which) = tool
            && verb != Verb::Uninstall
        {
            let kind = match verb {
                Verb::Install => Request::Install,
                Verb::Cancel => Request::Cancel,
                _ => Request::Enable,
            };
            return self.run_tool_request(which, kind, verb == Verb::Enable, cx);
        }
        self.request_extension_change(item, verb, purge, WindowScope { window, cx });
    }

    async fn open_installation(model: &Entity<Model>, response: &Value, cx: &mut AsyncWindowContext) {
        if let Some(url) = response["homepage"].as_str()
            && let Ok(open) = cx.update(|window, cx| crate::shell::open_external(model, url, window, cx))
        {
            open.await;
        }
        if let Some(id) = response.pointer("/terminal/id").and_then(Value::as_str) {
            let _ = cx.update(|_, cx| settings::show_terminal(model, Some(id), cx));
        }
    }

    fn request_extension_change(
        &mut self,
        item: &Extension,
        verb: Verb,
        purge: bool,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        let tool = ManagedToolKind::of(&item.id);
        if self.pending.is_some() {
            return;
        }
        self.pending = Some(item.id.clone());
        let (name, input) = catalog::command(&item.id, verb, purge);
        let answer = run_host_command(&self.model, name, input, WindowScope { window, cx });
        let probes = matches!(item.kind, Kind::Agent | Kind::Tool);
        let model = self.model.clone();
        cx.spawn_in(window, async move |this, cx| {
            if let Some(result) = answer.await {
                if verb == Verb::Install {
                    Self::open_installation(&model, &result, cx).await;
                }
                if tool.is_none() && probes {
                    if let Ok(refresh) = cx
                        .update(|window, cx| run_host_command(&model, "pluginsRefresh", Value::Null, WindowScope { window, cx }))
                    {
                        refresh.await;
                    }
                }
            }
            let _ = this.update(cx, |this, cx| {
                this.pending = None;
                if let Some(which) = tool {
                    this.refresh_tool(which, false, cx);
                }
                cx.notify();
            });
        })
        .detach();
        cx.notify();
    }

    fn select(&mut self, id: &str, cx: &mut Context<Self>) {
        if self.selected != id {
            self.skills.clear_preview();
            self.selected = id.to_owned();
            self.agent_error.clear();
            cx.notify();
        }
    }

    fn rove(&mut self, key: &str, window: &mut Window, cx: &mut Context<Self>) {
        let delta = match key {
            "up" => -1,
            "down" => 1,
            _ => return,
        };
        let list = self.list(cx);
        let ids: Vec<&str> =
            catalog::filtered_display_order(&list, self.filter, self.kind_filter, &self.query).iter().map(|&ix| list[ix].id.as_str()).collect();
        let current = if self.selected.is_empty() { list.first().map_or("", |i| &i.id) } else { &self.selected };
        if let Some(next) = catalog::neighbor_id(&ids, current, delta) {
            self.select(next, cx);
            window.prevent_default();
            cx.stop_propagation();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::json;

    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use crate::design::theme::Theme;

    #[test]
    fn showing_mcp_servers_does_not_repeat_global_navigation_notifications() {
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(json!({}), Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let mut notified = 0;
            cx.observe_global::<super::KindFilterRequest>(move |_| {
                notified += 1;
                assert!(notified < 20, "the kind filter request notifies itself forever");
            })
            .detach();
            gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| super::ExtensionsScreen::new(model.clone(), window, cx))
            })
            .unwrap();
            super::show_mcp_servers(&model, cx);
            cx.spawn(async move |cx| {
                cx.background_executor().timer(Duration::from_millis(100)).await;
                done.send(()).unwrap();
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }
}
