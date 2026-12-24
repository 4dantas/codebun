use gpui_kit::component::WindowExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::component::notification::Notification;
use gpui_kit::*;

use crate::conversation::bars::{BarsView, BtwPanel};
use crate::conversation::chat::ChatView;
use crate::conversation::chat::PreviewState;
use crate::screens::conversation_side::ChatSide;
use crate::conversation::composer::Composer;
use crate::shell::dialogs::Dialogs;
use crate::conversation::header::AgentHeader;
use crate::design::measured::Measured;
use crate::host::model::{Model, ModelEvent};
use crate::screens::close_dialog;
use crate::shell::screen_requests::ScreenRequest;
use crate::screens::palette::{self, Palette};
use crate::screens::registered_views;
use crate::screens::welcome::{Step, Welcome, WelcomeEvent};
use crate::conversation::sessions::SessionsView;
use crate::shell::{self, StatusBar, TitleBarCallbacks, TitleBarView};
use crate::host::store::Ui;
use crate::design::theme::Theme;
use std::collections::HashMap;
use serde_json::{Value, json};

mod layout;
mod opening;
mod shortcuts;

use self::shortcuts::{Shortcut, ShortcutContext, shortcut};

use self::layout::{FittedHorizontalResize, PanelResize, PanelSizes, ResizablePanel, ResizeDrag, WorkbenchSizes};

const MIN_CONVERSATION_WIDTH: Pixels = px(480.);
const MIN_CONVERSATION_HEIGHT: Pixels = px(350.);
const MIN_STACKED_CHAT_ROWS: f32 = 6.;
const MAX_ACTIVITY_HEIGHT_FRACTION: f32 = 0.5;
const BASE_CONTROL_HEIGHT: Pixels = px(24.);
const ZOOM_WIDTH_ALLOWANCE: f32 = 10.;
const ZOOM_HEIGHT_ALLOWANCE: f32 = 4.;

struct ReloadFailure;

pub struct Root {
    title_bar: Entity<TitleBarView>,
    shown_feature_catalog_revision: u64,
    sessions: Entity<SessionsView>,
    header: Entity<AgentHeader>,
    chat: Entity<ChatView>,
    chat_side: Entity<ChatSide>,
    bars: Entity<BarsView>,
    side: Option<Entity<BtwPanel>>,
    composer: Entity<Composer>,
    bars_panel: Measured,
    composer_panel: Measured,
    status_bar: Entity<StatusBar>,
    model: Entity<Model>,
    ui: Ui,
    views: HashMap<String, AnyView>,
    screen_focus: FocusHandle,
    panels: HashMap<Option<String>, AnyView>,
    inspector: Option<AnyView>,
    palette: Option<AnyView>,
    file_menu: Option<crate::conversation::media::LinkMenu>,
    sizes: PanelSizes,
    active_resize: Option<PanelResize>,
    horizontal_resize: Option<FittedHorizontalResize>,
    should_show_onboarding: Option<bool>,
    welcome: Option<(Entity<Welcome>, Subscription)>,
    failure: Option<String>,
    _shortcut_subscription: Subscription,
    _theme_subscription: Subscription,
    _unsaved_subscription: Subscription,
    _dialogs: Entity<Dialogs>,
    _model_subscription: Subscription,
    _screen_requests: Subscription,
    _escape_subscription: Subscription,
    _layout_subscriptions: [Subscription; 4],
}

