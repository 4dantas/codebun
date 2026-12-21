use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::Button;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

use super::catalog::{self, Extension, Filter, KINDS, Kind, State, Tab, Verb};
use super::ui::{self, Tone, Variant};
use super::registry_forms::McpForm;
use super::{ExtensionsScreen, ManagedToolKind, models, skeletons};

const SELECTABLE_ROW_LEFT_PADDING: Pixels = px(10.);

struct CatalogGroup<'a> {
    kind: Kind,
    entries: Vec<&'a Extension>,
    is_loading: bool,
    error: Option<String>,
}

impl CatalogGroup<'_> {
    fn count(&self) -> Option<usize> {
        if self.entries.is_empty() && (self.is_loading || self.error.is_some()) {
            return None;
        }
        Some(self.entries.len())
    }
}

impl ExtensionsScreen {
    pub(super) fn mark(&self, extension: &Extension, large: bool, theme: &Theme) -> Div {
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

    fn tone(state: State) -> Tone {
        match state {
            State::Installing => Tone::Info,
            State::Enabled => Tone::Success,
            State::Attention | State::Unsupported => Tone::Warning,
            _ => Tone::Neutral,
        }
    }

    fn row_action(&self, extension: &Extension, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if extension.kind == Kind::Skill {
            return None;
        }
        let locale = &self.shown.locale;
        let element = SharedString::from(extension.id.clone());
        if extension.mcp_server.is_some() && extension.installed() {
            let extension_id = extension.id.clone();
            let server_name = extension.name.clone();
            return Some(ui::button((element, 3usize), pick(locale, "Testar", "Test"), Variant::Secondary, true,
                self.is_server_testing(&server_name), theme, cx.listener(move |this, _, _, cx| {
                    cx.stop_propagation();
                    this.select(&extension_id, cx);
                    this.tab = Tab::Details;
                    this.test_project_server(&server_name, cx);
                })).into_any_element());
        }
        if extension.state == State::NotInstalled && extension.actions.install {
            let extension = extension.clone();
            let busy = self.pending.as_deref() == Some(extension.id.as_str());
            Some(
                ui::icon_button(
                    (element.clone(), 1usize),
                    "Download",
                    format!("{} {}", pick(locale, "Instalar", "Install"), extension.name),
                    busy,
                    theme,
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
                    "Settings",
                    format!("{} {}", pick(locale, "Configurar", "Configure"), extension.name),
                    false,
                    theme,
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

    fn row(&self, extension: &Extension, is_selected: bool, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = &self.shown.locale;
        let hides_state_marker = extension.state == State::Enabled || (extension.state == State::NotInstalled && extension.actions.install);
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
            .child(extension_row_title(extension, theme)
                .children(self.server_summary(extension).or_else(|| (!extension.description.is_empty()).then(|| extension.description.clone()))
                    .map(|summary| ui::line(summary, theme.muted, theme).truncate())))
            .when(!hides_state_marker, |this| this.child(state_marker(extension, locale, theme)))
            .children(action)
    }

    fn is_checking_installation(&self, entry: &Extension) -> bool {
        if entry.state != State::Checking || !catalog::matches(entry, Filter::All, self.kind_filter, &self.query) {
            return false;
        }
        match entry.kind {
            Kind::Agent => self.is_checking_agents,
            Kind::Tool => ManagedToolKind::of(&entry.id).is_some_and(|tool| self.tool(tool).pending.is_some()),
            _ => false,
        }
    }

    fn group_status(&self, kind: Kind, list: &[Extension]) -> (bool, Option<&str>) {
        match kind {
            Kind::Mcp => {
                let includes_suggestions = self.filter != Filter::Installed;
                let is_loading = self.mcp.is_loading() || (includes_suggestions && self.discovery.is_loading());
                let error = self.mcp.registry_error.as_deref().or_else(|| self.discovery.error.as_deref().filter(|_| includes_suggestions));
                (is_loading, error)
            }
            Kind::Language => (self.language_servers.is_loading(), self.language_servers.error.as_deref()),
            Kind::Skill if self.filter != Filter::Available => (self.skills.is_loading_installed(), self.skills.registry_error.as_deref()),
            Kind::Agent | Kind::Tool if self.filter == Filter::Installed => {
                (list.iter().any(|entry| entry.kind == kind && self.is_checking_installation(entry)), None)
            }
            _ => (false, None),
        }
    }

    fn catalog_groups<'a>(&self, list: &'a [Extension]) -> Vec<CatalogGroup<'a>> {
        let shown = catalog::filtered_display_order(list, self.filter, self.kind_filter, &self.query);
        let mut groups = Vec::new();
        for kind in KINDS.into_iter().filter(|kind| self.kind_filter.is_none_or(|selected| selected == *kind)) {
            let entries: Vec<_> = shown.iter().map(|&index| &list[index]).filter(|entry| entry.kind == kind).collect();
            let (is_pending, error) = self.group_status(kind, list);
            let is_loading = entries.is_empty() && is_pending;
            let show_catalog = kind == Kind::Skill && self.query.is_empty() && self.kind_filter.is_none() && self.filter != Filter::Installed;
            let show_mcp_actions = kind == Kind::Mcp && self.kind_filter == Some(Kind::Mcp);
            if !entries.is_empty() || is_loading || error.is_some() || show_catalog || show_mcp_actions {
                groups.push(CatalogGroup { kind, entries, is_loading, error: error.map(str::to_owned) });
            }
        }
        groups
    }

    fn grouped_rows(&self, groups: &[CatalogGroup], current: &str, theme: &Theme, cx: &mut Context<Self>) -> Vec<AnyElement> {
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
            let mut previous_group = None;
            for extension in &group.entries {
                if group.kind == Kind::Mcp && extension.mcp_server.is_some() {
                    let server_group = super::registry_controls::server_group(extension);
                    if previous_group != Some(server_group) {
                        rows.push(div().px(px(12.)).pt(px(8.)).child(ui::line(server_group.label(locale), theme.subtle, theme)).into_any_element());
                        previous_group = Some(server_group);
                    }
                }
                rows.push(self.row(extension, extension.id == current, theme, cx).into_any_element());
            }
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

    fn registry_group_actions(&self, kind: Kind, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let locale = &self.shown.locale;
        let add = match kind {
            Kind::Mcp => self.add_mcp_server_button(locale, theme, cx),
            Kind::Agent => return Some(self.add_registry_agent_button(locale, theme, cx)),
            _ => return None,
        };
        let refresh = ui::icon_button(
            "refresh-mcp-registry",
            "RefreshCw",
            pick(locale, "Atualizar lista", "Refresh list"),
            false,
            theme,
            cx.listener(|this, _, _, cx| {
                this.reload_mcp_registry(cx);
                this.reload_discovery(cx);
            }),
        );
        Some(div().flex().items_center().child(refresh).child(add).into_any_element())
    }

    fn add_registry_agent_button(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        ui::icon_button(
            "agent-registry-add",
            "Plus",
            pick(locale, "Adicionar do registro ACP", "Add from the ACP registry"),
            false,
            theme,
            cx.listener(|this, _, window, cx| this.open_agent_registry(window, cx)),
        )
        .into_any_element()
    }

    fn add_mcp_server_button(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        ui::icon_button(
            "mcp-add",
            "Plus",
            pick(locale, "Adicionar servidor MCP", "Add MCP server"),
            false,
            theme,
            cx.listener(|this, _, window, cx| this.open_mcp_dialog(McpForm::default(), window, cx)),
        )
        .into_any_element()
    }

    pub(super) fn kind_filter_menu(&self, locale: &str, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let weak = cx.weak_entity();
        let options: Vec<(Option<Kind>, &'static str)> = std::iter::once((None, pick(locale, "Todos os tipos", "All types")))
            .chain(KINDS.iter().map(|kind| (Some(*kind), kind.group(locale))))
            .collect();
        let label = options.iter().find(|(kind, _)| *kind == self.kind_filter).map_or("", |(_, label)| *label);
        let current = self.kind_filter;
        Button::new("kind-filter")
            .small()
            .label(label)
            .dropdown_caret(true)
            .tooltip(pick(locale, "Filtrar por tipo", "Filter by type"))
            .dropdown_menu(move |menu, _, _| {
                options.iter().fold(menu, |menu, (kind, label)| {
                    let (weak, kind) = (weak.clone(), *kind);
                    menu.item(PopupMenuItem::new(*label).checked(kind == current).on_click(move |_, window, cx| {
                        let _ = weak.update(cx, |this, cx| {
                            this.change_kind(kind, window, cx);
                            cx.notify();
                        });
                    }))
                })
            })
    }

    fn sidebar_filters(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = self.shown.locale.clone();
        let weak = cx.weak_entity();
        const FILTERS: [Filter; 3] = [Filter::Installed, Filter::Available, Filter::All];
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .p(px(12.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                div()
                    .flex()
                    .items_center()
                    .justify_between()
                    .gap(px(8.))
                    .child(kit::page_header(pick(&locale, "Extensões", "Extensions"), theme).w_auto().mb_0())
                    .child(self.kind_filter_menu(&locale, cx)),
            )
            .child(kit::search_input(&self.search, theme))
            .child(div().flex().child(ui::segmented(
                "filter",
                &[
                    pick(&locale, "Instaladas", "Installed"),
                    pick(&locale, "Disponíveis", "Available"),
                    pick(&locale, "Todas", "All"),
                ],
                FILTERS.iter().position(|filter| *filter == self.filter).unwrap_or(2),
                theme,
                move |filter_index, _, cx| {
                    let _ = weak.update(cx, |this, cx| {
                        this.filter = FILTERS[filter_index];
                        cx.notify();
                    });
                },
            )))
    }

    fn sidebar(&self, groups: &[CatalogGroup], current: &str, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let rows = self.grouped_rows(groups, current, theme, cx);
        div()
            .w(px(352.))
            .h_full()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .bg(theme.surface)
            .border_r_1()
            .border_color(theme.line_subtle)
            .child(self.sidebar_filters(theme, cx))
            .child(
                div()
                    .id("extension-rows")
                    .track_focus(&self.list_focus)
                    .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| {
                        this.rove(&event.keystroke.key, window, cx)
                    }))
                    .flex_1()
                    .min_h_0()
                    .overflow_y_scroll()
                    .py(px(4.))
                    .children(rows),
            )
    }

    fn header(&self, extension: &Extension, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let buttons = self.extension_header_actions(extension, theme, cx);
        div().flex().items_start().gap(px(16.)).child(self.mark(extension, true, theme)).child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .gap(px(8.))
                        .child(kit::page_header(extension.name.clone(), theme).w_auto().min_w_0().min_h_0().mb_0())
                        .children(extension.version.clone().map(|version| {
                            ui::line(version, theme.subtle, theme).font_family(theme.mono.clone())
                        })),
                )
                .when(!extension.publisher.is_empty(), |header| header.child(ui::line(extension.publisher.clone(), theme.subtle, theme)))
                .child(div().text_color(theme.muted).child(extension.description.clone()))
                .child(buttons)
                .children(extension.problem.clone().map(|problem| ui::line(problem, theme.warning, theme))),
        )
    }

    fn extension_header_actions(&self, extension: &Extension, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let installing = extension.state == State::Installing;
        let busy = self.pending.as_deref() == Some(extension.id.as_str());
        let mut buttons = div().mt(px(8.)).flex().flex_wrap().items_center().gap(px(8.));
        if extension.state == State::Checking {
            buttons = buttons.child(ui::skeleton(Some(96.), 28.));
        } else {
            for (verb, primary) in catalog::header_verbs(extension) {
                let target = extension.clone();
                let id = if verb == Verb::Cancel { Verb::Install } else { verb };
                buttons = buttons.child(ui::button(
                    ("verb", id as usize),
                    catalog::verb_label(extension.kind, verb, locale),
                    if primary { Variant::Primary } else { Variant::Secondary },
                    true,
                    busy,
                    theme,
                    cx.listener(move |this, event: &ClickEvent, window, cx| {
                        if catalog::should_activate(verb, event.click_count()) {
                            this.request(&target, verb, window, cx);
                        }
                    }),
                ));
            }
            if installing
                || matches!(extension.state, State::Attention | State::Unsupported | State::Disabled)
            {
                buttons = buttons.child(ui::badge(catalog::state_label(extension, locale), Self::tone(extension.state), theme));
            }
            if let Some((received, total)) = extension.progress.filter(|_| installing) {
                buttons = buttons.child(install_progress(received, total, locale, theme));
            }
        }
        buttons
    }

    fn tab_strip(&self, extension: &Extension, current: Tab, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let locale = &self.shown.locale;
        div().flex().gap(px(4.)).border_b_1().border_color(theme.line_subtle).children(
            catalog::tabs(extension).iter().map(|&tab| {
                let label = match tab {
                    Tab::Details => pick(locale, "Detalhes", "Details"),
                    Tab::Settings => pick(locale, "Configurações", "Settings"),
                    Tab::Models => pick(locale, "Modelos", "Models"),
                };
                let is_current_tab = tab == current;
                let foreground = theme.fg;
                div()
                    .id(("tab", tab as usize))
                    .h(theme.control.md)
                    .px(px(12.))
                    .flex()
                    .items_center()
                    .border_b_2()
                    .border_color(if is_current_tab { theme.accent } else { theme.app.opacity(0.) })
                    .text_size(theme.text_sm.size)
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(if is_current_tab { theme.fg } else { theme.muted })
                    .hover(move |style| style.text_color(foreground))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.tab = tab;
                        cx.notify();
                    }))
                    .child(label)
            }),
        )
    }

    fn detail(&mut self, extension: &Extension, window: &mut Window, cx: &mut Context<Self>) -> Stateful<Div> {
        if extension.kind == Kind::Skill {
            return self.skill_details(extension, cx);
        }
        let tabs = catalog::tabs(extension);
        let current = if tabs.contains(&self.tab) { self.tab } else { Tab::Details };
        if current != Tab::Models {
            self.models = None;
        }
        let content = match current {
            Tab::Details => self.render_extension_details(extension, cx),
            Tab::Models => match extension.engine.clone() {
                Some(engine) => {
                    if self.models.as_ref().is_none_or(|(held, _)| *held != engine) {
                        let (model, of) = (self.model.clone(), engine.clone());
                        let view = cx.new(|cx| models::Models::new(model, of, cx));
                        cx.subscribe_in(&view, window, |screen, _, requested: &models::InstallRequested, window, cx| {
                            screen.install_agent(&requested.0, window, cx)
                        })
                        .detach();
                        self.models = Some((engine, view));
                    }
                    div().children(self.models.as_ref().map(|(_, view)| view.clone()))
                }
                None => div(),
            },
            Tab::Settings => self.settings(extension, window, cx),
        };
        let head = self.header(extension, cx);
        let repository = if current == Tab::Details { self.repository_panel(extension, &Theme::global(cx).clone(), cx) } else { None };
        let strip = (!tabs.is_empty()).then(|| self.tab_strip(extension, current, cx));
        kit::page(
            "extension-detail",
            kit::READABLE_PAGE_WIDTH,
            div()
                .flex()
                .flex_col()
                .gap(px(16.))
                .child(head)
                .children(strip)
                .children(repository)
                .child(content),
        )
        .flex_1()
        .min_w_0()
    }
}

