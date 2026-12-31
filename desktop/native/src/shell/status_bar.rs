use crate::design::WindowScope;
use crate::shell::{IconColors, MenuAnchor, MenuLabel, SessionObserver};
use gpui_kit::*;
use gpui_kit::base::A11yDisabledExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use std::collections::BTreeMap;
use std::time::{Duration, Instant};
use gpui_kit::component::menu::PopupMenuItem;
use serde_json::Value;
use serde_json::json;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::host::model::ModelEvent;
use crate::host::store::Store;
use crate::design::theme::Theme;
use super::popup_menu::Popup;
use super::commands::{active_tasks, list, navigate, open_session, reload, run_command, toggle_inspector, watch};
use crate::design::key_badge::{tooltip, tooltip_with_shortcut};
use super::popup_menu::{is_menu_open, entry_with_icon_size, menu_at, toggle_menu};
use super::views::{feature_manifests, is_feature_on, localized_feature_text};
use super::widgets::{focus_control, menu_trigger, badged, icon, icon_colors, square_button};

#[derive(PartialEq)]
pub(super) struct StatusState {
    ui_locale: &'static str,
    delegates: usize,
    busy: bool,
    limit: u64,
    native: usize,
    queued: usize,
    paused: bool,
    background: Vec<(String, String, String, bool)>,
    updates: Vec<(String, String, String)>,
    app_update: Option<(String, String)>,
    shown: bool,
    git: bool,
    hello: bool,
    root: SharedString,
    scm: bool,
    scm_label: SharedString,
    scm_icon: SharedString,
}

#[derive(Default)]
pub(super) struct PluginData {
    pub(super) greetings: Option<u64>,
    branches: BTreeMap<String, String>,
}

impl PluginData {
    pub(super) fn apply(&mut self, event: &Value) -> bool {
        let payload = &event["payload"];
        match (event["id"].as_str(), event["name"].as_str()) {
            (Some("hello"), Some("greeted")) => {
                let count = payload["count"].as_u64();
                count.is_some() && std::mem::replace(&mut self.greetings, count) != count
            }
            (Some("git"), Some("branch")) => {
                let (Some(root), Some(branch)) = (payload["root"].as_str(), payload["branch"].as_str()) else {
                    return false;
                };
                self.branches.insert(root.to_owned(), branch.to_owned()).as_deref() != Some(branch)
            }
            _ => false,
        }
    }
}

pub(super) fn plugin_items(state: &StatusState, data: &PluginData) -> Vec<(&'static str, String)> {
    let locale = state.ui_locale;
    let git = data.branches.get(state.root.as_ref()).filter(|branch| state.git && !branch.is_empty());
    let hello = data.greetings.filter(|_| state.hello);
    [
        git.map(|branch| ("status-git", branch.clone())),
        hello.map(|count| ("status-hello", format!("{count} {}", pick(locale, "cumprimentos", "greetings")))),
    ]
    .into_iter()
    .flatten()
    .collect()
}

pub(super) fn active_root(snapshot: &Value) -> SharedString {
    let scope = crate::host::store::WorkspaceScope::read(snapshot);
    scope.active_folder().or_else(|| scope.folders().first())
        .and_then(|folder| folder["path"].as_str())
        .unwrap_or_default()
        .to_owned()
        .into()
}

pub(super) fn status_state(store: &Store) -> StatusState {
    let field = |value: &Value, key: &str| value[key].as_str().unwrap_or_default().to_owned();
    let locale = store.locale();
    let git_manifest = feature_manifests(&store.snapshot).find(|(id, _)| *id == "git").map(|(_, manifest)| manifest);
    let scm_label = git_manifest.and_then(|manifest| localized_feature_text(&manifest["name"], locale))
        .map_or_else(|| pick(locale, "Controle de versão", "Source control").into(), Into::into);
    let scm_icon = git_manifest.and_then(|manifest| manifest["icon"].as_str())
        .map_or_else(|| "GitBranch".into(), Into::into);
    StatusState {
        ui_locale: store.locale(),
        delegates: active_tasks(store),
        busy: store.busy(),
        limit: store.snapshot.pointer("/limits/maxActors").and_then(Value::as_u64).unwrap_or(0),
        native: list(store, "nativeAgents").iter().filter(|agent| agent["state"] == "running").count(),
        queued: list(store, "queue").len(),
        paused: store.snapshot.get("queuePaused") == Some(&json!(true)),
        background: list(store, "background")
            .iter()
            .map(|session| {
                (field(session, "id"), field(session, "title"), field(session, "workspace"), session["waiting"] == true)
            })
            .collect(),
        updates: list(store, "updates")
            .iter()
            .map(|update| (field(update, "engine"), field(update, "current"), field(update, "latest")))
            .collect(),
        app_update: app_update(&store.snapshot),
        shown: store.ui.inspector && store.ui.view == "agent",
        git: is_feature_on(&store.snapshot, "git", false),
        hello: is_feature_on(&store.snapshot, "hello", true),
        root: active_root(&store.snapshot),
        scm: store.ui.view == "git",
        scm_label,
        scm_icon,
    }
}