impl Root {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        sync_locale(model.read(cx).store.locale().to_owned(), cx);
        let bars = cx.new(|cx| BarsView::new(model.clone(), window, cx));
        let composer = bars.read(cx).composer.clone();
        let side = BtwPanel::mount(&model, window, cx);
        let _escape_subscription = Self::observe_escape(window, cx);
        let _shortcut_subscription = Self::intercept_shortcuts(window, cx);
        let _theme_subscription = cx.observe_global_in::<Theme>(window, |this, window, cx| this.apply_sidebar(window, cx));
        let _unsaved_subscription = Self::guard_unsaved_window_close(window, cx);
        let _model_subscription = cx.subscribe_in(&model, window, |this: &mut Self, model, event: &ModelEvent, window, cx| {
            this.on_model_event(model, event, window, cx)
        });
        let _screen_requests = cx.subscribe_in(&model, window, |this: &mut Self, model, request: &ScreenRequest, window, cx| match request {
            ScreenRequest::FileMenu(file) => {
                this.file_menu = Some(crate::conversation::media::LinkMenu::open(&model, file, |root: &mut Self| &mut root.file_menu, window, cx));
            }
            ScreenRequest::OpenDocument(document) => crate::screens::files::open_document(document.clone(), &model, cx),
            ScreenRequest::ManageSkills => crate::screens::extensions::show_skills(&model, cx),
            ScreenRequest::ManageServers => crate::screens::extensions::show_mcp_servers(&model, cx),
            ScreenRequest::ConfigureSpaceOrchestrator => crate::screens::orchestrator::show_space_availability(&model, cx),
            ScreenRequest::OpenWhiteboard => crate::screens::whiteboard::open_dock(&model, cx),
        });
        let _layout_subscriptions = [
            cx.observe(&bars, |this: &mut Self, _, _| this.bars_panel.reset()),
            cx.observe(&composer, |this: &mut Self, _, _| this.composer_panel.reset()),
            cx.observe_global::<PreviewState>(|_, cx| cx.notify()),
            cx.observe_window_bounds(window, |this, window, cx| this.follow_workbench_bounds(window, cx)),
        ];
        let title_bar = Self::mount_title_bar(&model, cx);
        let mut root = Self {
            bars_panel: Measured::new(bars.clone(), cx),
            composer_panel: Measured::new(composer.clone(), cx),
            _layout_subscriptions,
            side,
            title_bar,
            shown_feature_catalog_revision: model.read(cx).store.feature_catalog_revision,
            sessions: cx.new(|cx| SessionsView::new(model.clone(), window, cx)),
            header: cx.new(|cx| AgentHeader::new(model.clone(), crate::screens::insights::open, cx)),
            chat: cx.new(|cx| ChatView::new(model.clone(), window, cx)),
            chat_side: cx.new(|cx| ChatSide::new(model.clone(), composer.clone(), window, cx)),
            bars,
            composer,
            status_bar: cx.new(|cx| StatusBar::new(model.clone(), palette::open_branches, cx)),
            _dialogs: cx.new(|cx| Dialogs::new(model.clone(), window, cx)),
            ui: model.read(cx).store.ui.clone(),
            model,
            views: HashMap::new(),
            screen_focus: cx.focus_handle(),
            panels: HashMap::new(),
            inspector: None,
            palette: None,
            file_menu: None,
            sizes: PanelSizes::load(),
            active_resize: None,
            horizontal_resize: None,
            should_show_onboarding: None,
            welcome: None,
            failure: None,
            _shortcut_subscription,
            _theme_subscription,
            _unsaved_subscription,
            _model_subscription,
            _screen_requests,
            _escape_subscription,
        };
        crate::screens::terminal::mount(&root.model, window, cx);
        root.mount_shown_screens(window, cx);
        root.apply_sidebar(window, cx);
        root.apply_preview(cx);
        root.onboard(window, cx);
        if !root.model.read(cx).ready {
            root.title_bar.update(cx, |bar, cx| bar.set_bare(true, cx));
        }
        root
    }

    fn mount_title_bar(model: &Entity<Model>, cx: &mut Context<Self>) -> Entity<TitleBarView> {
        let views = registered_views(&model.read(cx).store);
        let callbacks = TitleBarCallbacks {
            pick_file: |model, window, cx| crate::screens::files::pick_and_open(model, window, cx).detach(),
            open_recent: palette::open_recent,
            open_files: palette::open_files,
            request_close: close_dialog::request_close,
            open_remote: crate::screens::settings::open_remote,
            read_theme_toggle: palette::theme_toggle,
        };
        cx.new(|cx| TitleBarView::new(model.clone(), views, callbacks, cx))
    }

    fn refresh_title_bar(&mut self, model: &Entity<Model>, cx: &mut Context<Self>) {
        let store = &model.read(cx).store;
        let changed_views = (store.feature_catalog_revision != self.shown_feature_catalog_revision).then(|| registered_views(store));
        self.shown_feature_catalog_revision = store.feature_catalog_revision;
        self.title_bar.update(cx, |bar, cx| bar.follow_snapshot(changed_views, cx));
    }

    fn guard_unsaved_window_close(window: &mut Window, cx: &mut Context<Self>) -> Subscription {
        let subscription = cx.observe_global::<close_dialog::Participant>(|this: &mut Self, cx| {
            let count = close_dialog::pending(cx).len();
            this.model.read(cx).call("setUnsavedFileCount", json!({ "count": count }), cx).detach();
        });
        window.on_window_should_close(cx, |window, cx| {
            let can_close = close_dialog::pending(cx).is_empty();
            if !can_close {
                close_dialog::ask(window, cx);
            }
            can_close
        });
        subscription
    }

    fn observe_escape(window: &mut Window, cx: &mut Context<Self>) -> Subscription {
        let window_id = window.window_handle().window_id();
        cx.observe_keystrokes(move |this: &mut Self, event, window, cx| {
            if event.keystroke.key != "escape" || event.keystroke.modifiers.modified()
                || event.action.is_some() || window.window_handle().window_id() != window_id
                || window.default_prevented() || window.has_active_dialog(cx)
            {
                return;
            }
            if this.ui.view != "agent" || this.ui.palette || this.welcome.is_some() || this.failure.is_some() {
                return;
            }
            if window.focused(cx).is_none() || event.context_stack.iter().any(|context| context.contains("AgentColumn")) {
                this.bars.update(cx, |bars, cx| bars.escape(window, cx));
            }
        })
    }

    fn intercept_shortcuts(window: &mut Window, cx: &mut Context<Self>) -> Subscription {
        let window_id = window.window_handle().window_id();
        let weak_root = cx.entity().downgrade();
        cx.intercept_keystrokes(move |event, window, cx| {
            if window.window_handle().window_id() != window_id {
                return;
            }
            let _ = weak_root.update(cx, |this, cx| {
                if this.handle_keystroke(&event.keystroke, window, cx) {
                    cx.stop_propagation();
                }
            });
        })
    }

    fn follow_snapshot(&mut self, model: &Entity<Model>, ui_changed: bool, window: &mut Window, cx: &mut Context<Self>) {
        sync_locale(model.read(cx).store.locale().to_owned(), cx);
        self.refresh_title_bar(model, cx);
        if ui_changed {
            self.follow_ui(window, cx);
            cx.notify();
        }
        if self.failure.take().is_some() {
            let bare = self.welcome.is_some();
            self.title_bar.update(cx, |bar, cx| bar.set_bare(bare, cx));
            cx.notify();
        }
        self.onboard(window, cx);
        let side_id = model.read(cx).store.snapshot.pointer("/sideConversation/id").and_then(|id| id.as_str());
        if side_id != self.side.as_ref().map(|panel| panel.read(cx).id.as_str()) {
            self.side = BtwPanel::mount(&model, window, cx);
            if self.side.is_none() {
                self.composer.update(cx, |composer, cx| composer.focus(window, cx));
            }
            cx.notify();
        }
    }

    fn on_model_event(&mut self, model: &Entity<Model>, event: &ModelEvent, window: &mut Window, cx: &mut Context<Self>) {
        match event {
            ModelEvent::Changed(changed) if changed.ui && !changed.snapshot => {
                self.follow_ui(window, cx);
                cx.notify();
            }
            ModelEvent::Changed(changed) if changed.snapshot => self.follow_snapshot(model, changed.ui, window, cx),
            ModelEvent::Window(action) => match action.as_str() {
                "minimize" => window.minimize_window(),
                "maximize" => window.zoom_window(),
                "close" => window.remove_window(),
                other => eprintln!("codebun-ui: unknown window action {other}"),
            },
            ModelEvent::Other(name, _) if name == "closeRequested" => close_dialog::request_close(window, cx),
            ModelEvent::Other(name, _) if name == "$ready" => {
                window.remove_notification::<ReloadFailure>(cx);
                self.offer_opening_count(window, cx);
                if self.failure.is_none() && self.welcome.is_none() {
                    self.title_bar.update(cx, |bar, cx| bar.set_bare(false, cx));
                }
                cx.notify();
                let count = close_dialog::pending(cx).len();
                if count > 0 {
                    model.read(cx).call("setUnsavedFileCount", json!({ "count": count }), cx).detach();
                }
            }
            ModelEvent::Other(name, payload) if name == "$readyFailed" => {
                if model.read(cx).ready {
                    let title = crate::design::i18n::pick(model.read(cx).store.locale(), "Falha ao recarregar a interface", "Could not reload the interface");
                    let detail = payload.as_str().unwrap_or_default().to_owned();
                    window.push_notification(Notification::error(detail).title(title).id::<ReloadFailure>(), cx);
                    return;
                }
                self.failure = Some(payload.as_str().unwrap_or_default().to_owned());
                self.title_bar.update(cx, |bar, cx| bar.set_bare(true, cx));
                cx.notify();
            }
            ModelEvent::Other(name, payload) if name == "modal" => match payload["kind"].as_str() {
                Some("usage") => shell::navigate(model, "usage", cx),
                Some("orchestrator" | "work") => shell::open_agent(model, None, cx),
                Some("file") if payload["path"].is_string() => shell::navigate(model, "files", cx),
                _ => {}
            },
            ModelEvent::Other(name, payload) if name == "navigate" => match payload["view"].as_str() {
                Some("task") => shell::open_agent(model, payload["id"].as_str().map(str::to_owned), cx),
                _ => shell::navigate(model, "files", cx),
            },
            ModelEvent::Other(name, payload) if name == "toast" => {
                let text = payload.get("text").and_then(|value| value.as_str()).unwrap_or_default().to_owned();
                let note = match payload.get("kind").and_then(|value| value.as_str()) {
                    Some("error") => Notification::error(text),
                    _ => Notification::info(text),
                };
                window.push_notification(note, cx);
            }
            _ => {}
        }
    }

    fn apply_preview(&mut self, cx: &mut Context<Self>) {
        let width = self.sizes.preview;
        self.chat_side.update(cx, |side, cx| {
            if side.width != width {
                side.width = width;
                cx.notify();
            }
        });
    }

    fn apply_sidebar(&self, window: &Window, cx: &mut Context<Self>) {
        let width = self.fit_workbench(window, cx).sidebar;
        if Theme::global(cx).sidebar_width != width {
            cx.global_mut::<Theme>().sidebar_width = width;
            cx.refresh_windows();
        }
    }

    fn follow_workbench_bounds(&mut self, window: &Window, cx: &mut Context<Self>) {
        let (available, _) = self.workbench_space(window, cx);
        self.horizontal_resize = self.horizontal_resize.filter(|resize| resize.is_at_width(available.width));
        self.apply_sidebar(window, cx);
    }

    fn follow_ui(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let previous = std::mem::replace(&mut self.ui, self.model.read(cx).store.ui.clone());
        self.horizontal_resize = self.horizontal_resize.and_then(|resize| resize.keep_for_visibility(&previous, &self.ui));
        let changed_view = previous.view != self.ui.view;
        let left_terminal = previous.panel
            && !self.ui.panel
            && self.ui.view == "agent"
            && window.context_stack().iter().any(|context| context.contains("Terminal"));
        self.mount_shown_screens(window, cx);
        self.apply_sidebar(window, cx);
        if (changed_view || left_terminal) && !self.ui.palette && !window.has_active_dialog(cx) {
            if self.ui.view == "agent" {
                self.composer.update(cx, |composer, cx| composer.focus(window, cx));
            } else {
                self.screen_focus.focus(window, cx);
            }
        }
    }

    fn onboard(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let model = self.model.read(cx);
        let welcome = model.store.snapshot["welcome"] == true;
        let connected = crate::screens::welcome::connected(&model.store.snapshot);
        if !model.ready {
            return;
        }
        let starts_in_sessions = crate::host::store::is_machine_session(&model.store.snapshot);
        let should_show_onboarding = *self.should_show_onboarding.get_or_insert(welcome || (starts_in_sessions && !connected));
        let step = should_show_onboarding.then(|| crate::screens::welcome::step(welcome, connected)).flatten();
        match step {
            None => self.leave_welcome(cx),
            Some(step) => match &self.welcome {
                Some((view, _)) => view.update(cx, |view, cx| {
                    if view.step != step {
                        view.step = step;
                        cx.notify();
                    }
                }),
                None => self.enter_welcome(step, window, cx),
            },
        }
    }

    fn enter_welcome(&mut self, step: Step, window: &mut Window, cx: &mut Context<Self>) {
        let model = self.model.clone();
        let view = cx.new(|cx| Welcome::new(model, step, cx));
        let events = cx.subscribe_in(&view, window, |this, _, event: &WelcomeEvent, _, cx| {
            let WelcomeEvent::Done(extensions) = event;
            this.leave_welcome(cx);
            if *extensions {
                shell::navigate(&this.model, "plugins", cx);
            }
        });
        self.welcome = Some((view, events));
        self.title_bar.update(cx, |bar, cx| bar.set_bare(true, cx));
        cx.notify();
    }

    fn leave_welcome(&mut self, cx: &mut Context<Self>) {
        if self.should_show_onboarding == Some(true) {
            self.should_show_onboarding = Some(false);
        }
        if self.welcome.take().is_some() {
            self.title_bar.update(cx, |bar, cx| bar.set_bare(false, cx));
            cx.notify();
        }
    }

    fn handle_keystroke(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let contexts = window.context_stack();
        let has_context = |name: &str| contexts.iter().any(|context| context.contains(name));
        let shortcut_context = ShortcutContext {
            terminal: has_context("Terminal"),
            composer: has_context("AgentColumn") && has_context("Input"),
            editor: has_context("Editor")
                || self.ui.view == "agent" && cx.try_global::<crate::conversation::agent::search::Open>().is_some_and(|open| open.0),
            workbench: self.is_workbench_visible(cx),
            dialog: window.has_active_dialog(cx),
            whiteboard: has_context("Whiteboard"),
            files: has_context("Files"),
            chat: self.ui.view == "agent",
            session_row_focused: self.ui.view == "agent" && self.sessions.read(cx).has_focused_session_row(window),
        };
        let model = self.model.clone();
        let Some(action) = shortcut(&keystroke.key, &keystroke.modifiers, shortcut_context, self.title_bar.read(cx).view_items()) else {
            return false;
        };
        self.run_shortcut(&action, &model, window, cx);
        if !matches!(action, Shortcut::Palette | Shortcut::Search | Shortcut::Symbols) {
            model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = false));
        }
        true
    }

    fn run_shortcut(&self, action: &Shortcut, model: &Entity<Model>, window: &mut Window, cx: &mut Context<Self>) {
        match action {
            Shortcut::Palette => match self.palette.clone().and_then(|view| view.downcast::<Palette>().ok()) {
                Some(palette) if self.ui.palette => palette.update(cx, |palette, cx| palette.close(window, cx)),
                _ => model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true)),
            },
            Shortcut::Search => crate::screens::palette::open_files(model, cx),
            Shortcut::Symbols => crate::screens::palette::open_symbols(model, cx),
            Shortcut::Sidebar => shell::toggle_sidebar(model, cx),
            Shortcut::Panel => shell::toggle_panel(model, cx),
            Shortcut::OpenFile => crate::screens::files::pick_and_open(model, window, cx).detach(),
            Shortcut::OpenFolder => shell::run_command(model, "workspacePick", Value::Null, window, cx),
            Shortcut::NewWindow => shell::run_command(model, "windowNew", Value::Null, window, cx),
            Shortcut::View(view) => shell::navigate(model, view, cx),
            Shortcut::Agent => shell::open_agent(model, None, cx),
            Shortcut::Inspector => shell::toggle_inspector(model, cx),
            Shortcut::Space(number) => self.sessions.update(cx, |sessions, cx| sessions.select_space(*number, window, cx)),
            Shortcut::WorkspaceMenu if self.welcome.is_some() || self.failure.is_some() => {}
            Shortcut::WorkspaceMenu => {
                if self.ui.view != "agent" || !self.ui.sidebar {
                    shell::toggle_sidebar(model, cx);
                }
                self.sessions.update(cx, |sessions, cx| sessions.toggle_workspace_menu(window, cx));
            }
            Shortcut::Zoom(step) => crate::screens::settings::zoom(model, *step, cx),
            Shortcut::Session(step) => self.sessions.update(cx, |sessions, cx| sessions.step_session(*step, window, cx)),
            Shortcut::RenameSession => self.sessions.update(cx, |sessions, cx| sessions.rename_focused_session(window, cx)),
        }
    }
}

