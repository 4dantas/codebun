mod grouping;

use super::*;

impl ExtensionsScreen {
    pub(in super::super) fn mark(&self, extension: &Extension, large: bool, theme: &Theme) -> Div {
        let icon_size = if large { theme.icon.lg } else { theme.icon.md };
        let name = match extension.id.as_str() {
            "tool:lightpanda" => "Globe",
            "tool:codegraph" => "Network",
            "tool:rtk" => "Funnel",
            _ => match extension.kind {
                Kind::Mcp => extension.mcp_server.as_ref().map_or("Server", catalog::mcp_glyph),
                Kind::Skill => "Zap",
                Kind::Theme => "Palette",
                Kind::Icons => "Layers",
                Kind::Language => "FileCode",
                _ => extension.icon.as_deref().unwrap_or("Plug"),
            },
        };
        div()
            .size(if large { theme.control.md * ui::DETAIL_MARK_SCALE } else { theme.control.lg })
            .flex_shrink_0()
            .flex()
            .items_center()
            .justify_center()
            .rounded(if large { theme.radius_xl } else { theme.radius_md })
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.raised)
            .child(match &extension.engine {
                Some(engine) => ui::engine_mark(engine, icon_size.into(), theme),
                None => kit::icon(name, icon_size, theme.muted).into_any_element(),
            })
    }

    pub(super) fn tone(state: State) -> Tone {
        match state {
            State::Installing => Tone::Info,
            State::Enabled => Tone::Success,
            State::Attention | State::Unsupported => Tone::Warning,
            _ => Tone::Neutral,
        }
    }

    pub(super) fn row_action(&self, extension: &Extension, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if extension.kind == Kind::Skill {
            return None;
        }
        let locale = &self.shown.locale;
        let element = SharedString::from(extension.id.clone());
        if extension.mcp_server.is_some() && extension.installed() {
            let extension_id = extension.id.clone();
            let server_name = extension.name.clone();
            return Some(
                ui::button(
                    (element, 3usize),
                    pick(locale, "Testar", "Test"),
                    ButtonStyle {
                        variant: Variant::Secondary,
                        is_small: true,
                        is_disabled: self.is_server_testing(&server_name),
                        theme,
                    },
                    cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.select(&extension_id, cx);
                        this.tab = Tab::Details;
                        this.test_project_server(&server_name, cx);
                    }),
                )
                .into_any_element(),
            );
        }
        if extension.state == State::NotInstalled && extension.actions.install {
            let extension = extension.clone();
            let busy = self.pending.as_deref() == Some(extension.id.as_str());
            Some(
                ui::icon_button(
                    (element.clone(), 1usize),
                    IconButtonLabel {
                        name: "Download",
                        label: format!("{} {}", pick(locale, "Instalar", "Install"), extension.name),
                        is_disabled: busy,
                        theme,
                    },
                    cx.listener(move |this, _, window, cx| {
                        cx.stop_propagation();
                        this.select(&extension.id, cx);
                        this.request(&extension, Verb::Install, window, cx);
                    }),
                )
                .into_any_element(),
            )
        } else if extension.installed() && !catalog::tabs(extension).is_empty() {
            let id = extension.id.clone();
            Some(
                ui::icon_button(
                    (element.clone(), 2usize),
                    IconButtonLabel {
                        name: "Settings",
                        label: format!("{} {}", pick(locale, "Configurar", "Configure"), extension.name),
                        is_disabled: false,
                        theme,
                    },
                    cx.listener(move |this, _, _, cx| {
                        cx.stop_propagation();
                        this.select(&id, cx);
                        this.tab = Tab::Settings;
                        cx.notify();
                    }),
                )
                .into_any_element(),
            )
        } else {
            None
        }
    }

    pub(super) fn row(&self, extension: &Extension, is_selected: bool, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = &self.shown.locale;
        let hides_state_marker =
            extension.state == State::Enabled || (extension.state == State::NotInstalled && extension.actions.install);
        let (id, hover) = (extension.id.clone(), theme.hover);
        let element = SharedString::from(extension.id.clone());
        let action = self.row_action(extension, theme, cx);
        div()
            .id((element, 0usize))
            .w_full()
            .flex()
            .items_center()
            .gap(px(12.))
            .pl(SELECTABLE_ROW_LEFT_PADDING)
            .pr(px(12.))
            .py(px(8.))
            .border_l_2()
            .border_color(if is_selected { theme.accent } else { transparent_black() })
            .map(|this| match is_selected {
                true => this.bg(theme.chrome),
                false => this.hover(move |style| style.bg(hover)),
            })
            .on_click(cx.listener(move |this, _, window, cx| {
                this.select(&id, cx);
                this.list_focus.focus(window, cx);
            }))
            .when(!extension.description.is_empty(), |this| {
                this.tooltip(crate::design::key_badge::tooltip(extension.description.clone()))
            })
            .child(self.mark(extension, false, theme))
            .child(
                extension_row_title(extension, theme).children(
                    self.server_summary(extension)
                        .or_else(|| (!extension.description.is_empty()).then(|| extension.description.clone()))
                        .map(|summary| ui::line(summary, theme.muted, theme).truncate()),
                ),
            )
            .when(!hides_state_marker, |this| this.child(state_marker(extension, locale, theme)))
            .children(action)
    }

    pub(super) fn grouped_rows(
        &self,
        groups: &[CatalogGroup],
        current: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Vec<AnyElement> {
        let locale = &self.shown.locale;
        let mut rows = Vec::new();
        for group in groups {
            let action = match group.kind {
                Kind::Skill => Some(self.explore_skills_button(theme, cx)),
                kind => self.registry_group_actions(kind, theme, cx),
            };
            rows.push(group_heading(group.kind.group(locale), group.count(), action, theme));
            if group.is_loading {
                rows.push(skeletons::rows(group.kind, self.kind_filter.is_some(), locale, theme).into_any_element());
            }
            rows.extend(self.group_entries(group, current, theme, cx));
            if let Some(error) = &group.error {
                rows.push(div().px(px(12.)).child(ui::line(error.to_owned(), theme.warning, theme)).into_any_element());
            }
        }
        if groups.iter().all(|group| group.count() == Some(0)) {
            let title = pick(locale, "Nada encontrado", "Nothing found");
            let text = pick(locale, "Tente outro nome ou filtro.", "Try another name or filter.");
            rows.push(ui::empty(None, title, text, theme).into_any_element());
        }
        rows
    }

    fn group_entries(&self, group: &CatalogGroup, current: &str, theme: &Theme, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let locale = &self.shown.locale;
        let mut rows = Vec::with_capacity(group.entries.len());
        let mut previous_group = None;
        for extension in &group.entries {
            if group.kind == Kind::Mcp && extension.mcp_server.is_some() {
                let server_group = super::super::registry_controls::server_group(extension);
                if previous_group != Some(server_group) {
                    rows.push(
                        div()
                            .px(px(12.))
                            .pt(px(8.))
                            .child(ui::line(server_group.label(locale), theme.subtle, theme))
                            .into_any_element(),
                    );
                    previous_group = Some(server_group);
                }
            }
            rows.push(self.row(extension, extension.id == current, theme, cx).into_any_element());
        }
        rows
    }
}
