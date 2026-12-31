mod availability;
pub mod compare;
mod delegation;
mod execution;
pub mod model;
pub mod parts;

use crate::design::ViewStyle;
use crate::screens::orchestrator::parts::{ButtonSpec, HintIcon, HostRequest};
use std::collections::{HashMap, HashSet};

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use self::parts::{Variant, col, mono_xs, row, text_sm};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

pub fn view(model: Entity<Model>, window: &mut Window, cx: &mut App) -> AnyView {
    cx.new(|cx| Configuration::new(model, window, cx)).into()
}

struct SpaceScopeRequest;

impl Global for SpaceScopeRequest {}

#[derive(Clone, Copy, PartialEq)]
enum OrchestratorTab {
    Agents,
    Execution,
}

impl OrchestratorTab {
    fn from_key(key: Option<&str>) -> Self {
        match key {
            Some("execution") => Self::Execution,
            _ => Self::Agents,
        }
    }

    fn as_key(self) -> &'static str {
        match self {
            Self::Agents => "agents",
            Self::Execution => "execution",
        }
    }
}

pub fn show_execution(model: &Entity<Model>, cx: &mut App) {
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            ui.orchestrator_tab = Some(OrchestratorTab::Execution.as_key().into());
            ui.view = "orchestrator".into();
        })
    });
}

pub fn show_space_availability(model: &Entity<Model>, cx: &mut App) {
    cx.set_global(SpaceScopeRequest);
    model.update(cx, |model, cx| {
        model.set_ui(cx, |ui| {
            ui.orchestrator_tab = Some(OrchestratorTab::Agents.as_key().into());
            ui.view = "orchestrator".into();
        })
    });
}

fn take_space_scope_request(cx: &mut App) -> bool {
    let is_requested = cx.has_global::<SpaceScopeRequest>();
    if is_requested {
        cx.remove_global::<SpaceScopeRequest>();
    }
    is_requested
}

#[derive(Clone, Copy, PartialEq)]
enum AvailabilityScope {
    Space,
    Workspace,
    Session,
}

struct Configuration {
    model: Entity<Model>,
    execution: Entity<execution::Execution>,
    scope: AvailabilityScope,
    catalogues: HashMap<SharedString, Vec<(String, String)>>,
    catalogue_engines: Vec<SharedString>,
    engines_with_models_cleared: HashSet<SharedString>,
    opened: String,
    worktrees: Option<(u64, u64)>,
    cleaning: bool,
    scroll: ScrollHandle,
    shown: bool,
    execution_visible: bool,
    _events: Subscription,
}

fn opened_key(snapshot: &Value) -> String {
    ["/conversation/id", "/conversation/engine", "/model/id"]
        .map(|pointer| snapshot.pointer(pointer).and_then(Value::as_str).unwrap_or_default())
        .join(":")
}

fn usage_pair(value: &Value) -> Option<(u64, u64)> {
    value["count"].as_u64().zip(value["bytes"].as_u64())
}