impl Render for ExtensionsScreen {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.shown.locale.clone();
        if self.kind_filter == Some(Kind::Skill) {
            return self.skill_browser(window, cx);
        }
        ui::placeholder(&mut self.last_placeholder, &self.search, pick(&locale, "Buscar extensões", "Search extensions"), window, cx);
        let list = self.list(cx);
        let groups = self.catalog_groups(&list);
        let mut shown = groups.iter().flat_map(|group| group.entries.iter().copied());
        let extension = shown.clone().find(|extension| extension.id == self.selected).or_else(|| shown.next());
        let is_loading = groups.iter().any(|group| group.is_loading);
        let sidebar = self.sidebar(&groups, extension.map_or("", |entry| &entry.id), cx);
        self.follow_repository(extension, cx);
        let detail = extension.map(|entry| self.detail(entry, window, cx)).or_else(|| is_loading.then(|| skeletons::details(&theme)));
        div().size_full().flex().bg(theme.app).child(sidebar).children(detail)
    }
}

fn extension_row_title(extension: &Extension, theme: &Theme) -> Div {
    div()
        .flex_1()
        .min_w_0()
        .flex()
        .flex_col()
        .child(
            div()
                .flex()
                .items_center()
                .gap(px(8.))
                .min_w_0()
                .child(div().id("extension-name").min_w_0().truncate().font_weight(FontWeight::MEDIUM)
                    .tooltip(crate::design::key_badge::tooltip(extension.name.clone())).child(extension.name.clone()))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_size(theme.text_xs.size)
                        .text_color(theme.subtle)
                        .child(extension.publisher.clone()),
                ),
        )
}

