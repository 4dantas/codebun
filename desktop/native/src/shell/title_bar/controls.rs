use super::*;

pub(super) fn window_button(
    area: WindowControlArea,
    locale: &str,
    theme: &Theme,
    request_close: fn(&mut Window, &mut App),
) -> Stateful<Div> {
    let (id, name, label) = match area {
        WindowControlArea::Min => ("minimize", "Minus", pick(locale, "Minimizar", "Minimize")),
        WindowControlArea::Max => ("maximize", "Square", pick(locale, "Maximizar", "Maximize")),
        WindowControlArea::Close => ("close", "X", pick(locale, "Fechar", "Close")),
        WindowControlArea::Drag => unreachable!(),
    };
    let (hover_bg, hover_fg) =
        if area == WindowControlArea::Close { (theme.error, theme.on_accent) } else { (theme.hover, theme.fg) };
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
        .child(icon(name, false, theme.icon.sm, IconColors { color: theme.muted, hover: hover_fg }));
    focus_control(button, theme)
}

impl TitleBarView {
    pub(super) fn locale(&self) -> &'static str {
        self.state.ui_locale
    }

    pub(super) fn left_side(&self, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> Div {
        let shows_tabs = !self.bare && !self.state.welcome;
        title_side()
            .gap(px(6.))
            .pl(WINDOW_CONTROLS.left_inset(window.is_fullscreen()))
            .child(svg().data(BUN).w(px(23.5)).h(px(14.)).ml(px(12.)).mr(px(6.)).flex_shrink_0().text_color(theme.accent))
            .when(shows_tabs, |this| this.child(self.view_tabs(theme)))
            .when(!self.bare, |this| this.child(self.app_menu_button(theme, cx)))
            .when(shows_tabs && !self.state.workspace_name.is_empty(), |this| {
                this.child(div().w(px(1.)).h(px(16.)).mr(px(6.)).flex_shrink_0().bg(theme.line)).child(self.workspace_name(theme))
            })
            .children(window_drag_space("left-window-drag-space"))
    }

    pub(super) fn workspace_name(&self, theme: &Theme) -> Div {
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

    pub(super) fn view_tabs(&self, theme: &Theme) -> Div {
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

    pub(super) fn view_tab(&self, index: usize, tab: &ViewItem, theme: &Theme) -> Stateful<Div> {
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
            .child(icon(
                glyph,
                current,
                theme.icon.sm,
                IconColors { color: if current { on_thumb } else { muted }, hover: if current { on_thumb } else { fg } },
            ));
        focus_control(tab, theme)
    }

    pub(super) fn app_menu_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (muted, fg) = icon_colors(false, theme);
        let control = focus_control(square_button("app-menu", title_control_height(theme), false, theme), theme).child(icon(
            "HamburgerMenu",
            false,
            theme.icon.sm,
            IconColors { color: muted, hover: fg },
        ));
        let label = pick(self.locale(), "Menu do aplicativo", "Application menu");
        let title_bar = cx.entity();
        let trigger = menu_trigger(control, is_menu_open(&self.open, "app"), label, move |window, cx| {
            title_bar.update(cx, |bar, cx| bar.toggle_app_menu(window, cx));
        });
        div().relative().child(trigger).children(menu_at(&self.open, "app", Anchor::TopLeft))
    }

    pub(super) fn search_field(&self, width: f32, theme: &Theme) -> Stateful<Div> {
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

    pub(super) fn terminal_button(&self, theme: &Theme) -> Stateful<Div> {
        let panel = self.state.panel;
        let (color, hover) = icon_colors(panel, theme);
        let model = self.model.clone();
        let label = pick(self.locale(), "Mostrar ou ocultar o terminal", "Show or hide the terminal");
        focus_control(square_button("terminal", title_control_height(theme), panel, theme), theme)
            .aria_label(label)
            .tooltip(tooltip_with_shortcut(label.into(), Some("Ctrl `".into())))
            .on_click(move |_, _, cx| toggle_panel(&model, cx))
            .child(icon("PanelBottom", false, theme.icon.sm, IconColors { color, hover }))
    }

    pub(super) fn gear_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (muted, fg) = icon_colors(false, theme);
        let gear_on = self.state.views.gear.iter().any(|view| view.id == self.state.view);
        let names = self.state.views.gear.iter().map(|view| view.label.as_str()).collect::<Vec<_>>().join(" · ");
        let label = attention_label(&names, self.state.attention, self.locale());
        let control = focus_control(square_button("settings", title_control_height(theme), false, theme), theme)
            .child(icon("Settings", gear_on, theme.icon.sm, IconColors { color: if gear_on { fg } else { muted }, hover: fg }))
            .when(self.state.attention.is_some(), |this| this.child(alert(theme)));
        let title_bar = cx.entity();
        let trigger = menu_trigger(control, is_menu_open(&self.open, "gear"), label, move |window, cx| {
            title_bar.update(cx, |bar, cx| bar.toggle_gear(window, cx));
        });
        div().relative().child(trigger).children(menu_at(&self.open, "gear", Anchor::TopRight))
    }

    pub(super) fn window_controls(&self, theme: &Theme) -> Div {
        let buttons = [WindowControlArea::Min, WindowControlArea::Max, WindowControlArea::Close];
        div().h_full().flex().flex_shrink_0().children(buttons.map(|area| {
            window_button(area, self.locale(), theme, self.callbacks.request_close)
        }))
    }

    pub(super) fn right_side(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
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