impl Configuration {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _events = cx.subscribe_in(&model, window, |this: &mut Self, model, event: &ModelEvent, window, cx| {
            let ModelEvent::Changed(changed) = event else { return };
            if !(changed.snapshot || changed.ui) {
                return;
            }
            this.report_execution_visibility(cx);
            let store = &model.read(cx).store;
            let visible = store.ui.view == "orchestrator";
            let was_visible = std::mem::replace(&mut this.shown, visible);
            let entered = visible && !was_visible;
            if visible {
                if entered || opened_key(&store.snapshot) != this.opened || store.agents.ids() != this.catalogue_engines {
                    this.read_catalogues(cx);
                }
                if take_space_scope_request(cx) {
                    this.scope = AvailabilityScope::Space;
                }
                if entered {
                    this.worktree_command("worktreeUsage", window, cx);
                }
                cx.notify();
            }
        });
        let execution = cx.new(|cx| execution::Execution::new(model.clone(), cx));
        let mut this = Self {
            model,
            execution,
            scope: match take_space_scope_request(cx) {
                true => AvailabilityScope::Space,
                false => AvailabilityScope::Workspace,
            },
            catalogues: HashMap::new(),
            catalogue_engines: Vec::new(),
            engines_with_models_cleared: HashSet::new(),
            opened: String::new(),
            worktrees: None,
            cleaning: false,
            scroll: ScrollHandle::new(),
            shown: true,
            execution_visible: false,
            _events,
        };
        this.report_execution_visibility(cx);
        this.read_catalogues(cx);
        this.worktree_command("worktreeUsage", window, cx);
        this
    }

    fn report_execution_visibility(&mut self, cx: &mut Context<Self>) {
        let model = self.model.read(cx);
        let ui = &model.store.ui;
        let open = ui.view == "orchestrator" && OrchestratorTab::from_key(ui.orchestrator_tab.as_deref()) == OrchestratorTab::Execution;
        if self.execution_visible != open {
            self.execution_visible = open;
            model.call("executionPanelVisibility", json!({"open": open}), cx).detach();
        }
    }

    fn read_catalogues(&mut self, cx: &mut Context<Self>) {
        let model = self.model.read(cx);
        self.opened = opened_key(&model.store.snapshot);
        self.catalogue_engines = model.store.agents.ids().to_vec();
        for engine in self.catalogue_engines.iter().cloned() {
            let answer = self.model.read(cx).call("callModels", json!({ "engine": engine }), cx);
            cx.spawn(async move |this, cx| {
                let Ok(list) = answer.await else { return };
                let _ = this.update(cx, |this, cx| {
                    this.catalogues.insert(engine, compare::catalogue(&list));
                    cx.notify();
                });
            })
            .detach();
        }
    }

    fn worktree_command(&mut self, name: &'static str, window: &mut Window, cx: &mut Context<Self>) {
        let cleaning = name == "cleanWorktrees";
        parts::run(
            HostRequest { model: &self.model.clone(), name, input: json!({}) },
            window,
            cx,
            move |this: &mut Self, answer, _, cx| {
                if cleaning {
                    this.cleaning = false;
                }
                if let Some(usage) = answer.ok().as_ref().and_then(usage_pair) {
                    this.worktrees = Some(usage);
                }
                cx.notify();
            },
        );
    }

    fn capacity(&self, locale: &str, theme: &Theme, cx: &App) -> Div {
        let snapshot = &self.model.read(cx).store.snapshot;
        let limit = |key: &str| snapshot.pointer(&format!("/limits/{key}")).and_then(Value::as_i64).unwrap_or(0);
        let off = if limit("maxActors") < 2 {
            Some(pick(
                locale,
                "Delegação desligada: só o principal trabalha. Aumente o limite de agentes para 2 ou mais, no painel do Orquestrador.",
                "Delegation is off: only the principal works. Raise the agent limit to 2 or more, in the Orchestrator panel.",
            ))
        } else if limit("maxDepth") < 1 {
            Some(pick(
                locale,
                "Delegação desligada: a profundidade está em 0. Aumente para 1 ou mais.",
                "Delegation is off: the depth is 0. Raise it to 1 or more.",
            ))
        } else {
            None
        };
        let line = || row().min_h(theme.control.lg).justify_between().gap(px(24.)).px(px(12.)).py(px(4.));
        panel(theme)
            .child(kit::panel_header(pick(locale, "Capacidade", "Capacity"), None, theme))
            .child(
                line()
                    .border_b_1()
                    .border_color(theme.line_subtle)
                    .child(pick(locale, "Limite de agentes", "Agent limit"))
                    .child(parts::limit_stepper(&self.model, "maxActors", ViewStyle { locale, theme }, cx)),
            )
            .child(
                line()
                    .child(about(
                        pick(locale, "Profundidade de delegação", "Delegation depth"),
                        pick(
                            locale,
                            "Quantos níveis um agente pode delegar a outro. 0 desliga a delegação.",
                            "How many levels deep an agent may delegate to another. 0 turns delegation off.",
                        ),
                        theme,
                    ))
                    .child(parts::limit_stepper(&self.model, "maxDepth", ViewStyle { locale, theme }, cx)),
            )
            .children(off.map(|text| {
                text_sm(theme)
                    .border_t_1()
                    .border_color(theme.warning.opacity(0.25))
                    .bg(theme.warning.opacity(0.1))
                    .px(px(12.))
                    .py(px(8.))
                    .text_color(theme.warning)
                    .child(text)
            }))
    }

    fn worktrees(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let text = match self.worktrees {
            Some((count, size)) => format!("{count} · {}", model::bytes(size, locale)),
            None => "…".into(),
        };
        panel(theme)
            .child(kit::panel_header(pick(locale, "Cópias de trabalho dos agentes", "Agent working copies"), None, theme))
            .child(
                row()
                    .min_h(theme.control.lg)
                    .gap(px(24.))
                    .px(px(12.))
                    .py(px(4.))
                    .child(
                        parts::hinted("worktrees-usage", pick(locale, "Em disco. As concluídas saem sozinhas.", "On disk. Finished ones go on their own."))
                            .child(kit::icon("Folder", theme.icon.sm, theme.subtle))
                            .child(mono_xs(theme).text_color(theme.muted).child(text)),
                    )
                    .child(div().flex_1())
                    .child(parts::button(
                        ButtonSpec {
                            id: "clean-worktrees",
                            glyph: None,
                            label: pick(locale, "Limpar agora", "Clean now"),
                            variant: Variant::Secondary,
                            enabled: !self.cleaning,
                        },
                        cx.listener(|this, _, window, cx| {
                            this.cleaning = true;
                            this.worktree_command("cleanWorktrees", window, cx);
                            cx.notify();
                        }),
                    )),
            )
    }
}

fn about(title: &'static str, text: &'static str, theme: &Theme) -> Div {
    row().flex_1().min_w_0().gap(px(6.)).child(div().min_w_0().child(title)).child(
        parts::hint_icon(HintIcon { id: title, glyph: "Info", size: theme.icon.sm, color: theme.subtle, label: text })
            .flex_shrink_0(),
    )
}

fn panel(theme: &Theme) -> Div {
    col().min_w_0().rounded(theme.radius_xl).border_1().border_color(theme.line_subtle).bg(theme.surface)
}

