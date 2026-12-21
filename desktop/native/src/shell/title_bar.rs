pub(super) mod window_controls;

use window_controls::{WindowControls, WINDOW_CONTROLS};
use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::component::Sizable as _;
use gpui_kit::component::menu::PopupMenu;
use gpui_kit::component::menu::PopupMenuItem;
use gpui_kit::component::Icon;
use serde_json::Value;
use serde_json::json;
use std::rc::Rc;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::host::store::Ui;
use crate::host::store::Store;
use crate::design::theme::Theme;
use super::popup_menu::Popup;
use super::project_editor::ProjectTarget;
use super::recent::Recent;
use super::commands::{list, navigate, new_session, reload, run_command, run_then, text_at, toggle_inspector, toggle_panel, toggle_sidebar};
use crate::design::key_badge::{keys, tooltip, tooltip_with_shortcut};
use super::popup_menu::{is_menu_open, entry_with_icon_size, icon_or_check_mark, menu_at, toggle_menu, with_menu_width};
use super::recent::{open_paths, recent_entries};
use super::views::{ViewItem, gear_items, menu_views, tab_items};
use super::widgets::{focus_control, icon, icon_colors, menu_trigger, square_button};
use super::workspace_menu::project_menu_actions;

const TITLE_TAB_PADDING: Pixels = px(2.);
const MAX_WORKSPACE_NAME_WIDTH: Pixels = px(200.);

pub(super) const BUN: &[u8] = br#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 168.2 100"><g transform="translate(14 0) skewX(-14)" fill="none" stroke="black"><rect x="12" y="12" width="141.1" height="76" rx="38" stroke-width="24"/><path d="M73.5 31.6 63.5 68.4M103.9 31.6 93.9 68.4" stroke-width="10.9" stroke-linecap="round"/></g></svg>"#;

#[derive(PartialEq)]
pub(super) struct TitleState {
    ui_locale: &'static str,
    welcome: bool,
    workspace_id: SharedString,
    workspace_name: SharedString,
    view: String,
    panel: bool,
    remote: bool,
    pub(super) views: Rc<TitleViews>,
    pub(super) attention: Option<bool>,
}

#[derive(PartialEq)]
pub(super) struct TitleViews {
    all: Vec<ViewItem>,
    tabs: Vec<ViewItem>,
    pub(super) gear: Vec<ViewItem>,
}

fn read_title_views(all: Vec<ViewItem>, locale: &str) -> Rc<TitleViews> {
    Rc::new(TitleViews { tabs: tab_items(&all, locale), gear: gear_items(&all), all })
}

pub(super) fn title_state(store: &Store, views: Vec<ViewItem>) -> TitleState {
    read_title_state(store, read_title_views(views, store.locale()))
}

fn read_title_state(store: &Store, views: Rc<TitleViews>) -> TitleState {
    let attention = if !list(store, "loginRequests").is_empty() {
        Some(true)
    } else if store.snapshot.is_null() || list(store, "plugins").iter().any(|plugin| plugin["connected"] == true) {
        None
    } else {
        Some(false)
    };
    let locale = store.locale();
    TitleState {
        ui_locale: crate::design::i18n::detect_locale(locale),
        welcome: store.snapshot.get("welcome").and_then(Value::as_bool).unwrap_or(false),
        workspace_id: text_at(store, "/conversation/workspace/id"),
        workspace_name: text_at(store, "/conversation/workspace/name"),
        view: store.ui.view.clone(),
        panel: store.ui.panel,
        remote: store.ui.remote,
        views,
        attention,
    }
}

pub(super) fn attention_label(label: &str, attention: Option<bool>, locale: &str) -> SharedString {
    match attention {
        Some(true) => format!("{label}: {}", pick(locale, "um agente pede login", "an agent needs you to sign in")).into(),
        Some(false) => format!("{label}: {}", pick(locale, "nenhum agente conectado", "no agent connected")).into(),
        None => label.to_owned().into(),
    }
}

fn alert(theme: &Theme) -> Div {
    div()
        .absolute()
        .top(px(-2.))
        .right(px(-2.))
        .size(theme.icon.sm)
        .flex()
        .items_center()
        .justify_center()
        .rounded(theme.radius_pill)
        .bg(theme.warning)
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.size)
        .font_weight(FontWeight::MEDIUM)
        .text_color(theme.on_accent)
        .child("!")
}