fn updates_menu_title(locale: &str, has_app_update: bool) -> &'static str {
    match has_app_update {
        true => pick(locale, "Atualizações", "Updates"),
        false => pick(locale, "Atualizações dos agentes", "Agent updates"),
    }
}

fn updates_count(state: &StatusState) -> usize {
    state.updates.len() + usize::from(state.app_update.is_some())
}

fn app_update(snapshot: &Value) -> Option<(String, String)> {
    let update = snapshot.get("appUpdate").filter(|update| update.is_object())?;
    let version = |key: &str| update[key].as_str().unwrap_or_default().to_owned();
    Some((version("current"), version("latest")))
}

pub(super) fn background_label(count: usize, waiting: usize, locale: &str) -> String {
    let label = format!("{}: {count}", pick(locale, "Sessões em segundo plano", "Background sessions"));
    match waiting {
        0 => label,
        _ => format!("{label} · {waiting} {}", pick(locale, "aguardando você", "waiting for you")),
    }
}

const RELOAD_ROTATION: Duration = Duration::from_millis(600);
const RELOAD_CONFIRMATION: Duration = Duration::from_millis(1600);

#[derive(Clone, Copy, PartialEq)]
enum ReloadFeedback {
    Idle,
    Pending(Instant),
    Confirmed,
}

pub struct StatusBar {
    state: StatusState,
    reload_feedback: ReloadFeedback,
    reload_timer: Option<Task<()>>,
    open_branches: fn(&Entity<Model>, &mut App),
    open: Option<Popup>,
    model: Entity<Model>,
    data: PluginData,
    greetings: Option<Task<()>>,
    _changes: Subscription,
    _plugins: Subscription,
}

impl StatusBar {
    pub fn new(model: Entity<Model>, open_branches: fn(&Entity<Model>, &mut App), cx: &mut Context<Self>) -> Self {
        let _changes =
            watch(&model, cx, SessionObserver { sessions: false, read: status_state, state: |view: &mut Self| &mut view.state });
        let _plugins = cx.subscribe(&model, |view, model, event: &ModelEvent, cx| match event {
            ModelEvent::Changed(changed) if changed.snapshot => view.ask_greetings(&model, cx),
            ModelEvent::Other(name, _) if name == "$ready" => view.confirm_reload(cx),
            ModelEvent::Other(name, _) if name == "$readyFailed" => view.clear_reload(cx),
            ModelEvent::Other(name, payload) if name == "plugin" && view.data.apply(payload) => cx.notify(),
            _ => {}
        });
        let state = status_state(&model.read(cx).store);
        let mut this = Self {
            state,
            reload_feedback: ReloadFeedback::Idle,
            reload_timer: None,
            open_branches,
            open: None,
            model: model.clone(),
            data: PluginData::default(),
            greetings: None,
            _changes,
            _plugins,
        };
        this.ask_greetings(&model, cx);
        this
    }

    fn ask_greetings(&mut self, model: &Entity<Model>, cx: &mut Context<Self>) {
        if !is_feature_on(&model.read(cx).store.snapshot, "hello", true) {
            self.greetings = None;
            self.data.greetings = None;
        } else if self.greetings.is_none() {
            let input = json!({ "id": "hello", "name": "count" });
            let answer = model.read(cx).call("plugin", input, cx);
            self.greetings = Some(cx.spawn(async move |this, cx| {
                let Some(count) = answer.await.ok().and_then(|value| value.as_u64()) else { return };
                let _ = this.update(cx, |this, cx| {
                    this.data.greetings = Some(count);
                    cx.notify();
                });
            }));
        }
    }
}

