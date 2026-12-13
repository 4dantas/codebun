use super::*;

const WORKSPACE_MENU_ID: &str = "workspace-menu";

impl SessionsView {
    pub(super) fn render_header(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &Theme::global(cx).clone();
        let locale = &self.sidebar_snapshot.locale;
        let search_label = pick(locale, "Buscar sessões", "Search sessions");
        let add_project_label = pick(locale, "Adicionar projeto…", "Add project…");
        let collapse_all_label = pick(locale, "Retrair tudo", "Collapse all");
        let busy = self.is_busy();
        let search_active = self.search_open;

        div()
            .h(theme.control.lg)
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.0))
            .pl(px(6.0))
            .pr(px(6.0))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(self.workspace_button(theme, cx))
            .child(
                search_toggle_button(search_active, search_label, theme)
                    .on_click(cx.listener(|this, _, window, cx| {
                        this.toggle_search(window, cx);
                    })),
            )
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new("sessions-open-folder", "FolderPlus", add_project_label, theme),
                    busy,
                    cx.listener(|this, _, window, cx| {
                        this.run_change("workspacePick", Value::Null, window, cx);
                    }),
                ),
            )
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new("sessions-collapse-all", "ChevronsDownUp", collapse_all_label, theme),
                    !self.has_expanded_folder(),
                    cx.listener(|this, _, _, cx| this.collapse_all_folders(cx)),
                ),
            )
    }

    pub fn toggle_workspace_menu(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.workspace_menu.is_some() {
            return crate::shell::toggle_menu(self, |view| &mut view.workspace_menu, WORKSPACE_MENU_ID, window, cx, |menu, _, _| menu);
        }
        let answer = self.model.read(cx).call("workspaces", Value::Null, cx);
        cx.spawn_in(window, async move |this, cx| {
            let recent_paths = answer.await.ok().and_then(|paths| serde_json::from_value::<Vec<String>>(paths).ok()).unwrap_or_default();
            let _ = this.update_in(cx, |this, window, cx| {
                let build = crate::shell::build_workspace_menu(&this.model, &recent_paths, cx);
                crate::shell::toggle_menu(this, |view| &mut view.workspace_menu, WORKSPACE_MENU_ID, window, cx, build);
            });
        })
        .detach();
    }

    fn workspace_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (muted, fg) = crate::shell::icon_colors(false, theme);
        let (hover, pressed) = (theme.hover, theme.active);
        let label = pick(&self.sidebar_snapshot.locale, "Projeto e pastas (F2)", "Project and folders (F2)");
        div()
            .relative()
            .flex_1()
            .min_w_0()
            .flex()
            .child(
                div()
                    .id(WORKSPACE_MENU_ID)
                    .h(theme.control.sm)
                    .min_w_0()
                    .px(px(6.0))
                    .flex()
                    .items_center()
                    .rounded_full()
                    .text_size(theme.text_xs.size)
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(muted)
                    .hover(move |style| style.bg(hover).text_color(fg))
                    .active(move |style| style.bg(pressed))
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(|this, _, window, cx| {
                            cx.stop_propagation();
                            window.prevent_default();
                            this.toggle_workspace_menu(window, cx);
                        }),
                    )
                    .tooltip(crate::design::key_badge::tooltip(label))
                    .child(div().truncate().child(pick(&self.sidebar_snapshot.locale, "Projetos", "Projects"))),
            )
            .children(crate::shell::menu_at(&self.workspace_menu, WORKSPACE_MENU_ID, Anchor::TopLeft))
    }

    pub(super) fn render_search_bar(&self, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &Theme::global(cx).clone();
        div()
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(6.0))
            .p(px(8.0))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(self.search_keyboard_scope(kit::search_input(&self.search_input, theme), cx))
            .child(self.filter_menu(theme, cx))
    }

    fn filter_menu(&self, theme: &Theme, cx: &Context<Self>) -> impl IntoElement + use<> {
        let locale = &self.sidebar_snapshot.locale;
        let label = pick(locale, "Filtrar sessões", "Filter sessions");
        let selected = self.filter;
        let color = if selected == SessionFilter::All { theme.muted } else { theme.accent };
        let options = SessionFilter::ALL.map(|filter| (filter, filter.label(locale)));
        let view = cx.entity().downgrade();

        Button::new("sessions-status-filter")
            .ghost()
            .small()
            .size(theme.control.sm)
            .rounded(theme.radius_md)
            .p_0()
            .accessibility_label(label)
            .tooltip(label)
            .child(kit::icon("Funnel", theme.icon.sm, color))
            .dropdown_menu_with_anchor(Anchor::TopRight, move |menu, _, _| {
                options.iter().fold(menu, |menu, &(filter, label)| {
                    let view = view.clone();
                    menu.item(PopupMenuItem::new(label).checked(selected == filter).on_click(move |_, _, cx| {
                        let _ = view.update(cx, |this, cx| {
                            this.filter = filter;
                            this.rebuild_rows(cx);
                            cx.notify();
                        });
                    }))
                })
            })
    }
}

fn search_toggle_button(is_open: bool, label: &'static str, theme: &Theme) -> Stateful<Div> {
    if !is_open {
        return kit::icon_button("sessions-search-toggle", "Search", label, theme);
    }
    let (hover, pressed) = (theme.hover, theme.active);
    crate::shell::ghost_button("sessions-search-toggle", theme.control.xs, true, label, theme)
        .rounded(theme.radius_md)
        .hover(move |style| style.bg(hover))
        .active(move |style| style.bg(pressed))
        .child(crate::shell::icon("Search", true, theme.icon.sm, theme.accent, theme.fg))
}