fn state_marker(extension: &Extension, locale: &str, theme: &Theme) -> AnyElement {
    match extension.state {
        State::Checking => ui::skeleton(Some(14.), 12.).into_any_element(),
        state => {
            let (glyph, color) = match state {
                State::Installing => ("Download", theme.info),
                State::Attention | State::Unsupported => ("TriangleAlert", theme.warning),
                State::NotInstalled => ("CircleDashed", theme.subtle),
                _ if extension.kind == Kind::Agent => ("Unplug", theme.subtle),
                _ => ("Pause", theme.subtle),
            };
                div()
                    .id(SharedString::from(format!("state-{}", extension.id)))
                    .flex_shrink_0()
                    .tooltip(crate::design::key_badge::tooltip(state_hint(extension, locale)))
                    .child(kit::icon(glyph, theme.icon.sm, color))
                .into_any_element()
        }
    }
}

fn state_hint(extension: &Extension, locale: &str) -> String {
    let language_problem = extension.problem.clone().filter(|_| extension.kind == Kind::Language);
    language_problem.unwrap_or_else(|| catalog::state_label(extension, locale).to_owned())
}

fn group_heading(title: &'static str, count: Option<usize>, action: Option<AnyElement>, theme: &Theme) -> AnyElement {
    div()
        .h(theme.control.sm)
        .flex_shrink_0()
        .px(px(12.))
        .flex()
        .items_center()
        .gap(px(8.))
        .text_size(theme.text_sm.size)
        .font_weight(FontWeight::MEDIUM)
        .text_color(theme.muted)
        .child(title)
        .children(count.map(|count| {
            div()
                .font_family(theme.mono.clone())
                .text_size(theme.text_xs.size)
                .text_color(theme.subtle)
                .child(count.to_string())
        }))
        .child(div().flex_1())
        .children(action)
        .into_any_element()
}