impl StatusBar {
    fn background_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.state.ui_locale;
        let (model, sessions) = (self.model.clone(), self.state.background.clone());
        toggle_menu(MenuAnchor { view: self, slot: |view| &mut view.open, id: "background" }, window, cx, |mut menu, _, cx| {
            let icon_size = Theme::global(cx).icon.md;
            for (waiting, title) in [
                (true, pick(locale, "Aguardando você", "Waiting for you")),
                (false, pick(locale, "Trabalhando", "Working")),
            ] {
                let group: Vec<_> = sessions.iter().filter(|session| session.3 == waiting).cloned().collect();
                if !group.is_empty() {
                    menu = menu.item(PopupMenuItem::label(title));
                }
                for (id, title, workspace, _) in group {
                    let model = model.clone();
                    let title = match title.is_empty() {
                        true => pick(locale, "Sem título", "Untitled").to_owned(),
                        false => title,
                    };
                    menu = menu.item(entry_with_icon_size(
                        icon_size,
                        MenuLabel { label: title, hint: workspace, icon: None },
                        move |window, cx| open_session(&model, &id, window, cx),
                    ));
                }
            }
            menu
        });
    }

    fn updates_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.state.ui_locale;
        let (model, updates, app_update) = (self.model.clone(), self.state.updates.clone(), self.state.app_update.clone());
        toggle_menu(MenuAnchor { view: self, slot: |view| &mut view.open, id: "updates" }, window, cx, |mut menu, _, cx| {
            let icon_size = Theme::global(cx).icon.md;
            menu = menu.item(PopupMenuItem::label(updates_menu_title(locale, app_update.is_some())));
            if let Some((current, latest)) = app_update {
                let model = model.clone();
                menu = menu.item(entry_with_icon_size(
                    icon_size,
                    MenuLabel { label: pick(locale, "Atualizar CodeBun", "Update CodeBun"),
                    hint: format!("{current} → {latest}"),
                    icon: Some("ArrowUp") },
                    move |window, cx| run_command(&model, "appUpdate", serde_json::json!({ "version": latest }), WindowScope { window, cx }),
                ));
            }
            let many = updates.len() > 1;
            for (engine, current, latest) in updates {
                let model = model.clone();
                menu = menu.item(entry_with_icon_size(
                    icon_size,
                    MenuLabel {
                        label: format!("{} {}", pick(locale, "Atualizar", "Update"), Theme::global(cx).agents.name(&engine)),
                        hint: format!("{current} → {latest}"),
                        icon: Some("ArrowUp"),
                    },
                    move |window, cx| run_command(&model, "agentUpdate", json!({ "engine": engine }), WindowScope { window, cx }),
                ));
            }
            if many {
                let model = model.clone();
                menu = menu.separator().item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Atualizar todos", "Update all"), hint: "", icon: None }, move |window, cx| {
                    run_command(&model, "agentUpdate", Value::Null, WindowScope { window, cx })
                }));
            }
            menu
        });
    }
}

pub(super) fn dot(color: Hsla) -> Div {
    div().size(px(6.)).flex_shrink_0().rounded_full().bg(color)
}

pub(super) fn chip(id: &'static str, theme: &Theme) -> Stateful<Div> {
    let (hover, pressed, fg) = (theme.hover, theme.active, theme.fg);
    div()
        .id(id)
        .group("button")
        .h(theme.control.xs.min(theme.status_bar_height))
        .flex_shrink_0()
        .px(px(6.))
        .flex()
        .items_center()
        .gap(px(6.))
        .rounded(theme.radius_pill)
        .hover(move |style| style.bg(hover).text_color(fg))
        .active(move |style| style.bg(pressed))
}

