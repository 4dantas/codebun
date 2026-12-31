mod shortcuts_handler;
mod events;

use crate::design::WindowScope;
use gpui_kit::component::WindowExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::component::notification::Notification;
use gpui_kit::*;

use crate::conversation::bars::{BarsView, BtwPanel};
use crate::conversation::chat::ChatView;
use crate::conversation::chat::PreviewState;
use crate::screens::conversation_side::ChatSide;
use crate::conversation::composer::Composer;
use crate::conversation::chat::markdown::MarkdownView;
use crate::screens::previews::html::HtmlPreview;
use crate::shell::dialogs::Dialogs;
use crate::shell::dialogs::questions::DocumentViews;
use crate::conversation::header::AgentHeader;
use crate::design::measured::Measured;
use crate::host::model::{Model, ModelEvent};
use crate::screens::close_dialog;
use crate::screens::computer_control::process::ControlPanelProcess;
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
mod shortcuts;

use self::shortcuts::{Shortcut, ShortcutContext, shortcut};

use self::layout::{FittedHorizontalResize, PanelResize, PanelSizes, ResizablePanel, ResizeDrag, WorkbenchSizes};

const MIN_CONVERSATION_WIDTH: Pixels = px(480.);
const MIN_CONVERSATION_HEIGHT: Pixels = px(350.);
const MIN_STACKED_CHAT_ROWS: f32 = 6.;
const MAX_ACTIVITY_HEIGHT_FRACTION: f32 = 0.5;
const MAX_STACKED_QUESTION_HEIGHT_FRACTION: f32 = 0.8;
const BASE_CONTROL_HEIGHT: Pixels = px(24.);
const ZOOM_WIDTH_ALLOWANCE: f32 = 10.;
const ZOOM_HEIGHT_ALLOWANCE: f32 = 4.;

fn document_views(model: Entity<Model>) -> DocumentViews {
    DocumentViews {
        model,
        open_markdown: |source, model, cx| cx.new(|cx| MarkdownView::new(source, cx).with_model(model)).into(),
        open_html: |source, model, cx| {
            cx.new(|cx| HtmlPreview::from_source(source.to_owned().into(), model.clone(), cx)).into()
        },
    }
}

struct ReloadFailure;

pub struct Root {
    title_bar: Entity<TitleBarView>,
    control_panel: ControlPanelProcess,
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
    _control_panel_activation: Subscription,
    _layout_subscriptions: [Subscription; 4],
}

impl Root {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        sync_locale(model.read(cx).store.locale().to_owned(), cx);
        let dialogs = cx.new(|cx| Dialogs::new(document_views(model.clone()), window, cx));
        let bars = cx.new(|cx| BarsView::new(model.clone(), window, cx));
        let composer = bars.read(cx).composer.clone();
        let side = BtwPanel::mount(&model, window, cx);
        let _escape_subscription = Self::observe_escape(window, cx);
        let _shortcut_subscription = Self::intercept_shortcuts(window, cx);
        let _control_panel_activation = cx.observe_window_activation(window, |this: &mut Self, window, _| {
            this.control_panel.follow_focus(window.is_window_active());
        });
        let _theme_subscription = cx.observe_global_in::<Theme>(window, |this, window, cx| this.apply_sidebar(window, cx));
        let _unsaved_subscription = Self::guard_unsaved_window_close(window, cx);
        let _model_subscription = cx.subscribe_in(&model, window, |this: &mut Self, model, event: &ModelEvent, window, cx| {
            this.on_model_event(model, event, window, cx)
        });
        let _screen_requests =
            cx.subscribe_in(&model, window, |this: &mut Self, model, request: &ScreenRequest, window, cx| match request {
                ScreenRequest::FileMenu(file) => {
                    this.file_menu = Some(crate::conversation::media::LinkMenu::open(
                        &model,
                        file,
                        |root: &mut Self| &mut root.file_menu,
                        WindowScope { window, cx },
                    ));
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
            control_panel: ControlPanelProcess::default(),
            shown_feature_catalog_revision: model.read(cx).store.feature_catalog_revision,
            sessions: cx.new(|cx| SessionsView::new(model.clone(), window, cx)),
            header: cx.new(|cx| AgentHeader::new(model.clone(), crate::screens::insights::open, cx)),
            chat: cx.new(|cx| ChatView::new(model.clone(), window, cx)),
            chat_side: cx.new(|cx| ChatSide::new(model.clone(), composer.clone(), window, cx)),
            bars,
            composer,
            status_bar: cx.new(|cx| StatusBar::new(model.clone(), palette::open_branches, cx)),
            _dialogs: dialogs,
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
            _control_panel_activation,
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
        let activity_height = if has_stacked_preview && self.chat_side.read(cx).shows_question_preview() {
            MAX_STACKED_QUESTION_HEIGHT_FRACTION
        } else {
            MAX_ACTIVITY_HEIGHT_FRACTION
        };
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
                            .max_h(relative(activity_height))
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
        let preview = cx.try_global::<PreviewState>().cloned().unwrap_or_default();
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
        let expanded = self.ui.view == "agent" && self.ui.autopilot.as_ref().is_some_and(|panel| panel.maximized);
        let inspector = (expanded || inspector_width > px(0.)).then(|| self.inspector.clone()).flatten();
        let sidebar_resizer = (sidebar > px(0.)).then(|| self.resizer(ResizablePanel::Sidebar, sidebar, cx));
        let inspector_resizer = (inspector.is_some() && !expanded).then(|| self.resizer(ResizablePanel::Inspector, inspector_width, cx));
        let tiling = match window.window_decorations() {
            Decorations::Client { tiling } => Some(tiling),
            Decorations::Server => None,
        };
        let preview_width = self.chat_side.read(cx).panel_width(window, cx);
        let main_column = (!expanded).then(|| self.main_column(is_wide_layout, panel, preview_width, cx));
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
            .children(main_column)
            .when_some(inspector, |row, inspector| {
                row.children(inspector_resizer).child(
                    div()
                        .map(|column| if expanded { column.flex_1().min_w_0() } else { column.w(inspector_width) })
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
            .capture_key_up(cx.listener(|this, event: &KeyUpEvent, _, _| {
                this.control_panel.release_shortcut(&event.keystroke.key);
            }))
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
mod tests;
