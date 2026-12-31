use super::*;

pub(super) fn menu_glyph(name: &str, theme: &Theme) -> Option<Icon> {
    Some(Icon::default().path(kit::icon_path(name)).with_size(theme.icon.md))
}

pub(super) fn view_submenu(
    menu: PopupMenu,
    ViewMenuState { model, view_menu, locale }: ViewMenuState<'_>,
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
                entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, label_pt, label_en), hint: keys, icon: icon_or_check_mark(icon, shown) }, move |_, cx| toggle(&model, cx)).checked(shown),
            );
        }
        submenu = submenu.separator().item(PopupMenuItem::label(pick(locale, "Ir para", "Go to")));
        for view in views {
            let model = model.clone();
            let keys = view.shortcut.map(|keys| keys.replace(' ', "+")).unwrap_or_default();
            let current = view.id == ui.view;
            submenu = submenu.item(
                entry_with_icon_size(icon_size, MenuLabel { label: view.label, hint: keys, icon: icon_or_check_mark(&view.icon, current) }, move |_, cx| navigate(&model, &view.id, cx)).checked(current),
            );
        }
        let model = model.clone();
        submenu.separator().item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Alternar tema claro / escuro", "Toggle light / dark theme"), hint: "", icon: Some("Palette") }, move |window, cx| {
            run_command(&model, "setTheme", theme_toggle.clone(), WindowScope { window, cx })
        }))
    })
}

pub(super) fn help_submenu(
    menu: PopupMenu,
    model: &Entity<Model>,
    locale: &'static str,
    WindowScope { window, cx }: WindowScope<'_, Context<'_, PopupMenu>>,
) -> PopupMenu {
    let model = model.clone();
    menu.submenu_with_icon(menu_glyph("CircleHelp", Theme::global(cx)), pick(locale, "Ajuda", "Help"), window, cx, move |submenu, _, cx| {
        let icon_size = Theme::global(cx).icon.md;
        let (help_model, update_model, reload_model, about_model) = (model.clone(), model.clone(), model.clone(), model.clone());
        with_menu_width(submenu)
            .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Comandos e atalhos", "Commands and shortcuts"), hint: "/help", icon: Some("SquareSlash") }, move |window, cx| {
                let then = help_model.clone();
                run_then(ShellRequest { model: &help_model, name: "submit", input: json!({ "text": "/help" }) }, window, cx, move |_, cx| navigate(&then, "agent", cx));
            }))
            .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Atualizar agentes", "Update agents"), hint: "", icon: Some("ArrowUp") }, move |window, cx| {
                run_command(&update_model, "agentUpdate", Value::Null, WindowScope { window, cx })
            }))
            .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Recarregar a interface", "Reload the interface"), hint: "", icon: Some("RefreshCw") }, move |window, cx| {
                reload(&reload_model, window, cx)
            }))
            .separator()
            .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Sobre o CodeBun", "About CodeBun"), hint: "", icon: Some("Info") }, move |_, cx| {
                about_model.update(cx, |model, cx| {
                    model.set_ui(cx, |ui| {
                        ui.view = "settings".into();
                        ui.settings_section = Some("about".into());
                    })
                })
            }))
    })
}

impl TitleBarCallbacks {
    pub(super) fn file_entries(self, menu: PopupMenu, model: &Entity<Model>, locale: &'static str, icon_size: Pixels) -> PopupMenu {
        let (session_model, window_model, file_model, workspace_model) = (model.clone(), model.clone(), model.clone(), model.clone());
        menu.item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Nova sessão", "New session"), hint: "", icon: Some("Plus") }, move |window, cx| new_session(&session_model, window, cx)))
            .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Nova janela", "New window"), hint: "Ctrl+Shift+N", icon: Some("AppWindow") }, move |window, cx| {
                run_command(&window_model, "windowNew", Value::Null, WindowScope { window, cx })
            }))
            .separator()
            .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Abrir…", "Open…"), hint: "Ctrl+O", icon: Some("FileText") }, move |window, cx| {
                (self.pick_file)(&file_model, window, cx)
            }))
            .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Abrir projeto…", "Open project…"), hint: "Ctrl+Shift+O", icon: Some("FolderOpen") }, move |window, cx| {
                run_command(&workspace_model, "workspacePick", Value::Null, WindowScope { window, cx })
            }))
    }

    pub(super) fn open_recent_submenu(
        self,
        menu: PopupMenu,
        RecentMenu { model, recent, locale }: RecentMenu<'_>,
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
                submenu = submenu.item(entry_with_icon_size(icon_size, MenuLabel { label: recent_entry.name, hint: recent_entry.place, icon: Some(icon) }, move |window, cx| {
                    run_command(&model, "workspaceOpen", json!({ "path": path }), WindowScope { window, cx })
                }));
            }
            if recent.len() > RECENT_IN_SUBMENU {
                let model = model.clone();
                submenu = submenu.separator().item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Mais…", "More…"), hint: "", icon: None }, move |_, cx| {
                    (self.open_recent)(&model, cx)
                }));
            }
            submenu
        })
    }

    pub(super) fn search_entries(
        self,
        menu: PopupMenu,
        model: &Entity<Model>,
        locale: &'static str,
        icon_size: Pixels,
    ) -> PopupMenu {
        let (palette_model, files_model) = (model.clone(), model.clone());
        menu.item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Paleta de comandos", "Command palette"), hint: "Ctrl+K", icon: Some("Search") }, move |_, cx| {
            palette_model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true))
        }))
        .item(entry_with_icon_size(icon_size, MenuLabel { label: pick(locale, "Ir para arquivo…", "Go to file…"), hint: "Ctrl+P", icon: Some("Files") }, move |_, cx| {
            (self.open_files)(&files_model, cx)
        }))
    }
}