impl Root {
    fn mount_shown_screens(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ui = &self.ui;
        if ui.view != "agent" && !self.views.contains_key(&ui.view) {
            let view = crate::screens::view(&ui.view, self.model.clone(), window, cx);
            self.views.insert(ui.view.clone(), view);
        }
        if ui.panel && !self.panels.contains_key(&ui.panel_tab) {
            let view = crate::screens::panel(ui.panel_tab.as_deref(), self.model.clone(), window, cx);
            self.panels.insert(ui.panel_tab.clone(), view);
        }
        if ui.inspector && self.inspector.is_none() {
            self.inspector = Some(crate::screens::inspector::view(self.model.clone(), window, cx));
        }
        if !ui.palette {
            self.palette = None;
        } else if self.palette.is_none() {
            self.palette = Some(crate::screens::palette::view(self.model.clone(), window, cx));
        }
    }
}

fn sync_locale(locale: String, cx: &mut App) {
    let component_locale = if locale == "pt" { "pt-BR" } else { locale.as_str() };
    if *gpui_kit::component::locale() != *component_locale {
        gpui_kit::component::set_locale(component_locale);
        cx.refresh_windows();
    }
    cx.default_global::<close_dialog::Locale>().0 = locale;
}

impl Root {
    fn is_workbench_visible(&self, cx: &App) -> bool {
        self.model.read(cx).ready && self.welcome.is_none() && self.failure.is_none()
    }