impl StatusBar {
    fn locale(&self) -> &'static str {
        self.state.ui_locale
    }

    fn agents_summary(&self) -> String {
        let (state, locale) = (&self.state, self.locale());
        let active = state.delegates + usize::from(state.busy);
        let mut summary = format!(
            "{}: {active} {} {} {}",
            pick(locale, "Orquestrador", "Orchestrator"),
            pick(locale, "de", "of"),
            state.limit,
            pick(locale, "agentes ativos", "agents active"),
        );
        if state.native > 0 {
            summary += &format!(". {} {}", state.native, pick(locale, "subagentes nativos", "native subagents"));
        }
        summary
    }

    fn agents_button(&self, theme: &Theme) -> Stateful<Div> {
        let (color, hover) = icon_colors(self.state.shown, theme);
        let model = self.model.clone();
        let label = self.agents_summary();
        focus_control(square_button("agents", theme.control.xs.min(theme.status_bar_height), self.state.shown, theme), theme)
            .aria_label(label.clone())
            .tooltip(tooltip_with_shortcut(label.into(), Some("F5".into())))
            .on_click(move |_, _, cx| toggle_inspector(&model, cx))
            .child(badged(
                icon("Orchestrator", false, theme.icon.sm, IconColors { color, hover }),
                self.state.delegates + self.state.native,
                (4.8, 0.6),
                theme,
            ))
    }

    fn queued_indicator(&self, theme: &Theme) -> Stateful<Div> {
        let (state, locale) = (&self.state, self.locale());
        let queued = format!("{} {}", state.queued, pick(locale, "na fila", "queued"));
        let (name, color, label) = match state.paused {
            true => ("Pause", theme.warning, format!("{queued} · {}", pick(locale, "pausada", "paused"))),
            false => ("ListEnd", theme.subtle, queued),
        };
        div()
            .id("queued")
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.))
            .text_color(color)
            .tooltip(tooltip(label))
            .child(kit::icon(name, theme.icon.xs, color))
            .child(state.queued.to_string())
    }

    fn background_sessions(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (muted, fg) = icon_colors(false, theme);
        let count = self.state.background.len();
        let waiting = self.state.background.iter().filter(|session| session.3).count();
        let control = focus_control(chip("background", theme), theme)
            .child(dot(if waiting > 0 { theme.warning } else { theme.info }))
            .child(icon("MessagesSquare", false, theme.icon.xs, IconColors { color: muted, hover: fg }))
            .child(count.to_string())
            .when(waiting > 0, |this| {
                this.child(kit::icon("CircleHelp", theme.icon.xs, theme.warning))
                    .child(div().text_color(theme.warning).child(waiting.to_string()))
            });
        let label = background_label(count, waiting, self.locale());
        let status = cx.entity();
        let trigger = menu_trigger(control, is_menu_open(&self.open, "background"), label, move |window, cx| {
            status.update(cx, |bar, cx| bar.background_menu(window, cx));
        });
        div().relative().child(trigger).children(menu_at(&self.open, "background", Anchor::BottomLeft))
    }

    fn plugin_chips<'a>(&'a self, theme: &'a Theme) -> impl Iterator<Item = Stateful<Div>> + 'a {
        let open_branches = self.open_branches;
        plugin_items(&self.state, &self.data).into_iter().map(move |(id, text)| {
            let model = self.model.clone();
            let (hover, fg) = (theme.hover, theme.fg);
            let control = div()
                .id(id)
                .role(Role::Button)
                .aria_label(text.clone())
                .on_click(move |_, _, cx| match id {
                    "status-git" => open_branches(&model, cx),
                    _ => navigate(&model, "hello", cx),
                })
                .h(theme.control.xs.min(theme.status_bar_height))
                .max_w(px(192.))
                .flex_shrink_0()
                .px(px(6.))
                .flex()
                .items_center()
                .rounded(theme.radius_pill)
                .hover(move |style| style.bg(hover).text_color(fg))
                .child(div().truncate().child(text));
            focus_control(control, theme)
        })
    }

    fn source_control_group(&self, theme: &Theme) -> Div {
        let is_open = self.state.scm;
        let (color, hover) = icon_colors(is_open, theme);
        let model = self.model.clone();
        div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(2.))
            .when(self.state.git, |this| {
                this.child(
                    focus_control(
                        square_button("status-scm", theme.control.xs.min(theme.status_bar_height), is_open, theme),
                        theme,
                    )
                    .aria_label(self.state.scm_label.clone())
                    .tooltip(tooltip_with_shortcut(self.state.scm_label.clone(), None))
                    .on_click(move |_, _, cx| navigate(&model, if is_open { "agent" } else { "git" }, cx))
                    .child(icon(
                        self.state.scm_icon.as_str(),
                        is_open,
                        theme.icon.sm,
                        IconColors { color, hover },
                    )),
                )
            })
            .children(self.plugin_chips(theme))
    }

    fn agent_updates(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let control = focus_control(chip("updates", theme), theme)
            .text_color(theme.accent)
            .child(icon("ArrowUp", false, theme.icon.sm, IconColors { color: theme.accent, hover: theme.fg }))
            .child(updates_count(&self.state).to_string());
        let label = updates_menu_title(self.locale(), self.state.app_update.is_some());
        let status = cx.entity();
        let trigger = menu_trigger(control, is_menu_open(&self.open, "updates"), label, move |window, cx| {
            status.update(cx, |bar, cx| bar.updates_menu(window, cx));
        });
        div().relative().child(trigger).children(menu_at(&self.open, "updates", Anchor::BottomRight))
    }
}

