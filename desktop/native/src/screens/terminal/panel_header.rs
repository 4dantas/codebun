use gpui_kit::component::button::Button;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::Sizable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;

use super::{TerminalInfo, TerminalPanel, tab_terminals};

use crate::screens::find_feature_screen;
use crate::shell::views::{feature_manifests, is_feature_on, localized_feature_text};

const PROJECT_PICKER_MAX_WIDTH: Pixels = px(160.);
const PROJECT_PICKER_HEADER_FRACTION: f32 = 0.2;

#[derive(Clone, Debug, PartialEq)]
pub(super) struct FeaturePanelTab {
    pub(super) id: &'static str,
    label: SharedString,
    icon: SharedString,
}

pub(super) fn read_feature_tabs(snapshot: &Value, selected: Option<&str>, locale: &str) -> Vec<FeaturePanelTab> {
    feature_manifests(snapshot).filter_map(|(id, manifest)| {
        let screen = find_feature_screen(id)?;
        let panel = &manifest["panel"];
        if screen.panel.is_none()
            || panel["onDemand"] == true && selected != Some(id)
            || !is_feature_on(snapshot, id, manifest["requiresEnabledFlag"] == true)
        {
            return None;
        }
        Some(FeaturePanelTab {
            id: screen.id,
            label: localized_feature_text(&panel["label"], locale)?.into(),
            icon: panel["icon"].as_str()?.into(),
        })
    }).collect()
}

struct FixedTab<'a> {
    id: &'static str,
    label: SharedString,
    icon: &'a str,
    shows_label: bool,
}

impl TerminalPanel {
    pub(super) fn reveal_terminal_tab(&mut self, shown_id: Option<&str>) {
        if self.revealed_tab.as_deref() == shown_id {
            return;
        }
        self.revealed_tab = shown_id.map(str::to_owned);
        if let Some(index) = tab_terminals(&self.state.terminals, self.selected.as_deref())
            .iter()
            .position(|terminal| Some(terminal.id.as_str()) == shown_id)
        {
            self.tabs_scroll.scroll_to_item(index);
        }
    }

    fn fixed_tabs(&self, theme: &Theme, cx: &mut Context<Self>) -> Vec<Stateful<Div>> {
        let locale = self.state.ui_locale;
        let built_in_tabs = [
            FixedTab { id: "commands", label: pick(locale, "Comandos", "Commands").into(), icon: "Play", shows_label: true },
            FixedTab { id: "containers", label: "Containers".into(), icon: "Layers", shows_label: true },
        ];
        built_in_tabs.into_iter().chain(self.state.feature_tabs.iter().map(|tab| FixedTab {
            id: tab.id, label: tab.label.clone(), icon: tab.icon.as_str(), shows_label: false,
        })).map(|tab| self.fixed_tab(tab, theme, cx)).collect()
    }