fn install_progress(received: f64, total: Option<f64>, locale: &str, theme: &Theme) -> Div {
    let received_mb = catalog::megabytes(received);
    let text = match total {
        Some(total) => {
            format!("{received_mb} {} {} MB", pick(locale, "de", "of"), catalog::megabytes(total))
        }
        None => format!("{received_mb} MB"),
    };
    let fraction = total.map_or(1. / 3., |total| (received / total).clamp(0., 1.) as f32);
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(
                div()
                    .w(px(128.))
                    .h(px(6.))
                    .rounded(theme.radius_pill)
                    .bg(theme.hover)
                    .child(div().h_full().w(relative(fraction)).rounded(theme.radius_pill).bg(theme.accent)),
            )
            .child(ui::line(text, theme.muted, theme).font_family(theme.mono.clone()))
}

#[cfg(test)]
mod tests {
    use super::{ExtensionsScreen, Filter, Kind, Theme};
    use crate::host::{bridge::Bridge, model::Model};
    use gpui_kit::{App, AppContext as _, WindowOptions, platform};
    use serde_json::json;
    use std::time::Duration;

    fn pending_groups(screen: &ExtensionsScreen, cx: &App) -> Vec<Kind> {
        let list = screen.list(cx);
        screen.catalog_groups(&list).into_iter().filter(|group| group.is_loading).map(|group| group.kind).collect()
    }