    fn chat_column(&self, has_stacked_preview: bool, cx: &App) -> impl IntoElement + use<> {
        let theme = Theme::global(cx);
        let cached_style = StyleRefinement::default;
        let (header, chat, bars, composer) =
            (self.header.clone(), self.chat.clone(), self.bars_panel.element(), self.composer_panel.element());
        let call = self.chat.read(cx).call.clone();
        let background = self.chat.read(cx).background.clone();
        let minimum_reading_width = theme.read_width;
        let header_height = theme.control.lg;
        let composer_view = self.composer.clone();
        container_query(move |bounds, window, cx| {
            Composer::fit_to_chat(&composer_view, bounds.height - header_height, cx);
            let read_width = Theme::read_width_for(minimum_reading_width, bounds.width);
            let reading_column = || div()
                .w(bounds.width.min(read_width))
                .ml(crate::conversation::chat::reading_margin(bounds.width, read_width, window));
            div()
                .size_full()
                .flex()
                .flex_col()
                .key_context("AgentColumn")
                .child(header.cached(cached_style().w_full().h(header_height).flex_shrink_0()))
                .child(reading_column().flex_shrink_0().child(call))
                .child(
                    div().flex_1().min_h_0().flex().flex_col()
                        .child(div().w_full().flex_1().min_h_0().child(chat))
                        .child(reading_column().id("conversation-activity")
                            .max_h(relative(MAX_ACTIVITY_HEIGHT_FRACTION))
                            .overflow_y_scroll().child(background).child(bars)),
                )
                .child(reading_column().flex_shrink_0().child(composer))
        })
        .flex_1()
        .min_w_0()
        .min_h_0()
        .when(has_stacked_preview, |column| {
            column.flex_basis(MIN_CONVERSATION_HEIGHT).min_h(header_height * MIN_STACKED_CHAT_ROWS)
        })
    }