fn menu_glyph(name: &str, theme: &Theme) -> Option<Icon> {
    Some(Icon::default().path(kit::icon_path(name)).with_size(theme.icon.md))
}

#[derive(Clone, Copy)]
pub(crate) struct TitleBarCallbacks {
    pub(crate) pick_file: fn(&Entity<Model>, &mut Window, &mut App),
    pub(crate) open_recent: fn(&Entity<Model>, &mut App),
    pub(crate) open_files: fn(&Entity<Model>, &mut App),
    pub(crate) request_close: fn(&mut Window, &mut App),
    pub(crate) open_remote: fn(&Entity<Model>, &mut Window, &mut App),
    pub(crate) read_theme_toggle: fn(&Store) -> Value,
}

impl TitleBarCallbacks {
    fn file_entries(self, menu: PopupMenu, model: &Entity<Model>, locale: &'static str, icon_size: Pixels) -> PopupMenu {
        let (session_model, window_model, file_model, workspace_model) = (model.clone(), model.clone(), model.clone(), model.clone());
        menu.item(entry_with_icon_size(icon_size, pick(locale, "Nova sessão", "New session"), "", Some("Plus"), move |window, cx| new_session(&session_model, window, cx)))
            .item(entry_with_icon_size(icon_size, pick(locale, "Nova janela", "New window"), "Ctrl+Shift+N", Some("AppWindow"), move |window, cx| {
                run_command(&window_model, "windowNew", Value::Null, window, cx)
            }))
            .separator()
            .item(entry_with_icon_size(icon_size, pick(locale, "Abrir…", "Open…"), "Ctrl+O", Some("FileText"), move |window, cx| {
                (self.pick_file)(&file_model, window, cx)
            }))
            .item(entry_with_icon_size(icon_size, pick(locale, "Abrir projeto…", "Open project…"), "Ctrl+Shift+O", Some("FolderOpen"), move |window, cx| {
                run_command(&workspace_model, "workspacePick", Value::Null, window, cx)
            }))
    }

    fn open_recent_submenu(
        self,
        menu: PopupMenu,
        model: &Entity<Model>,
        recent: Vec<Recent>,
        locale: &'static str,
        window: &mut Window,
        cx: &mut Context<PopupMenu>,
    ) -> PopupMenu {
        let model = model.clone();
        menu.submenu_with_icon(menu_glyph("History", Theme::global(cx)), pick(locale, "Abrir recente", "Open recent"), window, cx, move |submenu, _, cx| {
            let icon_size = Theme::global(cx).icon.md;
            let mut submenu = with_menu_width(submenu).min_w(px(320.));
            for recent_entry in recent.iter().take(RECENT_IN_SUBMENU).cloned() {
                let icon = if recent_entry.path.ends_with(".code-workspace") { "Layers" } else { "Folder" };
                let (model, path) = (model.clone(), recent_entry.path);
                submenu = submenu.item(entry_with_icon_size(icon_size, recent_entry.name, recent_entry.place, Some(icon), move |window, cx| {
                    run_command(&model, "workspaceOpen", json!({ "path": path }), window, cx)
                }));
            }
            if recent.len() > RECENT_IN_SUBMENU {
                let model = model.clone();
                submenu = submenu.separator().item(entry_with_icon_size(icon_size, pick(locale, "Mais…", "More…"), "", None, move |_, cx| {
                    (self.open_recent)(&model, cx)
                }));
            }
            submenu
        })
    }

    fn search_entries(self, menu: PopupMenu, model: &Entity<Model>, locale: &'static str, icon_size: Pixels) -> PopupMenu {
        let (palette_model, files_model) = (model.clone(), model.clone());
        menu.item(entry_with_icon_size(icon_size, pick(locale, "Paleta de comandos", "Command palette"), "Ctrl+K", Some("Search"), move |_, cx| {
            palette_model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true))
        }))
        .item(entry_with_icon_size(icon_size, pick(locale, "Ir para arquivo…", "Go to file…"), "Ctrl+P", Some("Files"), move |_, cx| {
            (self.open_files)(&files_model, cx)
        }))
    }
}

#[derive(Clone)]
struct ViewMenu {
    ui: Ui,
    views: Vec<ViewItem>,
    theme_toggle: Value,
}

