use crate::design::WindowScope;
use crate::screens::extensions::catalog::ExtensionMetadata;
use crate::screens::extensions::ui::{ButtonStyle, IconButtonLabel, SegmentSelection};
use super::*;
use crate::design::{format::compact, kit, theme::Theme};
use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::Button;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::prelude::FluentBuilder as _;
use ui::Variant;

const SIDEBAR_WIDTH: Pixels = px(352.);

struct SkillEntry<'a> {
    index: usize,
    entry: &'a Extension,
    selected: &'a str,
}

impl ExtensionsScreen {
    pub(in crate::screens::extensions) fn explore_skills_button(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        ui::button(
            "explore-skills",
            pick(&self.shown.locale, "Explorar catálogo", "Explore catalog"),
            ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: false, theme },
            cx.listener(|screen, _, window, cx| screen.change_kind(Some(Kind::Skill), window, cx)),
        )
        .into_any_element()
    }

    fn skill_rankings(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let locale = &self.shown.locale;
        let labels = [
            pick(locale, "Populares", "Popular"),
            pick(locale, "Em tendência", "Trending"),
            pick(locale, "Em alta", "Hot"),
            pick(locale, "Oficiais", "Official skills"),
        ];
        let ranking = self.skills.ranking;
        let screen = cx.weak_entity();
        Button::new("skill-ranking").small().label(labels[ranking]).dropdown_caret(true).dropdown_menu(move |menu, _, _| {
            labels.iter().enumerate().fold(menu, |menu, (index, label)| {
                let screen = screen.clone();
                menu.item(PopupMenuItem::new(*label).checked(index == ranking).on_click(move |_, _, cx| {
                    let _ = screen.update(cx, |screen, cx| {
                        screen.skills.ranking = index;
                        screen.search_skills(cx);
                    });
                }))
            })
        })
    }

    fn skill_filters(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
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
                    .child(kit::page_header(pick(locale, "Extensões", "Extensions"), theme).w_auto().mb_0())
                    .child(self.kind_filter_menu(locale, cx)),
            )
            .child(kit::search_input(&self.search, theme))
            .child(self.skill_source_controls(theme, cx))
            .when(!self.skills.is_local, |filters| {
                filters.child(
                    div()
                        .flex()
                        .items_center()
                        .justify_between()
                        .when(self.query.trim().is_empty(), |row| row.child(self.skill_rankings(cx)))
                        .child(ui::line("skills.sh", theme.subtle, theme)),
                )
            })
    }

    fn skill_source_controls(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let screen = cx.weak_entity();
        let tabs = ui::segmented(
            SegmentSelection {
                id: "skill-source",
                labels: &[pick(locale, "Explorar", "Explore"), pick(locale, "Instaladas", "Installed")],
                selected: usize::from(self.skills.is_local),
            },
            theme,
            move |index, _, cx| {
                let _ = screen.update(cx, |screen, cx| {
                    screen.skills.is_local = index == 1;
                    screen.search_skills(cx);
                });
            },
        );
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(tabs)
            .child(div().flex_1())
            .child(self.skill_refresh_control(theme, cx))
            .child(ui::icon_button(
                "import-skill",
                IconButtonLabel {
                    name: "Plus",
                    label: pick(locale, "Importar pasta da skill", "Import skill folder"),
                    is_disabled: self.pending.is_some(),
                    theme,
                },
                cx.listener(|screen, _, window, cx| screen.choose_skill_folder(window, cx)),
            ))
    }

    fn skill_refresh_control(&self, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let locale = &self.shown.locale;
        if self.skills.is_refreshing_list() {
            return div().id("refreshing-skills").size(theme.control.xs).flex().items_center().justify_center()
                .role(Role::Status).aria_label(pick(locale, "Carregando…", "Loading…"))
                .child(Spinner::new().xsmall().color(theme.muted))
                .into_any_element();
        }
        ui::icon_button(
            "refresh-skills",
            IconButtonLabel {
                name: "RefreshCw",
                label: pick(locale, "Atualizar lista", "Refresh list"),
                is_disabled: self.skills.is_loading_list(),
                theme,
            },
            cx.listener(|screen, _, _, cx| {
                screen.request_repository(true, cx);
                screen.reload_skills(cx);
                screen.reset_skill_listing(true, cx);
            }),
        ).into_any_element()
    }

    fn skill_row(
        &self,
        SkillEntry { index, entry, selected }: SkillEntry<'_>,
        theme: &Theme,
        owner: WeakEntity<Self>,
    ) -> Stateful<Div> {
        let key = entry.id.clone();
        let active = key == selected;

        let hover = theme.hover;
        let subtitle = if entry.description.is_empty() { text_or_local(&entry.publisher, &self.shown.locale) } else { entry.description.clone() };
        let count = self.skills.entries.get(index).and_then(|record| record["installs"].as_f64());
        div()
            .id(("skill-row", index))
            .when(!entry.description.is_empty(), |row| row.tooltip(crate::design::key_badge::tooltip(format!("{}\n{}", entry.publisher, entry.description))))
            .w_full()
            .flex()
            .items_center()
            .gap(px(10.))
            .px(px(12.))
            .h(ui::SKILL_ROW_HEIGHT)
            .border_l_2()
            .border_color(if active { theme.accent } else { transparent_black() })
            .when(active, |row| row.bg(theme.chrome))
            .when(!active, |row| row.hover(move |row| row.bg(hover)))
            .on_click(move |_, window, cx| {
                let _ = owner.update(cx, |screen, cx| {
                    screen.select(&key, cx);
                    screen.list_focus.focus(window, cx);
                });
            })
            .child(self.mark(entry, false, theme))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().truncate().font_weight(FontWeight::MEDIUM).child(entry.name.clone()))
                    .child(ui::line(subtitle, theme.muted, theme).truncate()),
            )
            .children(count.map(|count| ui::line(format!("↓ {}", compact(count, &self.shown.locale)), theme.subtle, theme)))
            .when(entry.installed(), |row| {
                row.child(kit::icon(
                    if entry.state == State::Disabled { "Pause" } else { "Check" },
                    theme.icon.sm,
                    if entry.state == State::Disabled { theme.subtle } else { theme.success },
                ))
            })
    }

    fn skill_rows(&self, rows: Vec<Extension>, selected: String, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let owner = cx.weak_entity();
        let list = uniform_list("skill-catalog", rows.len(), move |range, _, cx| {
            let Some(screen) = owner.upgrade() else { return Vec::new() };
            let screen = screen.read(cx);
            let theme = Theme::global(cx);
            range
                .map(|index| {
                    let entry = &rows[index];
                    screen.skill_row(SkillEntry { index, entry, selected: &selected }, theme, owner.clone())
                })
                .collect()
        })
        .track_scroll(&self.skills.scroll)
        .size_full();
        div()
            .id("skill-list")
            .w_full()
            .flex_1()
            .min_h_0()
            .track_focus(&self.list_focus)
            .on_key_down(cx.listener(|screen, event: &KeyDownEvent, window, cx| {
                let delta = match event.keystroke.key.as_str() {
                    "up" => -1,
                    "down" => 1,
                    _ => return,
                };
                let rows = screen.skills.listing(&screen.query);
                if rows.is_empty() {
                    return;
                }
                let current = rows.iter().position(|entry| entry.id == screen.selected).unwrap_or_default();
                let next = (current as isize + delta).rem_euclid(rows.len() as isize) as usize;
                screen.select(&rows[next].id, cx);
                screen.skills.scroll.scroll_to_item(next, ScrollStrategy::Nearest);
                window.prevent_default();
                cx.stop_propagation();
            }))
            .child(list)
    }

    fn skill_feedback(&self, empty: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let mut feedback = div().flex().flex_col().gap(px(8.)).p(px(10.));
        if let Some(error) = &self.skills.registry_error {
            feedback = feedback.child(ui::line(error.clone(), theme.warning, theme));
            if self.skills.is_local {
                return feedback;
            }
        }
        if self.skills.is_loading_list() && !self.skills.is_refreshing_list() {
            return feedback.p_0().child(skeletons::rows(Kind::Skill, empty, locale, theme));
        }
        if let Some(error) = &self.skills.catalog_error {
            return feedback.child(ui::line(error.clone(), theme.warning, theme)).child(ui::button(
                "retry-catalog",
                pick(locale, "Tentar novamente", "Try again"),
                ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: false, theme },
                cx.listener(|screen, _, _, cx| screen.load_skill_page(true, cx)),
            ));
        }
        if empty {
            let hint = if !self.skills.is_local && self.query.trim().chars().count() == 1 {
                pick(locale, "Digite pelo menos dois caracteres.", "Enter at least two characters.")
            } else if self.skills.is_local && self.query.is_empty() {
                pick(locale, "Explore o catálogo ou importe uma pasta.", "Explore the catalog or import a folder.")
            } else {
                pick(locale, "Tente outro nome ou filtro.", "Try another name or filter.")
            };
            feedback = feedback.child(ui::empty(None, pick(locale, "Nada encontrado", "Nothing found"), hint, theme));
        }
        if self.skills.stale {
            feedback = feedback.child(ui::line(pick(locale, "Exibindo resultados salvos.", "Showing cached results."), theme.warning, theme));
        }
        feedback.when(self.skills.next_page.is_some(), |panel| {
            panel.child(ui::button(
                "more-skills",
                pick(locale, "Carregar mais", "Load more"),
                ButtonStyle { variant: Variant::Secondary, is_small: true, is_disabled: false, theme },
                cx.listener(|screen, _, _, cx| screen.load_skill_page(false, cx)),
            ))
        })
    }

    pub(in crate::screens::extensions) fn skill_browser(&mut self, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let placeholder = if self.skills.is_local {
            pick(&self.shown.locale, "Buscar instaladas", "Search installed skills")
        } else {
            pick(&self.shown.locale, "Buscar no skills.sh", "Search skills.sh")
        };
        ui::placeholder(&mut self.last_placeholder, &self.search, placeholder, WindowScope { window, cx });
        let mut rows = self.skills.listing(&self.query);
        self.repositories.fill_descriptions(&mut rows);
        let selected = rows.iter().find(|entry| entry.id == self.selected).or_else(|| rows.first());
        self.follow_repository(selected.filter(|_| self.skills.import_path.is_none()), cx);
        let current = selected.map(|entry| entry.id.clone()).unwrap_or_default();
        let details = if let Some(path) = &self.skills.import_path {
            let name = self.skills.preview.content["name"].as_str().unwrap_or("SKILL.md");
            Some(self.skill_details(
                &Extension::new("import".into(), Kind::Skill, ExtensionMetadata { name, publisher: path, description: "" }),
                cx,
            ))
        } else {
            selected.map(|entry| self.skill_details(entry, cx)).or_else(|| self.skills.is_loading_list().then(|| skeletons::details(&theme)))
        };
        let empty = rows.is_empty();
        let sidebar = div()
            .w(SIDEBAR_WIDTH)
            .h_full()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .bg(theme.surface)
            .border_r_1()
            .border_color(theme.line_subtle)
            .child(self.skill_filters(&theme, cx))
            .when(!empty, |panel| panel.child(self.skill_rows(rows, current, cx)))
            .child(self.skill_feedback(empty, &theme, cx));
        div().size_full().flex().bg(theme.app).child(sidebar).children(details)
    }
}

fn text_or_local(description: &str, locale: &str) -> String {
    if description.is_empty() { pick(locale, "Local", "Local").to_owned() } else { description.to_owned() }
}