    fn check_initial_filters(screen: &mut ExtensionsScreen, cx: &App) {
        assert_eq!(pending_groups(screen, cx), [Kind::Mcp, Kind::Skill, Kind::Language]);
        screen.filter = Filter::Available;
        assert_eq!(pending_groups(screen, cx), [Kind::Mcp, Kind::Language]);
        screen.kind_filter = Some(Kind::Theme);
        assert!(pending_groups(screen, cx).is_empty());
        screen.filter = Filter::Installed;
        screen.kind_filter = Some(Kind::Tool);
        assert_eq!(pending_groups(screen, cx), [Kind::Tool]);
        screen.kind_filter = Some(Kind::Mcp);
        let list = screen.list(cx);
        let groups = screen.catalog_groups(&list);
        assert_eq!(groups.len(), 1);
        assert!(groups[0].is_loading);
        assert_eq!(groups[0].count(), None);
    }

    #[test]
    fn catalog_waits_only_for_sources_that_can_affect_the_active_filter() {
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge.clone(), inbound, cx));
            let (_, screen) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let screen = cx.new(|cx| ExtensionsScreen::new(model, window, cx));
                screen.update(cx, |screen, cx| check_initial_filters(screen, cx));
                screen
            }).unwrap();
            bridge.reply_to_test_request(&requests, "skillRegistryList", json!({"error":"offline"}));
            bridge.reply_to_test_request(&requests, "mcpRegistryList", json!({"result":{"servers":[]}}));
            cx.spawn(async move |cx| {
                cx.background_executor().timer(Duration::from_millis(100)).await;
                cx.update(|cx| {
                    screen.update(cx, |screen, cx| {
                        let list = screen.list(cx);
                        assert_eq!(screen.catalog_groups(&list)[0].count(), Some(0));
                        screen.filter = Filter::All;
                        assert_eq!(pending_groups(screen, cx), [Kind::Mcp]);
                        screen.kind_filter = None;
                        let groups = screen.catalog_groups(&list);
                        let skills = groups.iter().find(|group| group.kind == Kind::Skill).unwrap();
                        assert_eq!(skills.error.as_deref(), Some("offline"));
                        assert!(!skills.is_loading);
                        assert_eq!(skills.count(), None);
                    });
                    done.send(()).unwrap();
                    cx.quit();
                });
            }).detach();
        });
        finished.try_recv().unwrap();
    }
}