fn view_submenu(
    menu: PopupMenu,
    model: &Entity<Model>,
    view_menu: ViewMenu,
    locale: &'static str,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let model = model.clone();
    menu.submenu_with_icon(menu_glyph("Eye", Theme::global(cx)), pick(locale, "Exibir", "View"), window, cx, move |submenu, _, cx| {
        let icon_size = Theme::global(cx).icon.md;
        let ViewMenu { ui, views, theme_toggle } = view_menu.clone();
        let mut submenu = with_menu_width(submenu);
        let chat = ui.view == "agent";
        let layout_toggles: [(&str, &str, &str, &str, bool, fn(&Entity<Model>, &mut App)); 3] = [
            ("Barra lateral", "Sidebar", "Ctrl+B", "PanelLeft", chat && ui.sidebar, toggle_sidebar),
            ("Agentes ao lado do chat", "Agents beside the chat", "F5", "PanelRight", chat && ui.inspector, toggle_inspector),
            ("Terminal", "Terminal", "Ctrl+`", "PanelBottom", ui.panel, toggle_panel),
        ];
        for (label_pt, label_en, keys, icon, shown, toggle) in layout_toggles {
            let model = model.clone();
            submenu = submenu.item(
                entry_with_icon_size(icon_size, pick(locale, label_pt, label_en), keys, icon_or_check_mark(icon, shown), move |_, cx| toggle(&model, cx)).checked(shown),
            );
        }
        submenu = submenu.separator().item(PopupMenuItem::label(pick(locale, "Ir para", "Go to")));
        for view in views {
            let model = model.clone();
            let keys = view.shortcut.map(|keys| keys.replace(' ', "+")).unwrap_or_default();
            let current = view.id == ui.view;
            submenu = submenu.item(
                entry_with_icon_size(icon_size, view.label, keys, icon_or_check_mark(&view.icon, current), move |_, cx| navigate(&model, &view.id, cx)).checked(current),
            );
        }
        let model = model.clone();
        submenu.separator().item(entry_with_icon_size(icon_size, pick(locale, "Alternar tema claro / escuro", "Toggle light / dark theme"), "", Some("Palette"), move |window, cx| {
            run_command(&model, "setTheme", theme_toggle.clone(), window, cx)
        }))
    })
}

fn help_submenu(
    menu: PopupMenu,
    model: &Entity<Model>,
    locale: &'static str,
    window: &mut Window,
    cx: &mut Context<PopupMenu>,
) -> PopupMenu {
    let model = model.clone();
    menu.submenu_with_icon(menu_glyph("CircleHelp", Theme::global(cx)), pick(locale, "Ajuda", "Help"), window, cx, move |submenu, _, cx| {
        let icon_size = Theme::global(cx).icon.md;
        let (help_model, update_model, reload_model, about_model) = (model.clone(), model.clone(), model.clone(), model.clone());
        with_menu_width(submenu)
            .item(entry_with_icon_size(icon_size, pick(locale, "Comandos e atalhos", "Commands and shortcuts"), "/help", Some("SquareSlash"), move |window, cx| {
                let then = help_model.clone();
                run_then(&help_model, "submit", json!({ "text": "/help" }), window, cx, move |_, cx| navigate(&then, "agent", cx));
            }))
            .item(entry_with_icon_size(icon_size, pick(locale, "Atualizar agentes", "Update agents"), "", Some("ArrowUp"), move |window, cx| {
                run_command(&update_model, "agentUpdate", Value::Null, window, cx)
            }))
            .item(entry_with_icon_size(icon_size, pick(locale, "Recarregar a interface", "Reload the interface"), "", Some("RefreshCw"), move |window, cx| {
                reload(&reload_model, window, cx)
            }))
            .separator()
            .item(entry_with_icon_size(icon_size, pick(locale, "Sobre o CodeBun", "About CodeBun"), "", Some("Info"), move |_, cx| {
                about_model.update(cx, |model, cx| {
                    model.set_ui(cx, |ui| {
                        ui.view = "settings".into();
                        ui.settings_section = Some("about".into());
                    })
                })
            }))
    })
}

pub(super) const RECENT_IN_SUBMENU: usize = 12;

pub(super) fn leave_label(windows: usize, locale: &str) -> &'static str {
    if windows > 1 { pick(locale, "Fechar janela", "Close window") } else { pick(locale, "Sair", "Quit") }
}