    fn has_stacked_preview(&self, is_wide_layout: bool, cx: &App) -> bool {
        self.ui.view == "agent" && self.side.is_none() && !is_wide_layout
            && cx.try_global::<PreviewState>().is_some_and(|preview| preview.open && !preview.maximized)
    }

    fn main_column(&self, is_wide_layout: bool, panel_height: Pixels, preview_width: Pixels, cx: &mut Context<Self>) -> Div {
        let is_agent_view = self.ui.view == "agent";
        let screen = (!is_agent_view).then(|| self.views.get(&self.ui.view).cloned()).flatten();
        let panel = (panel_height > px(0.)).then(|| self.panels.get(&self.ui.panel_tab).cloned()).flatten();
        let panel_resizer = panel.is_some().then(|| self.resizer(ResizablePanel::Panel, panel_height, cx));
        let preview = cx.try_global::<PreviewState>().copied().unwrap_or_default();
        let is_preview_maximized = preview.open && preview.maximized;
        let preview_resizer = (is_agent_view && is_wide_layout && preview.open && !is_preview_maximized).then(|| self.resizer(ResizablePanel::Preview, preview_width, cx));
        let chat_column = (!is_preview_maximized).then(|| self.chat_column(self.has_stacked_preview(is_wide_layout, cx), cx));
        let theme = Theme::global(cx);
        div()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .flex()
            .flex_col()
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .min_h_0()
                    .flex()
                    .map(|main| match screen {
                        Some(screen) => main.child(
                            div().size_full().track_focus(&self.screen_focus).tab_group().child(screen),
                        ),
                        None => main
                            .when(!is_wide_layout, |el| el.flex_col_reverse())
                            .children(chat_column)
                            .children(preview_resizer)
                            .child(self.chat_side.clone())
                            .children(self.side.clone()),
                    }),
            )
            .when_some(panel, |column, panel| {
                column.children(panel_resizer).child(
                    div()
                        .h(panel_height)
                        .flex_shrink_0()
                        .bg(theme.surface)
                        .child(panel),
                )
            })
    }

    fn workbench(&self, is_wide_layout: bool, window: &Window, cx: &mut Context<Self>) -> Div {
        let cached_style = StyleRefinement::default;
        let WorkbenchSizes { sidebar, inspector: inspector_width, panel } = self.fit_workbench(window, cx);
        let inspector = (inspector_width > px(0.)).then(|| self.inspector.clone()).flatten();
        let sidebar_resizer = (sidebar > px(0.)).then(|| self.resizer(ResizablePanel::Sidebar, sidebar, cx));
        let inspector_resizer = inspector.is_some().then(|| self.resizer(ResizablePanel::Inspector, inspector_width, cx));
        let tiling = match window.window_decorations() {
            Decorations::Client { tiling } => Some(tiling),
            Decorations::Server => None,
        };
        let preview_width = self.chat_side.read(cx).panel_width(window, cx);
        let main_column = self.main_column(is_wide_layout, panel, preview_width, cx);
        let theme = Theme::global(cx);
        div()
            .flex_1()
            .min_h_0()
            .flex()
            .when_some(tiling, |row, tiling| {
                row.when(!tiling.left, |row| row.ml(px(-1.)))
                    .when(!tiling.right, |row| row.mr(px(-1.)))
            })
            .when_some(sidebar_resizer, |row, resizer| {
                row.child(self.sessions.clone().cached(cached_style().w(sidebar).h_full().flex_shrink_0()))
                    .child(resizer)
            })
            .child(main_column)
            .when_some(inspector, |row, inspector| {
                row.children(inspector_resizer).child(
                    div()
                        .w(inspector_width)
                        .h_full()
                        .flex_shrink_0()
                        .bg(theme.surface)
                        .child(inspector),
                )
            })
    }

    fn fit_workbench(&self, window: &Window, cx: &App) -> WorkbenchSizes {
        let (available, mut minimum) = self.workbench_space(window, cx);
        if self.has_stacked_preview(BtwPanel::wide(window, Theme::global(cx)), cx) {
            minimum.height = layout::minimum_stacked_height(available.height, minimum.height);
        }
        self.sizes.fit_workbench(available, minimum, &self.ui, self.horizontal_resize)
    }

    fn workbench_space(&self, window: &Window, cx: &App) -> (Size<Pixels>, Size<Pixels>) {
        let theme = Theme::global(cx);
        let additional_control_height = (theme.control.xs - BASE_CONTROL_HEIGHT).max(px(0.));
        let minimum = size(
            MIN_CONVERSATION_WIDTH + additional_control_height * ZOOM_WIDTH_ALLOWANCE,
            MIN_CONVERSATION_HEIGHT + additional_control_height * ZOOM_HEIGHT_ALLOWANCE,
        );
        let inset = window.client_inset().unwrap_or_default() * 2.;
        let viewport = window.viewport_size();
        let available = size(viewport.width - inset, viewport.height - inset - theme.title_bar_height - theme.status_bar_height);
        (available, minimum)
    }
}