fn delegation_layout(delegation: Div, availability: Div, is_wide: bool, theme: &Theme) -> Div {
    kit::panel(theme)
        .items_start()
        .gap(px(24.))
        .p(px(24.))
        .map(|graph| match is_wide {
            true => graph
                .flex_row()
                .child(delegation.w(relative(0.42)).flex_shrink_0())
                .child(availability.flex_1()),
            false => graph.flex_col().items_stretch().child(delegation).child(availability),
        })
}

fn maintenance_layout(capacity: Div, worktrees: Div, is_wide: bool) -> Div {
    div()
        .flex()
        .gap(px(16.))
        .items_start()
        .map(|below| match is_wide {
            true => below.child(capacity.flex_1().w_0()).child(worktrees.flex_1().w_0()),
            false => below.flex_col().items_stretch().child(capacity).child(worktrees),
        })
}

struct TabOption {
    tab: OrchestratorTab,
    glyph: &'static str,
    label: &'static str,
    is_selected: bool,
}

fn build_tab_button(
    index: usize,
    option: TabOption,
    theme: &Theme,
    cx: &mut Context<Configuration>,
) -> Stateful<Div> {
    let hover = theme.hover;
    let fg = theme.fg;
    let icon_color = if option.is_selected { theme.accent } else { theme.muted };
    let ring = kit::focus_ring(theme);
    let raised = theme.raised;
    let surface = theme.surface;
    let tab = option.tab;
    div()
        .id(("orchestrator-tab", index))
        .role(Role::Tab)
        .aria_label(option.label.to_owned())
        .aria_selected(option.is_selected)
        .tab_index(0)
        .focus_visible(move |style| style.bg(if option.is_selected { surface } else { raised }).shadow(ring.clone()))
        .h(theme.control.sm)
        .px(px(12.))
        .flex()
        .items_center()
        .gap(px(8.))
        .rounded(theme.radius)
        .border_1()
        .cursor_pointer()
        .text_size(theme.text_sm.size)
        .map(|button| match option.is_selected {
            true => button.bg(surface).border_color(theme.line).text_color(fg).font_weight(FontWeight::MEDIUM),
            false => button
                .border_color(transparent_black())
                .text_color(theme.muted)
                .hover(move |style| style.bg(hover).text_color(fg)),
        })
        .child(kit::icon(option.glyph, theme.icon.sm, icon_color))
        .child(option.label.to_owned())
        .on_click(cx.listener(move |this, _, _, cx| {
            this.model.update(cx, |model, cx| {
                model.set_ui(cx, |ui| ui.orchestrator_tab = Some(tab.as_key().into()));
            });
            cx.notify();
        }))
}

fn build_tab_bar(
    active: OrchestratorTab,
    locale: &str,
    theme: &Theme,
    cx: &mut Context<Configuration>,
) -> Div {
    let tabs = [
        (OrchestratorTab::Agents, "Orchestrator", pick(locale, "Agentes e delegação", "Agents and delegation")),
        (OrchestratorTab::Execution, "ShieldCheck", pick(locale, "Execução e ambientes", "Execution and environments")),
    ];
    let strip = div()
        .flex()
        .flex_wrap()
        .items_center()
        .gap(px(4.))
        .p(px(4.))
        .rounded(theme.radius_xl)
        .bg(theme.raised)
        .border_1()
        .border_color(theme.line_subtle)
        .children(tabs.into_iter().enumerate().map(|(index, (tab, glyph, label))| {
            let option = TabOption { tab, glyph, label, is_selected: tab == active };
            build_tab_button(index, option, theme, cx)
        }));
    div().flex().items_center().mb(px(16.)).child(strip)
}

impl Render for Configuration {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let store = &self.model.read(cx).store;
        let locale = store.locale().to_owned();
        let active_tab = OrchestratorTab::from_key(store.ui.orchestrator_tab.as_deref());
        let title = pick(&locale, "Configuração do orquestrador", "Orchestrator configuration");
        let tabs = build_tab_bar(active_tab, &locale, &theme, cx);
        let body: AnyElement = match active_tab {
            OrchestratorTab::Agents => {
                let width = window.viewport_size().width;
                let wide = width.min(kit::WIDE_PAGE_WIDTH) - px(48.) >= px(800.);
                let delegation = self.delegation_settings(&locale, &theme, cx);
                let availability = self.agent_availability(wide, &locale, &theme, cx);
                let capacity = self.capacity(&locale, &theme, cx);
                let worktrees = self.worktrees(&locale, &theme, cx);
                let graph = delegation_layout(delegation, availability, wide, &theme);
                let below = maintenance_layout(capacity, worktrees, width >= px(760.));
                col().gap(px(16.)).child(graph).child(below).into_any_element()
            }
            OrchestratorTab::Execution => self.execution.clone().into_any_element(),
        };
        let content = div().child(kit::page_header(title, &theme)).child(tabs).child(body);
        kit::page("orchestrator-config", kit::WIDE_PAGE_WIDTH, content)
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line)
            .track_scroll(&self.scroll)
    }
}