pub struct TitleBarView {
    state: TitleState,
    callbacks: TitleBarCallbacks,
    bare: bool,
    pressed: bool,
    open: Option<Popup>,
    recent: Vec<String>,
    recent_for: SharedString,
    model: Entity<Model>,
    _changes: Subscription,
    _workspace: Subscription,
}

impl TitleBarView {
    pub(crate) fn new(model: Entity<Model>, views: Vec<ViewItem>, callbacks: TitleBarCallbacks, cx: &mut Context<Self>) -> Self {
        let _changes = cx.subscribe(&model, |bar: &mut Self, model, event: &ModelEvent, cx| {
            let ModelEvent::Changed(changed) = event else { return };
            if changed.ui && !changed.snapshot {
                let next = read_title_state(&model.read(cx).store, bar.state.views.clone());
                bar.update_state(next, cx);
            }
        });
        let _workspace = cx.observe_self(|this, cx| this.follow_workspace(cx));
        let state = title_state(&model.read(cx).store, views);
        let mut this = Self {
            state,
            callbacks,
            bare: false,
            pressed: false,
            open: None,
            recent: Vec::new(),
            recent_for: SharedString::default(),
            model,
            _changes,
            _workspace,
        };
        this.follow_workspace(cx);
        this
    }

    pub(crate) fn follow_snapshot(&mut self, changed_views: Option<Vec<ViewItem>>, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let views = match changed_views {
            Some(views) => read_title_views(views, store.locale()),
            None => self.state.views.clone(),
        };
        let next = read_title_state(store, views);
        self.update_state(next, cx);
    }

    fn update_state(&mut self, next: TitleState, cx: &mut Context<Self>) {
        if self.state != next {
            self.state = next;
            cx.notify();
        }
    }

    pub(crate) fn view_items(&self) -> &[ViewItem] {
        &self.state.views.all
    }

    pub fn set_bare(&mut self, bare: bool, cx: &mut Context<Self>) {
        if self.bare != bare {
            self.bare = bare;
            self.open = None;
            cx.notify();
        }
    }

    fn follow_workspace(&mut self, cx: &mut Context<Self>) {
        if self.recent_for != self.state.workspace_id {
            self.recent_for = self.state.workspace_id.clone();
            self.ask_recent(cx);
            let (answer, model) = (self.model.read(cx).call("remoteStatus", Value::Null, cx), self.model.clone());
            cx.spawn(async move |_, cx| {
                if let Ok(status) = answer.await {
                    let _ = model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.remote = status["enabled"] == true));
                }
            })
            .detach();
        }
    }

    fn ask_recent(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("workspaces", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let Ok(value) = answer.await else { return };
            let Ok(recent) = serde_json::from_value::<Vec<String>>(value) else { return };
            let _ = this.update(cx, |this, _| this.recent = recent);
        })
        .detach();
    }

    fn toggle_app_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.state.ui_locale;
        let model = self.model.clone();
        let store = &model.read(cx).store;
        let callbacks = self.callbacks;
        let recent = recent_entries(&self.recent, &open_paths(&store.snapshot));
        let view_menu = ViewMenu {
            ui: store.ui.clone(),
            views: menu_views(self.view_items()),
            theme_toggle: (callbacks.read_theme_toggle)(store),
        };
        let extensions = attention_label(pick(locale, "Extensões", "Extensions"), self.state.attention, locale);
        let leave = leave_label(cx.windows().len(), locale);
        self.ask_recent(cx);
        toggle_menu(self, |view| &mut view.open, "app", window, cx, |menu, window, cx| {
            let icon_size = Theme::global(cx).icon.md;
            let mut menu = callbacks.file_entries(menu, &model, locale, icon_size);
            if !recent.is_empty() {
                menu = callbacks.open_recent_submenu(menu, &model, recent, locale, window, cx);
            }
            if let Some(project) = ProjectTarget::current(&model.read(cx).store.snapshot) {
                menu = project_menu_actions(menu, &model, Some(project), cx);
            }
            menu = callbacks.search_entries(menu.separator(), &model, locale, icon_size).separator();
            menu = view_submenu(menu, &model, view_menu, locale, window, cx).separator();
            let (extensions_model, settings_model) = (model.clone(), model.clone());
            menu = menu
                .item(entry_with_icon_size(icon_size, extensions, "Ctrl+Shift+X", Some("LayoutGrid"), move |_, cx| navigate(&extensions_model, "plugins", cx)))
                .item(entry_with_icon_size(icon_size, pick(locale, "Configurações", "Settings"), "Ctrl+,", Some("Settings"), move |_, cx| {
                    navigate(&settings_model, "settings", cx)
                }));
            menu = help_submenu(menu, &model, locale, window, cx);
            menu.separator().item(entry_with_icon_size(icon_size, leave, "", Some("LogOut"), callbacks.request_close))
        });
    }

    fn toggle_gear(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.state.ui_locale;
        let (model, views, current, attention, remote) =
            (self.model.clone(), self.state.views.gear.clone(), self.state.view.clone(), self.state.attention, self.state.remote);
        let open_remote = self.callbacks.open_remote;
        toggle_menu(self, |view| &mut view.open, "gear", window, cx, |mut menu, _, cx| {
            let icon_size = Theme::global(cx).icon.md;
            for view in views {
                let model = model.clone();
                let keys = view.shortcut.map(|keys| keys.replace(' ', "+")).unwrap_or_default();
                let label = match view.id.as_str() {
                    "plugins" => attention_label(&view.label, attention, locale),
                    _ => view.label.into(),
                };
                let on = view.id == current;
                menu = menu.item(entry_with_icon_size(icon_size, label, keys, icon_or_check_mark(&view.icon, on), move |_, cx| navigate(&model, &view.id, cx)).checked(on));
            }
            let remote_label = match remote {
                true => pick(locale, "Controle pelo celular ativo: ver o QR Code", "Phone control is on: show the QR code"),
                false => pick(locale, "Controlar pelo celular (QR Code)", "Control from your phone (QR code)"),
            };
            let model = model.clone();
            menu.separator().item(entry_with_icon_size(icon_size, remote_label, "", Some("Smartphone"), move |window, cx| {
                open_remote(&model, window, cx)
            }))
        });
    }
}