fn show_focus_ring_for_keyboard_only(window: &Window, cx: &mut App) {
    let uses_keyboard = window.last_input_was_keyboard();
    if gpui_kit::component::Theme::global(cx).focus_ring != uses_keyboard {
        gpui_kit::component::Theme::global_mut(cx).focus_ring = uses_keyboard;
    }
}

impl Render for Root {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        show_focus_ring_for_keyboard_only(window, cx);
        let theme = Theme::global(cx);
        let cached_style = StyleRefinement::default;
        let is_wide_layout = BtwPanel::wide(window, theme);
        let palette = self.ui.palette.then(|| self.palette.clone()).flatten();
        let welcome = self.welcome.as_ref().map(|(view, _)| view.clone());
        let failure = self.failure.clone().map(|error| {
            let model = self.model.clone();
            let locale = self.model.read(cx).store.locale().to_owned();
            crate::screens::failure::view(&error, &locale, move |window, cx| shell::reload(&model, window, cx), cx)
        });
        let is_workbench_visible = self.is_workbench_visible(cx);
        let body = is_workbench_visible.then(|| self.workbench(is_wide_layout, window, cx));
        let theme = Theme::global(cx);
        div()
            .size_full()
            .relative()
            .flex()
            .flex_col()
            .bg(theme.app)
            .text_color(theme.fg)
            .font(theme.prose_font())
            .on_modifiers_changed(cx.listener(|this, event: &ModifiersChangedEvent, _, cx| {
                this.sessions.update(cx, |sessions, cx| sessions.follow_control_key(event.modifiers.control, cx));
            }))
            .child(self.title_bar.clone().cached(cached_style().w_full().h(theme.title_bar_height).flex_shrink_0()))
            .on_drag_move::<ResizeDrag>(cx.listener(|this, event: &DragMoveEvent<ResizeDrag>, window, cx| {
                this.drag(event.event.position, window, cx)
            }))
            .on_mouse_up(
                MouseButton::Left,
                cx.listener(|this, _, _, _| {
                    if this.active_resize.take().is_some() {
                        this.sizes.store();
                    }
                }),
            )
            .children(welcome.map(|view| div().flex_1().min_h_0().child(view)))
            .children(failure.map(|view| div().flex_1().min_h_0().child(view)))
            .children(body)
            .when(is_workbench_visible, |window_column| {
                window_column.child(self.status_bar.clone().cached(cached_style().w_full().h(theme.status_bar_height).flex_shrink_0()))
            })
            .children(self.file_menu.as_ref().map(|menu| menu.element()))
            .children(palette.filter(|_| is_workbench_visible).map(|palette| deferred(div().absolute().size_full().child(palette)).with_priority(1)))
    }
}

#[cfg(test)]
mod tests {
    use super::{ShortcutContext, Shortcut, ResizablePanel, PanelSizes, shortcut};
    use crate::host::store::Store;
    use crate::screens::registered_views;
    use gpui_kit::Keystroke;
    use serde_json::json;

    fn press(keys: &'static str, shortcut_context: ShortcutContext) -> Option<Shortcut> {
        let stroke = Keystroke::parse(keys).unwrap();
        shortcut(&stroke.key, &stroke.modifiers, shortcut_context, &registered_views(&Store::default()))
    }

    #[test]
    fn a_manifest_needs_a_registered_screen_to_expose_a_view_shortcut() {
        let mut store = Store::default();
        store.ready(json!({"snapshot": {"featureManifests": [
            {"id": "custom", "name": {"en": "Custom"}, "icon": "Zap", "view": {"shortcut": "F9"}},
            {"id": "hello", "name": {"en": "Hello"}, "icon": "Zap", "view": {"shortcut": "F11"}}
        ]}})).unwrap();
        let views = registered_views(&store);
        let context = ShortcutContext { workbench: true, ..Default::default() };
        let press = |key| shortcut(key, &Default::default(), context, &views);
        assert_eq!(press("f9"), None);
        assert_eq!(press("f11"), Some(Shortcut::View("hello".into())));
    }