    fn fixed_tab(&self, tab: FixedTab<'_>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let FixedTab { id, label, icon, shows_label } = tab;
        let selected = self.state.tab.as_deref() == Some(id);
        tab_item(SharedString::from(format!("panel-tab-{id}")), selected, theme)
            .tooltip(tooltip(label.clone()))
            .child(crate::shell::icon(icon, selected, f32::from(theme.icon.sm), if selected { theme.fg } else { theme.muted }, theme.fg))
            .when(shows_label, |tab| tab.child(label))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.panel_tab = Some(id.to_owned())));
            }))
    }

    fn terminal_tabs(&self, shown_id: Option<&str>, theme: &Theme, cx: &mut Context<Self>) -> Vec<Stateful<Div>> {
        tab_terminals(&self.state.terminals, self.selected.as_deref())
            .into_iter()
            .map(|terminal| self.terminal_tab(terminal, shown_id, theme, cx))
            .collect()
    }

    fn terminal_tab(
        &self, terminal: &TerminalInfo, shown_id: Option<&str>, theme: &Theme, cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let ui_locale = self.state.ui_locale;
        let selected = shown_id == Some(terminal.id.as_str());
        let id = terminal.id.clone();
        let ink = if selected { theme.fg } else { theme.muted };
        let ink = terminal.engine.as_deref().and_then(|engine| theme.engine(engine)).unwrap_or(ink);
        let mark = crate::shell::icon("SquareTerminal", selected, f32::from(theme.icon.sm), ink, theme.fg);
        let close_label = format!("{} {}", crate::design::i18n::pick(ui_locale, "Fechar", "Close"), terminal.title);
        tab_item(SharedString::from(format!("terminal-tab-{}", terminal.id)), selected, theme)
            .max_w(px(224.))
            .pr(px(4.))
            .child(div().flex_shrink_0().child(mark))
            .child(div().truncate().child(terminal.title.clone()))
            .when_some(terminal.exit_code, |el, code| {
                let text = format!("{} {code}", crate::design::i18n::pick(ui_locale, "saiu com", "exited"));
                let ink = if code != 0 { theme.error } else { theme.muted };
                el.child(
                    div()
                        .id(SharedString::from(format!("terminal-exit-{}", terminal.id)))
                        .flex_shrink_0()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_xs.size)
                        .text_color(ink)
                        .tooltip(tooltip(text))
                        .child(code.to_string()),
                )
            })
            .child(self.close_tab_button(terminal, close_label, theme, cx))
            .on_click(cx.listener(move |this, _, _, cx| this.select(id.clone(), cx)))
            .on_aux_click(cx.listener({
                let id = terminal.id.clone();
                move |this, event: &ClickEvent, _, cx| {
                    if event.is_middle_click() {
                        this.close_terminal(&id, cx);
                    }
                }
            }))
    }

    fn close_tab_button(
        &self, terminal: &TerminalInfo, close_label: String, theme: &Theme, cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let close_id = terminal.id.clone();
        kit::icon_button(SharedString::from(format!("terminal-close-{}", terminal.id)), "X", close_label, theme)
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _, _, cx| {
                cx.stop_propagation();
                this.close_terminal(&close_id, cx);
            }))
    }

    fn project_picker(&self, ui_locale: &'static str, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let root = self.new_terminal_root_id();
        let name = self.state.folders.iter().find(|folder| folder.id == root).map(|folder| folder.name.clone()).unwrap_or_default();
        let folders = self.state.folders.clone();
        let this = cx.entity().downgrade();
        Button::new("terminal-project")
            .outline()
            .small()
            .dropdown_caret(true)
            .w_full()
            .accessibility_label(name.clone())
            .child(div().min_w_0().truncate().child(name))
            .tooltip(crate::design::i18n::pick(ui_locale, "Projeto", "Project"))
            .dropdown_menu(move |mut menu, _, _| {
                for folder in &folders {
                    let (id, this) = (folder.id.clone(), this.clone());
                    menu = menu.item(
                        PopupMenuItem::new(folder.name.clone())
                            .checked(folder.id == root)
                            .disabled(!folder.available)
                            .on_click(move |_, _, cx| {
                                let _ = this.update(cx, |this, cx| {
                                    this.new_terminal_root = Some(id.clone());
                                    cx.notify();
                                });
                            }),
                    );
                }
                menu
            })
    }

    pub(super) fn header(&self, shows_fixed_tab: bool, shown_terminal_id: Option<&str>, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let ui_locale = self.state.ui_locale;
        let new_label = crate::design::i18n::pick(ui_locale, "Novo terminal", "New terminal");
        let opening = self.pending_shell.is_some();
        let new_button = kit::icon_button("terminal-new", "Plus", new_label, theme)
            .when(opening, |button| button.opacity(0.5))
            .on_click(cx.listener(|this, _, _, cx| {
                let root = this.new_terminal_root_id();
                this.open_shell(true, Some(root), cx);
            }));
        let project = (!shows_fixed_tab && self.state.folders.len() > 1)
            .then(|| self.project_picker(ui_locale, cx));
        let close_panel = kit::icon_button("terminal-panel-close", "X", crate::design::i18n::pick(ui_locale, "Fechar o painel", "Close the panel"), theme)
            .on_click(cx.listener(|this, _, _, cx| {
                this.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.panel = false));
            }));

        div()
            .h(theme.control.lg)
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.))
            .px(px(4.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(div().h_full().flex().flex_shrink_0().border_r_1().border_color(theme.line_subtle).children(self.fixed_tabs(theme, cx)))
            .child(div().id("terminal-tabs").h_full().flex_1().min_w_0().flex().overflow_x_scroll()
                .track_scroll(&self.tabs_scroll).children(self.terminal_tabs(shown_terminal_id, theme, cx)))
            .child(new_button)
            .children(self.error.clone().map(|error| {
                div()
                    .id("terminal-error")
                    .flex_shrink_0()
                    .tooltip(tooltip(error))
                    .child(kit::icon("CircleAlert", theme.icon.sm, theme.error))
            }))
            .children(project.map(|project| {
                div().w(relative(PROJECT_PICKER_HEADER_FRACTION)).max_w(PROJECT_PICKER_MAX_WIDTH).min_w_0().child(project)
            }))
            .child(close_panel)
    }
}

fn tab_item(id: SharedString, selected: bool, theme: &Theme) -> Stateful<Div> {
    let (hover, fg) = (theme.hover, theme.fg);
    div()
        .id(id)
        .relative()
        .h_full()
        .flex_shrink_0()
        .flex()
        .items_center()
        .gap(px(6.))
        .px(px(12.))
        .text_size(theme.text_sm.size)
        .font_weight(FontWeight::MEDIUM)
        .whitespace_nowrap()
        .text_color(if selected { theme.fg } else { theme.muted })
        .hover(move |s| s.bg(hover).text_color(fg))
        .when(selected, |el| el.child(div().absolute().bottom_0().left_0().right_0().h(px(2.)).bg(theme.accent)))
}


#[cfg(test)]
mod tests {
    use super::read_feature_tabs;
    use crate::shell::views::feature_flag_cases;
    use serde_json::json;

    #[test]
    fn an_on_demand_tab_uses_its_own_presentation_when_selected_and_enabled() {
        let mut snapshot = json!({"featureManifests": [
            {"id": "lsp", "name": {"en": "Catalog name"}, "icon": "CircleAlert",
                "panel": {"label": {"pt": "Problemas", "en": "Problems"}, "icon": "ListChecks", "onDemand": true}}
        ]});
        assert!(read_feature_tabs(&snapshot, None, "pt").is_empty());
        let tabs = read_feature_tabs(&snapshot, Some("lsp"), "pt");
        assert_eq!(tabs.len(), 1);
        assert_eq!((tabs[0].id, tabs[0].label.as_str(), tabs[0].icon.as_str()), ("lsp", "Problemas", "ListChecks"));
        for (flags, default_on, _) in feature_flag_cases() {
            snapshot["features"] = flags.get("flag").map_or_else(|| json!({}), |flag| json!({"lsp": flag}));
            let tabs = read_feature_tabs(&snapshot, Some("lsp"), "en");
            assert_eq!(tabs.iter().any(|tab| tab.id == "lsp"), default_on, "{flags}");
            assert!(read_feature_tabs(&snapshot, None, "en").is_empty());
        }
    }
}