fn window_button(area: WindowControlArea, locale: &str, theme: &Theme, request_close: fn(&mut Window, &mut App)) -> Stateful<Div> {
    let (id, name, label) = match area {
        WindowControlArea::Min => ("minimize", "Minus", pick(locale, "Minimizar", "Minimize")),
        WindowControlArea::Max => ("maximize", "Square", pick(locale, "Maximizar", "Maximize")),
        WindowControlArea::Close => ("close", "X", pick(locale, "Fechar", "Close")),
        WindowControlArea::Drag => unreachable!(),
    };
    let (hover_bg, hover_fg) = if area == WindowControlArea::Close {
        (theme.error, theme.on_accent)
    } else {
        (theme.hover, theme.fg)
    };
    let button = div()
        .id(id)
        .group("button")
        .role(Role::Button)
        .aria_label(label)
        .w(px(40.))
        .h_full()
        .flex()
        .items_center()
        .justify_center()
        .hover(move |style| style.bg(hover_bg))
        .when(WINDOW_CONTROLS == WindowControls::Win32, |button| button.window_control_area(area))
        .when(WINDOW_CONTROLS == WindowControls::Linux, |button| {
            button.on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
        })
        .on_click(move |event, window, cx| {
            if WINDOW_CONTROLS.handles_click(event) {
                match area {
                    WindowControlArea::Min => window.minimize_window(),
                    WindowControlArea::Max => window.zoom_window(),
                    WindowControlArea::Close => request_close(window, cx),
                    WindowControlArea::Drag => unreachable!(),
                }
            }
        })
        .tooltip(tooltip(label))
        .child(icon(name, false, theme.icon.sm, theme.muted, hover_fg));
    focus_control(button, theme)
}