    #[test]
    fn keys_open_the_views_and_actions_of_the_app() {
        let shortcut_context = ShortcutContext { workbench: true, ..ShortcutContext::default() };
        for (keys, expected) in [
            ("ctrl-k", Shortcut::Palette),
            ("f10", Shortcut::Palette),
            ("ctrl-p", Shortcut::Search),
            ("ctrl-t", Shortcut::Symbols),
            ("ctrl-b", Shortcut::Sidebar),
            ("ctrl-`", Shortcut::Panel),
            ("ctrl-'", Shortcut::Panel),
            ("ctrl-o", Shortcut::OpenFile),
            ("ctrl-shift-o", Shortcut::OpenFolder),
            ("ctrl-shift-n", Shortcut::NewWindow),
            ("ctrl-,", Shortcut::View("settings".into())),
            ("ctrl-shift-x", Shortcut::View("plugins".into())),
            ("f2", Shortcut::WorkspaceMenu),
            ("f3", Shortcut::View("sessions".into())),
            ("f4", Shortcut::Agent),
            ("f5", Shortcut::Inspector),
            ("f6", Shortcut::View("usage".into())),
            ("f7", Shortcut::View("agent".into())),
            ("f8", Shortcut::View("files".into())),
        ] {
            assert_eq!(press(keys, shortcut_context), Some(expected), "{keys}");
        }
        for keys in ["k", "ctrl-x", "shift-f10", "f9", "f", "escape"] {
            assert_eq!(press(keys, shortcut_context), None, "{keys}");
        }
    }

    #[test]
    fn terminals_composers_dialogs_and_the_welcome_keep_their_keys() {
        let shortcut_context = ShortcutContext { workbench: true, ..ShortcutContext::default() };
        let terminal = ShortcutContext { terminal: true, ..shortcut_context };
        assert_eq!(press("ctrl-k", terminal), None);
        assert_eq!(press("ctrl-`", terminal), Some(Shortcut::Panel));
        assert_eq!(press("ctrl-'", terminal), Some(Shortcut::Panel));
        assert_eq!(press("ctrl-o", ShortcutContext { composer: true, ..shortcut_context }), None);
        assert_eq!(press("f3", ShortcutContext { editor: true, ..shortcut_context }), None);
        assert_eq!(press("f2", ShortcutContext { editor: true, ..shortcut_context }), None);
        let dialog = ShortcutContext { dialog: true, ..shortcut_context };
        assert_eq!(press("f5", dialog), None);
        assert_eq!(press("ctrl-k", dialog), None);
        assert_eq!(press("f10", dialog), None);
        let welcome = ShortcutContext::default();
        assert_eq!(press("ctrl-k", welcome), None);
        assert_eq!(press("f6", welcome), None);
        assert_eq!(press("ctrl-shift-o", welcome), Some(Shortcut::OpenFolder));
    }

    #[test]
    fn zoom_keys_work_everywhere_except_the_whiteboard() {
        use crate::screens::settings::ZoomStep;
        let workbench = ShortcutContext { workbench: true, ..ShortcutContext::default() };
        for (keys, step) in [("ctrl-=", ZoomStep::In), ("ctrl-shift-=", ZoomStep::In), ("ctrl-+", ZoomStep::In), ("ctrl--", ZoomStep::Out), ("ctrl-0", ZoomStep::Reset)] {
            for context in [workbench, ShortcutContext { terminal: true, ..workbench }, ShortcutContext { dialog: true, ..workbench }, ShortcutContext::default()] {
                assert_eq!(press(keys, context), Some(Shortcut::Zoom(step)), "{keys}");
            }
        }
        assert_eq!(press("ctrl-=", ShortcutContext { whiteboard: true, ..workbench }), None);
        assert_eq!(press("=", workbench), None);
    }

    #[test]
    fn the_files_forward_keys_are_not_taken_by_zoom() {
        use crate::screens::settings::ZoomStep;
        let files = ShortcutContext { workbench: true, files: true, ..ShortcutContext::default() };
        assert_eq!(press("ctrl-shift--", files), None);
        assert_eq!(press("ctrl-_", files), None);
        assert_eq!(press("ctrl--", files), Some(Shortcut::Zoom(ZoomStep::Out)));
        assert_eq!(press("ctrl-=", files), Some(Shortcut::Zoom(ZoomStep::In)));
        let elsewhere = ShortcutContext { workbench: true, ..ShortcutContext::default() };
        assert_eq!(press("ctrl-shift--", elsewhere), Some(Shortcut::Zoom(ZoomStep::Out)));
    }

    #[test]
    fn session_keys_work_only_with_the_chat_visible_and_keep_zoom_and_the_editor_free() {
        use crate::conversation::sessions::SessionStep;
        let chat = ShortcutContext { workbench: true, chat: true, ..ShortcutContext::default() };
        for (keys, step) in [
            ("ctrl-1", SessionStep::Jump(1)),
            ("ctrl-9", SessionStep::Jump(9)),
            ("ctrl-shift-[", SessionStep::Previous),
            ("ctrl-shift-{", SessionStep::Previous),
            ("ctrl-{", SessionStep::Previous),
            ("ctrl-shift-]", SessionStep::Next),
            ("ctrl-shift-}", SessionStep::Next),
            ("ctrl-}", SessionStep::Next),
        ] {
            assert_eq!(press(keys, chat), Some(Shortcut::Session(step)), "{keys}");
        }
        for keys in ["ctrl-0", "ctrl-alt-1", "ctrl-shift-1", "1", "ctrl-["] {
            assert!(!matches!(press(keys, chat), Some(Shortcut::Session(_))), "{keys}");
        }
        assert_eq!(press("ctrl-0", chat), Some(Shortcut::Zoom(crate::screens::settings::ZoomStep::Reset)));
        assert_eq!(press("ctrl-1", ShortcutContext { chat: false, ..chat }), None);
        assert_eq!(press("ctrl-1", ShortcutContext { terminal: true, ..chat }), None);
        assert_eq!(press("ctrl-1", ShortcutContext { dialog: true, ..chat }), None);
    }

