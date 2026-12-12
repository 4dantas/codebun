mod availability;
pub mod compare;
mod delegation;
pub mod model;
pub mod parts;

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

struct Configuration {
    model: Entity<Model>,
    session: bool,
    catalogues: HashMap<SharedString, Vec<(String, String)>>,
    catalogue_engines: Vec<SharedString>,
    engines_with_models_cleared: HashSet<SharedString>,
    opened: String,
    worktrees: Option<(u64, u64)>,
    cleaning: bool,
    scroll: ScrollHandle,
    shown: bool,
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
            let store = &model.read(cx).store;
            let visible = store.ui.view == "orchestrator";
            let entered = visible && !std::mem::replace(&mut this.shown, visible);
            if visible {
                if entered || opened_key(&store.snapshot) != this.opened || store.agents.ids() != this.catalogue_engines {
                    this.read_catalogues(cx);
                }
                if entered {
                    this.worktree_command("worktreeUsage", window, cx);
                }
                cx.notify();
            }
        });
        let mut this = Self {
            model,
            session: false,
            catalogues: HashMap::new(),
            catalogue_engines: Vec::new(),
            engines_with_models_cleared: HashSet::new(),
            opened: String::new(),
            worktrees: None,
            cleaning: false,
            scroll: ScrollHandle::new(),
            shown: true,
            _events,
        };
        this.read_catalogues(cx);
        this.worktree_command("worktreeUsage", window, cx);
        this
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
        parts::run(&self.model.clone(), name, json!({}), window, cx, move |this: &mut Self, answer, _, cx| {
            if cleaning {
                this.cleaning = false;
            }
            if let Some(usage) = answer.ok().as_ref().and_then(usage_pair) {
                this.worktrees = Some(usage);
            }
            cx.notify();
        });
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
        let line = || row().min_h(px(48.)).justify_between().gap(px(24.)).px(px(12.)).py(px(8.));
        panel(theme)
            .child(panel_title(pick(locale, "Capacidade", "Capacity"), theme))
            .child(
                line()
                    .border_b_1()
                    .border_color(theme.line_subtle)
                    .child(pick(locale, "Limite de agentes", "Agent limit"))
                    .child(parts::limit_stepper(&self.model, "maxActors", locale, theme, cx)),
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
                    .child(parts::limit_stepper(&self.model, "maxDepth", locale, theme, cx)),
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
            .child(panel_title(pick(locale, "Cópias de trabalho dos agentes", "Agent working copies"), theme))
            .child(
                row()
                    .min_h(px(48.))
                    .gap(px(24.))
                    .px(px(12.))
                    .py(px(8.))
                    .child(
                        parts::hinted("worktrees-usage", pick(locale, "Em disco. As concluídas saem sozinhas.", "On disk. Finished ones go on their own."))
                            .child(kit::icon("Folder", theme.icon.sm, theme.subtle))
                            .child(mono_xs(theme).text_color(theme.muted).child(text)),
                    )
                    .child(div().flex_1())
                    .child(parts::button(
                        "clean-worktrees",
                        None,
                        pick(locale, "Limpar agora", "Clean now"),
                        Variant::Secondary,
                        !self.cleaning,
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
    row().flex_1().min_w_0().gap(px(6.))
        .child(div().min_w_0().child(title))
        .child(parts::hint_icon(title, "Info", theme.icon.sm, theme.subtle, text).flex_shrink_0())
}

fn panel(theme: &Theme) -> Div {
    col().min_w_0().rounded(theme.radius_xl).border_1().border_color(theme.line_subtle).bg(theme.surface)
}

fn panel_title(title: &'static str, theme: &Theme) -> Div {
    row()
        .min_h(theme.control.lg)
        .justify_between()
        .px(px(12.))
        .py(px(4.))
        .border_b_1()
        .border_color(theme.line_subtle)
        .child(div().font_weight(FontWeight::MEDIUM).child(title))
}

fn delegation_layout(delegation: Div, availability: Div, is_wide: bool, theme: &Theme) -> Div {
    div()
        .flex()
        .items_start()
        .gap(px(24.))
        .p(px(24.))
        .rounded(px(14.))
        .border_1()
        .border_color(theme.line)
        .bg(theme.surface)
        .map(|graph| match is_wide {
            true => graph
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

impl Render for Configuration {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let width = window.viewport_size().width;
        let wide = width.min(kit::WIDE_PAGE_WIDTH) - px(48.) >= px(800.);
        let delegation = self.delegation_settings(&locale, &theme, cx);
        let availability = self.agent_availability(wide, &locale, &theme, cx);
        let capacity = self.capacity(&locale, &theme, cx);
        let worktrees = self.worktrees(&locale, &theme, cx);
        let graph = delegation_layout(delegation, availability, wide, &theme);
        let below = maintenance_layout(capacity, worktrees, width >= px(760.));
        let title = pick(&locale, "Configuração do orquestrador", "Orchestrator configuration");
        let content = div().child(kit::page_header(title, &theme)).child(col().gap(px(16.)).child(graph).child(below));
        kit::page("orchestrator-config", kit::WIDE_PAGE_WIDTH, content)
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line)
            .track_scroll(&self.scroll)
    }
}