impl TitleBarView {
    fn locale(&self) -> &'static str {
        self.state.ui_locale
    }

    fn left_side(&self, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> Div {
        let shows_tabs = !self.bare && !self.state.welcome;
        title_side()
            .gap(px(6.))
            .pl(WINDOW_CONTROLS.left_inset(window.is_fullscreen()))
            .child(svg().data(BUN).w(px(23.5)).h(px(14.)).ml(px(12.)).mr(px(6.)).flex_shrink_0().text_color(theme.accent))
            .when(shows_tabs, |this| this.child(self.view_tabs(theme)))
            .when(!self.bare, |this| this.child(self.app_menu_button(theme, cx)))
            .when(shows_tabs && !self.state.workspace_name.is_empty(), |this| {
                this.child(div().w(px(1.)).h(px(16.)).mr(px(6.)).flex_shrink_0().bg(theme.line))
                    .child(self.workspace_name(theme))
            })
            .children(window_drag_space("left-window-drag-space"))
    }

    fn workspace_name(&self, theme: &Theme) -> Div {
        div()
            .min_w_0()
            .max_w(MAX_WORKSPACE_NAME_WIDTH)
            .mr(px(6.))
            .truncate()
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .child(self.state.workspace_name.clone())
    }

    fn view_tabs(&self, theme: &Theme) -> Div {
        div()
            .flex_shrink_0()
            .p(TITLE_TAB_PADDING)
            .flex()
            .items_center()
            .gap(px(2.))
            .rounded(theme.radius_pill)
            .bg(theme.hover)
            .border_1()
            .border_color(theme.line)
            .children(self.state.views.tabs.iter().enumerate().map(|(index, tab)| self.view_tab(index, tab, theme)))
    }

    fn view_tab(&self, index: usize, tab: &ViewItem, theme: &Theme) -> Stateful<Div> {
        let ViewItem { id, icon: glyph, label, shortcut, .. } = tab;
        let id = id.clone();
        let (muted, fg) = icon_colors(false, theme);
        let (thumb, on_thumb, pressed) = (theme.fg, theme.app, theme.active);
        let current = id == self.state.view;
        let model = self.model.clone();
        let tab = div()
            .id(("tab", index))
            .group("button")
            .role(Role::Tab)
            .aria_label(label.clone())
            .h(view_tab_height(theme))
            .px(px(10.))
            .flex()
            .items_center()
            .rounded(theme.radius_pill)
            .map(|this| match current {
                true => this.bg(thumb),
                false => this.hover(move |style| style.text_color(fg)).active(move |style| style.bg(pressed)),
            })
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .tooltip(tooltip_with_shortcut(label.clone(), shortcut.clone()))
            .on_click(move |_, _, cx| navigate(&model, &id, cx))
            .child(icon(glyph, current, theme.icon.sm, if current { on_thumb } else { muted }, if current { on_thumb } else { fg }));
        focus_control(tab, theme)
    }

    fn app_menu_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (muted, fg) = icon_colors(false, theme);
        let control = focus_control(square_button("app-menu", title_control_height(theme), false, theme), theme)
            .child(icon("HamburgerMenu", false, theme.icon.sm, muted, fg));
        let label = pick(self.locale(), "Menu do aplicativo", "Application menu");
        let title_bar = cx.entity();
        let trigger = menu_trigger(control, is_menu_open(&self.open, "app"), label, move |window, cx| {
            title_bar.update(cx, |bar, cx| bar.toggle_app_menu(window, cx));
        });
        div().relative().child(trigger).children(menu_at(&self.open, "app", Anchor::TopLeft))
    }

    fn search_field(&self, width: f32, theme: &Theme) -> Stateful<Div> {
        let (muted, pressed) = (theme.muted, theme.active);
        let model = self.model.clone();
        let label = pick(self.locale(), "Buscar", "Search");
        let search = div()
            .id("search")
            .role(Role::Button)
            .aria_label(label)
            .on_click(move |_, _, cx| model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true)))
            .w(px(width))
            .h(title_control_height(theme))
            .flex_shrink_0()
            .px(px(8.))
            .flex()
            .items_center()
            .gap(px(6.))
            .rounded(theme.radius_pill)
            .bg(theme.hover)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(muted)
            .hover(move |style| style.bg(pressed))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .child(kit::icon("Search", theme.icon.sm, theme.subtle))
            .child(div().flex_1().min_w_0().truncate().child(label))
            .child(keys("Ctrl K", theme).h((theme.control.xs - px(6.)).min(theme.title_bar_height)));
        focus_control(search, theme)
    }

    fn terminal_button(&self, theme: &Theme) -> Stateful<Div> {
        let panel = self.state.panel;
        let (color, hover) = icon_colors(panel, theme);
        let model = self.model.clone();
        let label = pick(self.locale(), "Mostrar ou ocultar o terminal", "Show or hide the terminal");
        focus_control(square_button("terminal", title_control_height(theme), panel, theme), theme)
            .aria_label(label)
            .tooltip(tooltip_with_shortcut(label.into(), Some("Ctrl `".into())))
            .on_click(move |_, _, cx| toggle_panel(&model, cx))
            .child(icon("PanelBottom", false, theme.icon.sm, color, hover))
    }

    fn gear_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (muted, fg) = icon_colors(false, theme);
        let gear_on = self.state.views.gear.iter().any(|view| view.id == self.state.view);
        let names = self.state.views.gear.iter().map(|view| view.label.as_str()).collect::<Vec<_>>().join(" · ");
        let label = attention_label(&names, self.state.attention, self.locale());
        let control = focus_control(square_button("settings", title_control_height(theme), false, theme), theme)
            .child(icon("Settings", gear_on, theme.icon.sm, if gear_on { fg } else { muted }, fg))
            .when(self.state.attention.is_some(), |this| this.child(alert(theme)));
        let title_bar = cx.entity();
        let trigger = menu_trigger(control, is_menu_open(&self.open, "gear"), label, move |window, cx| {
            title_bar.update(cx, |bar, cx| bar.toggle_gear(window, cx));
        });
        div().relative().child(trigger).children(menu_at(&self.open, "gear", Anchor::TopRight))
    }

    fn window_controls(&self, theme: &Theme) -> Div {
        let buttons = [WindowControlArea::Min, WindowControlArea::Max, WindowControlArea::Close];
        div().h_full().flex().flex_shrink_0().children(buttons.map(|area| {
            window_button(area, self.locale(), theme, self.callbacks.request_close)
        }))
    }

    fn right_side(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        title_side()
            .justify_end()
            .gap(px(2.))
            .children(window_drag_space("right-window-drag-space"))
            .when(!self.bare, |this| {
                this.child(self.terminal_button(theme))
                    .child(self.gear_button(theme, cx))
                    .when(WINDOW_CONTROLS.has_right_buttons(), |row| row.child(div().mx(px(6.)).w(px(1.)).h(px(16.)).bg(theme.line)))
            })
            .when(WINDOW_CONTROLS.has_right_buttons(), |row| row.child(self.window_controls(theme)))
    }
}