impl StatusBar {
    fn start_reload(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if matches!(self.reload_feedback, ReloadFeedback::Pending(_)) {
            return;
        }
        self.reload_timer = None;
        self.reload_feedback = ReloadFeedback::Pending(Instant::now());
        cx.notify();
        reload(&self.model, window, cx);
    }

    fn clear_reload(&mut self, cx: &mut Context<Self>) {
        self.reload_timer = None;
        self.reload_feedback = ReloadFeedback::Idle;
        cx.notify();
    }

    fn confirm_reload(&mut self, cx: &mut Context<Self>) {
        let ReloadFeedback::Pending(started) = self.reload_feedback else { return };
        let remaining = RELOAD_ROTATION.saturating_sub(started.elapsed());
        self.reload_timer = Some(cx.spawn(async move |bar, cx| {
            cx.background_executor().timer(remaining).await;
            let _ = bar.update(cx, |bar, cx| {
                bar.reload_feedback = ReloadFeedback::Confirmed;
                cx.notify();
            });
            cx.background_executor().timer(RELOAD_CONFIRMATION).await;
            let _ = bar.update(cx, |bar, cx| {
                bar.reload_feedback = ReloadFeedback::Idle;
                cx.notify();
            });
        }));
    }

    fn reload_control(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let action = pick(self.locale(), "Recarregar a interface", "Reload the interface");
        let (message, color) = match self.reload_feedback {
            ReloadFeedback::Idle => ("", theme.muted),
            ReloadFeedback::Pending(_) => (pick(self.locale(), "Recarregando…", "Reloading…"), theme.accent),
            ReloadFeedback::Confirmed => (pick(self.locale(), "Interface recarregada", "Interface reloaded"), theme.success),
        };
        let is_pending = matches!(self.reload_feedback, ReloadFeedback::Pending(_));
        let size = theme.control.xs.min(theme.status_bar_height);
        let button = focus_control(square_button("reload", size, false, theme), theme)
            .aria_label(action)
            .tooltip(tooltip(action))
            .when(!is_pending, |button| button.cursor_pointer().on_click(cx.listener(|bar, _, window, cx| bar.start_reload(window, cx))));
        let glyph = if self.reload_feedback == ReloadFeedback::Confirmed { "Check" } else { "RefreshCw" };
        let hover = if self.reload_feedback == ReloadFeedback::Idle { theme.fg } else { color };
        let icon = icon(glyph, false, theme.icon.sm, IconColors { color, hover });
        let button = if is_pending && !cx.reduce_motion() {
            button.child(icon.with_animation("reload-rotation", Animation::new(RELOAD_ROTATION).repeat(), |icon, phase| {
                icon.with_transformation(Transformation::rotate(radians(phase * std::f32::consts::TAU)))
            }))
        } else {
            button.child(icon)
        };
        div().flex().min_w(size).items_center().gap(px(4.))
            .when(!message.is_empty(), |control| control.child(
                div().id("reload-status").role(Role::Status).aria_label(message).truncate().text_color(color).child(message)
            ))
            .child(button.a11y_disabled(is_pending))
    }
}

impl Render for StatusBar {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let muted = theme.muted;
        div()
            .w_full()
            .h(theme.status_bar_height)
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(12.))
            .pl(px(12.))
            .pr(px(8.))
            .bg(theme.surface)
            .border_t_1()
            .border_color(theme.line_subtle)
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(muted)
            .child(self.agents_button(&theme))
            .when(self.state.queued > 0, |this| this.child(self.queued_indicator(&theme)))
            .when(!self.state.background.is_empty(), |this| this.child(self.background_sessions(&theme, cx)))
            .child(self.source_control_group(&theme))
            .child(div().flex_1())
            .when(updates_count(&self.state) > 0, |this| this.child(self.agent_updates(&theme, cx)))
            .child(self.reload_control(&theme, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::{app_update, updates_menu_title};
    use serde_json::json;

    #[test]
    fn the_app_update_is_read_only_when_the_snapshot_carries_one() {
        assert_eq!(app_update(&json!({ "appUpdate": null })), None);
        assert_eq!(app_update(&json!({})), None);
        assert_eq!(
            app_update(&json!({ "appUpdate": { "current": "0.1.0", "latest": "0.2.0", "url": "u" } })),
            Some(("0.1.0".into(), "0.2.0".into()))
        );
    }

    #[test]
    fn the_menu_title_stops_saying_agents_when_the_app_has_an_update() {
        assert_eq!(updates_menu_title("en", true), "Updates");
        assert_eq!(updates_menu_title("pt", true), "Atualizações");
        assert_eq!(updates_menu_title("en", false), "Agent updates");
    }
}