    #[test]
    fn space_shortcuts_leave_terminals_and_dialogs_alone() {
        let workbench = ShortcutContext { workbench: true, ..Default::default() };
        assert_eq!(press("ctrl-alt-1", workbench), Some(Shortcut::Space(1)));
        assert_eq!(press("ctrl-alt-0", workbench), Some(Shortcut::Space(0)));
        assert_eq!(press("ctrl-alt-1", ShortcutContext { terminal: true, ..workbench }), None);
        assert_eq!(press("ctrl-alt-1", ShortcutContext { dialog: true, ..workbench }), None);
    }

    #[test]
    fn f2_renames_when_a_session_row_has_focus_and_opens_the_workspace_menu_otherwise() {
        let workbench = ShortcutContext { workbench: true, chat: true, ..ShortcutContext::default() };
        assert_eq!(press("f2", workbench), Some(Shortcut::WorkspaceMenu));
        assert_eq!(press("f2", ShortcutContext { session_row_focused: true, ..workbench }), Some(Shortcut::RenameSession));
    }

    fn with_root(test: impl FnOnce(&gpui_kit::Entity<super::Root>, &mut gpui_kit::Window, &mut gpui_kit::App) + 'static) {
        use crate::design::theme::Theme;
        use crate::host::{bridge::Bridge, model::Model};
        use gpui_kit::*;
        use std::time::Duration;

        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(serde_json::Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let (handle, root) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| super::Root::new(model, window, cx))
            }).unwrap();
            handle.update(cx, |_, window, cx| test(&root, window, cx)).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }

    #[test]
    fn switching_projects_keeps_existing_login_terminals_in_the_background() {
        check_panel_after_project_switch(None, "login");
    }

    #[test]
    fn toggling_the_panel_after_switching_projects_opens_the_terminal() {
        check_panel_after_project_switch(Some("commands"), "shell");
    }

    fn check_panel_after_project_switch(initial_tab: Option<&'static str>, terminal_kind: &'static str) {
        use crate::host::model::ModelEvent;

        with_root(move |root, window, cx| {
            let model = root.read(cx).model.clone();
            model.update(cx, |model, cx| {
                model.store.ready(json!({"snapshot":{
                    "conversation":{"id":"first","workspace":{"id":"project-a"}},
                    "terminals":[{"id":"shell","kind":"shell"}]
                }})).unwrap();
                model.ready = true;
                model.set_ui(cx, |ui| {
                    ui.panel = true;
                    ui.panel_tab = initial_tab.map(str::to_owned);
                });
            });
            let root = root.clone();
            window.defer(cx, move |window, cx| {
                assert!(root.read(cx).ui.panel);
                assert_eq!(root.read(cx).ui.panel_tab.as_deref(), initial_tab);
                model.update(cx, |model, cx| {
                    let changed = model.store.event("snapshot", json!({
                        "conversation":{"id":"second","workspace":{"id":"project-b"}},
                        "terminals":[{"id":"terminal-b","kind":terminal_kind}]
                    })).unwrap();
                    cx.emit(ModelEvent::Changed(changed));
                });
                window.defer(cx, move |window, cx| {
                    assert!(!model.read(cx).store.ui.panel);
                    assert!(!root.read(cx).ui.panel);
                    crate::shell::toggle_panel(&model, cx);
                    window.defer(cx, move |_, cx| {
                        assert!(root.read(cx).ui.panel);
                        assert_eq!(root.read(cx).ui.panel_tab, None);
                    });
                });
            });
        });
    }

    #[test]
    fn symbols_shortcut_keeps_the_palette_open() {
        with_root(|root, window, cx| {
            let model = root.read(cx).model.clone();
            assert!(!root.read(cx).is_workbench_visible(cx));
            window.dispatch_keystroke(Keystroke::parse("ctrl-t").unwrap(), cx);
            assert!(!model.read(cx).store.ui.palette);
            model.update(cx, |model, _| model.ready = true);
            assert!(root.read(cx).is_workbench_visible(cx));
            window.dispatch_keystroke(Keystroke::parse("ctrl-t").unwrap(), cx);
            assert!(model.read(cx).store.ui.palette);
        });
    }

    #[test]
    fn a_view_shortcut_moves_tab_focus_into_the_destination_screen() {
        with_root(|root, window, cx| {
            let model = root.read(cx).model.clone();
            model.update(cx, |model, cx| {
                model.ready = true;
                cx.emit(crate::host::model::ModelEvent::Other("$ready".into(), serde_json::Value::Null));
            });
            window.dispatch_keystroke(Keystroke::parse("f6").unwrap(), cx);
            let root = root.clone();
            window.defer(cx, move |window, cx| {
                assert_eq!(root.read(cx).ui.view, "usage");
                let screen_focus = root.read(cx).screen_focus.clone();
                assert!(screen_focus.is_focused(window));
                window.draw(cx).clear(cx);
                window.dispatch_keystroke(Keystroke::parse("tab").unwrap(), cx);
                assert!(screen_focus.contains_focused(window, cx));
                assert!(!screen_focus.is_focused(window));
            });
        });
    }

    #[test]
    fn panels_stay_within_the_sizes_of_the_page() {
        let mut sizes = PanelSizes::default();
        for (side, low, high) in
            [(ResizablePanel::Sidebar, 210., 380.), (ResizablePanel::Inspector, 300., 760.), (ResizablePanel::Panel, 120., 640.), (ResizablePanel::Preview, 320., 1600.)]
        {
            sizes.set(side, 0.);
            assert_eq!(sizes.get(side), low);
            sizes.set(side, 5000.);
            assert_eq!(sizes.get(side), high);
        }
    }
}