fn title_control_height(theme: &Theme) -> Pixels {
    theme.control.sm.min(theme.title_bar_height)
}

fn view_tab_height(theme: &Theme) -> Pixels {
    let tab_chrome_height = (TITLE_TAB_PADDING + px(1.)) * 2.;
    (title_control_height(theme) - tab_chrome_height).max(px(0.))
}

fn title_side() -> Div {
    div().flex_1().flex_basis(px(0.)).min_w_0().h_full().flex().items_center()
}

fn window_drag_space(id: &'static str) -> Option<Stateful<Div>> {
    cfg!(windows).then(|| div().id(id).flex_1().h_full().window_control_area(WindowControlArea::Drag))
}

impl Render for TitleBarView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let width = window.viewport_size().width;
        let search_width = if width <= px(760.) { 160. } else if width <= px(900.) { 224. } else { 320. };
        let left = self.left_side(&theme, window, cx);
        let search = self.search_field(search_width, &theme);
        let right = self.right_side(&theme, cx);

        div()
            .id("title-bar")
            .w_full()
            .h(theme.title_bar_height)
            .flex_shrink_0()
            .flex()
            .items_center()
            .bg(theme.surface)
            .border_b_1()
            .border_color(theme.line_subtle)
            .on_mouse_down(
                MouseButton::Left,
                cx.listener(|this, event: &MouseDownEvent, window, _| {
                    if event.click_count == 2 {
                        if cfg!(target_os = "macos") {
                            window.titlebar_double_click();
                        } else if !cfg!(windows) {
                            window.zoom_window();
                        }
                    } else if !cfg!(windows) {
                        this.pressed = true;
                    }
                }),
            )
            .on_mouse_up(MouseButton::Left, cx.listener(|this, _, _, _| this.pressed = false))
            .on_mouse_down_out(cx.listener(|this, _, _, _| this.pressed = false))
            .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, window, _| {
                if std::mem::take(&mut this.pressed) && event.pressed_button == Some(MouseButton::Left) {
                    window.start_window_move();
                }
            }))
            .child(left)
            .child(match self.bare {
                true => div().into_any_element(),
                false => search.into_any_element(),
            })
            .child(right)
    }
}
