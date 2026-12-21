use gpui_kit::component::checkbox::Checkbox;
use gpui_kit::component::switch::Switch;
use gpui_kit::component::{Disableable as _, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::design::i18n::pick;
use crate::design::theme::Theme;

use super::model::{self, Plugin};
use super::parts::{self, col, row, text_sm};
use super::{AvailabilityScope, Configuration};

impl Configuration {
    fn save_availability(&self, current: &Value, next: Value, window: &mut Window, cx: &mut App) {
        if next == *current {
            return;
        }
        let none = self.scope != AvailabilityScope::Session && next.get("agents").is_none() && next.get("models").is_none();
        let scope = match self.scope {
            AvailabilityScope::Space => "space",
            AvailabilityScope::Workspace => "workspace",
            AvailabilityScope::Session => "session",
        };
        let input = match none {
            true => json!({ "scope": scope }),
            false => json!({ "scope": scope, "availability": next }),
        };
        parts::fire(&self.model, "setAvailability", input, window, cx);
    }

    fn agent(
        &self,
        engine: &SharedString,
        value: &Value,
        follows: bool,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> (Div, bool) {
        let snapshot = &self.model.read(cx).store.snapshot;
        let plugins: Vec<Plugin> = model::read_snapshot_list(snapshot, "/plugins");
        let plugin = plugins.iter().find(|plugin| plugin.id == engine.as_str());
        let preferred = snapshot["delegation"] == engine.as_str();
        let agents = model::agents_of(value);
        let permitted = |scope: &str| model::agents_of(&snapshot["availability"][scope])
            .is_none_or(|allowed| allowed.contains(&engine.as_str()));
        let locked = (self.scope != AvailabilityScope::Space && !permitted("space"))
            || (self.scope == AvailabilityScope::Session && !permitted("workspace"));
        let on = !locked && agents.as_ref().is_none_or(|agents| agents.contains(&engine.as_str()));
        let last = on && agents.as_ref().is_some_and(|agents| agents.len() == 1);
        let head = self.agent_head(engine, plugin, value, on, follows || last || locked, locale, theme, cx);
        let mut card = col()
            .relative()
            .rounded(theme.radius)
            .border_1()
            .border_color(if preferred { theme.accent } else { theme.line_subtle })
            .bg(theme.raised)
            .child(head);
        if on && self.scope != AvailabilityScope::Space {
            card = card.child(self.agent_models(engine, value, follows, locale, theme, cx));
        }
        (card, on)
    }

    fn agent_head(
        &self,
        engine: &SharedString,
        plugin: Option<&Plugin>,
        value: &Value,
        on: bool,
        switch_locked: bool,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let snapshot = &self.model.read(cx).store.snapshot;
        let preferred = snapshot["delegation"] == engine.as_str();
        let offered: Vec<String> = model::read_snapshot_value(snapshot, "/availability/agents");
        let offered = offered.iter().any(|item| item == engine.as_str());
        let (tone, label_pt, label_en) = model::connection(plugin).style();
        let connected = plugin.is_some_and(|plugin| plugin.connected);
        let name = theme.agents.label(engine);
        let tag = theme.agents.account_tag(engine);
        let label = tag.as_ref().and_then(|tag| name.strip_suffix(&format!(" · {tag}"))).unwrap_or(&name).to_owned();
        let model_handle = self.model.clone();
        let toggled = value.clone();
        let preferred_engine = engine.clone();
        let toggled_engine = engine.clone();
        row()
            .flex_wrap()
            .min_h(theme.control.lg)
            .px(px(12.))
            .py(px(4.))
            .child(crate::design::art::engine_mark(engine, f32::from(theme.icon.md), theme))
            .child(
                col()
                    .flex_1()
                    .min_w_0()
                    .child(row().child(div().truncate().font_weight(FontWeight::MEDIUM).child(label))
                        .children(tag.map(|tag| parts::badge(tag, model::Tone::Info, theme))))
            )
            .child(parts::hinted((engine.clone(), 4usize), pick(locale, label_pt, label_en)).p(px(4.)).child(parts::dot(parts::tone(tone, theme))))
            .when(!connected, |this| {
                let model = self.model.clone();
                this.child(
                    parts::tinted_icon_button((engine.clone(), 0usize), "Plug", pick(locale, "Abrir Extensões", "Open Extensions"), theme.warning, theme)
                        .on_click(move |_, _, cx| model.update(cx, |model, cx| model.navigate("plugins", cx))),
                )
            })
            .child(
                parts::tinted_icon_button(
                    (engine.clone(), 1usize),
                    "Star",
                    if preferred { pick(locale, "Preferido", "Preferred") } else { pick(locale, "Preferir", "Prefer") },
                    match (preferred, offered) {
                        (true, _) => theme.accent,
                        (false, true) => theme.muted,
                        (false, false) => theme.disabled,
                    },
                    theme,
                )
                .on_click(move |_, window, cx| {
                    if !preferred && offered {
                        parts::fire(&model_handle, "setDelegation", json!({ "delegation": preferred_engine }), window, cx)
                    }
                }),
            )
            .child(Switch::new((engine.clone(), 2usize)).checked(on).disabled(switch_locked).on_click(cx.listener(
                move |this, next: &bool, window, cx| {
                    let catalogue = &this.model.read(cx).store.agents;
                    let next = model::with_agent(&toggled, &toggled_engine, *next, catalogue);
                    this.save_availability(&toggled, next, window, cx)
                },
            )))
    }

    fn agent_models(
        &self,
        engine: &SharedString,
        value: &Value,
        follows: bool,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_cleared = self.engines_with_models_cleared.contains(engine);
        let allowed: Option<Vec<String>> = match is_cleared {
            true => Some(Vec::new()),
            false => model::models_of(value, engine).map(|list| list.into_iter().map(str::to_owned).collect()),
        };
        let catalogue = self.catalogues.get(engine).cloned().unwrap_or_default();
        let mut shown: Vec<String> = catalogue.iter().map(|(id, _)| id.clone()).collect();
        for id in allowed.iter().flatten() {
            if !shown.contains(id) {
                shown.push(id.clone());
            }
        }
        let mut models = text_sm(theme)
            .flex()
            .flex_col()
            .gap(px(4.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .px(px(12.))
            .py(px(8.))
            .child(self.all_models_checkbox(engine, value, &shown, allowed.is_none(), follows, locale, cx));
        if is_cleared {
            models = models.child(div().text_color(theme.subtle).child(pick(
                locale,
                "Marque os modelos que este agente pode usar. Até lá, vale a lista anterior.",
                "Check the models this agent may use. Until then, the previous list applies.",
            )));
        }
        if shown.is_empty() {
            models = models.child(div().text_color(theme.subtle).child(pick(
                locale,
                "Os modelos aparecem depois que este agente abrir uma sessão.",
                "Models show up once this agent has opened a session.",
            )));
        }
        let Some(allowed) = &allowed else { return models };
        let mut list = col().gap(px(4.)).ml(px(8.)).pl(px(16.)).border_l_1().border_color(theme.line_subtle);
        for (index, model_id) in shown.iter().enumerate() {
            let label = catalogue.iter().find(|(known, _)| known == model_id).map_or(model_id, |(_, name)| name);
            let checked = allowed.contains(model_id);
            let is_last_checked = allowed.len() == 1 && checked;
            let (current, model_ids, model_id) = (value.clone(), shown.clone(), model_id.clone());
            let engine = engine.clone();
            let checkbox = Checkbox::new((engine.clone(), 100 + index))
                .small()
                .label(label.clone())
                .checked(checked)
                .disabled(follows)
                .on_click(cx.listener(move |this, is_checked: &bool, window, cx| {
                    if is_last_checked && !*is_checked {
                        this.engines_with_models_cleared.insert(engine.clone());
                        return cx.notify();
                    }
                    let base = match this.engines_with_models_cleared.remove(&engine) {
                        true => model::with_no_models(&current, &engine),
                        false => current.clone(),
                    };
                    let next = model::with_model(&base, &engine, &model_ids, Some(&model_id), *is_checked);
                    this.save_availability(&current, next, window, cx);
                    cx.notify();
                }));
            list = list.child(model_availability_row(checkbox, theme));
        }
        models.child(list)
    }

    fn all_models_checkbox(
        &self, engine: &SharedString, value: &Value, shown: &[String], includes_all_models: bool,
        follows: bool, locale: &str, cx: &mut Context<Self>,
    ) -> Checkbox {
        let all_value = value.clone();
        let all_shown = shown.to_vec();
        let engine = engine.clone();
        Checkbox::new((engine.clone(), 3usize))
            .small()
            .label(pick(locale, "Todos os modelos", "All models"))
            .checked(includes_all_models)
            .disabled(follows || shown.is_empty())
            .on_click(cx.listener(move |this, is_checked: &bool, window, cx| {
                if *is_checked {
                    this.engines_with_models_cleared.remove(&engine);
                    let next = model::with_model(&all_value, &engine, &all_shown, None, true);
                    this.save_availability(&all_value, next, window, cx);
                } else {
                    this.engines_with_models_cleared.insert(engine.clone());
                }
                cx.notify();
            }))
    }

    pub(super) fn agent_availability(&self, wide: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let snapshot = &self.model.read(cx).store.snapshot;
        let availability = snapshot["availability"].clone();
        let session = self.scope == AvailabilityScope::Session;
        let follows = session && availability.get("session").is_none_or(Value::is_null);
        let key = match self.scope {
            AvailabilityScope::Space => "space",
            AvailabilityScope::Session if !follows => "session",
            _ => "workspace",
        };
        let value = availability.get(key).cloned().unwrap_or_else(|| json!({}));
        let view = cx.entity();
        let scope = parts::segmented(
            "scope",
            &[
                (AvailabilityScope::Space, pick(locale, "Este espaço", "This space")),
                (AvailabilityScope::Workspace, pick(locale, "Este projeto", "This project")),
                (AvailabilityScope::Session, pick(locale, "Esta sessão", "This session")),
            ],
            Some(self.scope),
            theme,
            move |next, _, cx| {
                view.update(cx, |this, cx| {
                    this.scope = next;
                    this.engines_with_models_cleared.clear();
                    cx.notify();
                })
            },
        );
        let follow = session.then(|| self.follow_workspace_switch(&availability, follows, locale));
        let mut branches = col();
        let engines = theme.agents.ids();
        for (index, engine) in engines.iter().enumerate() {
            let (card, on) = self.agent(engine, &value, follows, locale, theme, cx);
            let position = BranchPosition { is_first: index == 0, is_last: index + 1 == engines.len() };
            branches = branches.child(wired_branch(card, on, position, wide, theme));
        }
        col()
            .gap(px(8.))
            .min_w_0()
            .child(row().flex_wrap().gap(px(12.)).child(scope).child(parts::hint_icon("scope-about", "Info", theme.icon.sm, theme.subtle, match self.scope {
                AvailabilityScope::Space => pick(locale,
                    "Agentes permitidos neste espaço para conversa e delegação.",
                    "Agents allowed in this space for chat and delegation."),
                AvailabilityScope::Workspace => pick(
                    locale,
                    "Agentes e modelos que as sessões deste projeto oferecem ao principal e à delegação.",
                    "Agents and models this project's sessions offer to the principal and to delegation.",
                ),
                AvailabilityScope::Session => pick(
                    locale,
                    "Só para esta sessão. Vale para o que for escolhido daqui em diante.",
                    "Only for this session. Applies to what is picked from now on.",
                ),
            })).children(follow))
            .child(branches)
    }

    fn follow_workspace_switch(&self, availability: &Value, follows: bool, locale: &str) -> Div {
        let model = self.model.clone();
        let workspace = availability["workspace"].clone();
        row()
            .child(pick(locale, "Seguir o projeto", "Follow the project"))
            .child(Switch::new("availability-follow").checked(follows).on_click(move |on, window, cx| {
                let input = match on {
                    true => json!({ "scope": "session" }),
                    false => json!({ "scope": "session", "availability": workspace }),
                };
                parts::fire(&model, "setAvailability", input, window, cx)
            }))
    }
}

fn model_availability_row(checkbox: Checkbox, theme: &Theme) -> Div {
    div()
        .rounded(theme.radius_md)
        .border_1()
        .border_color(theme.line_subtle)
        .bg(theme.surface)
        .px(px(8.))
        .py(px(4.))
        .child(checkbox)
}

struct BranchPosition {
    is_first: bool,
    is_last: bool,
}

fn wired_branch(card: Div, on: bool, position: BranchPosition, wide: bool, theme: &Theme) -> Div {
    const BRANCH: f32 = 24.;
    const PORT_RADIUS: Pixels = px(4.);
    const GAP: f32 = 12.;
    let BranchPosition { is_first, is_last } = position;
    let wire = theme.line_strong;
    let port_center = theme.control.lg / 2.;
    let reach = if wide && is_first { -BRANCH } else { 0. };
    let top = if is_first { 0. } else { GAP };
    let trunk = div().absolute().left(px(0.)).w(px(1.)).bg(wire).top(if is_first { port_center } else { px(0.) });
    let trunk = match is_last {
        true => trunk.h(px(top) + port_center),
        false => trunk.bottom_0(),
    };
    let twig = div().absolute().left(px(reach)).top(port_center + px(top)).w(px(BRANCH - reach)).h(px(1.)).bg(wire);
    let port = div()
        .absolute()
        .left(px(BRANCH) - PORT_RADIUS)
        .top(port_center + px(top) - PORT_RADIUS)
        .size(PORT_RADIUS * 2.)
        .rounded_full()
        .border_1()
        .border_color(if on { theme.accent } else { wire })
        .bg(if on { theme.accent } else { theme.raised });
    div()
        .relative()
        .min_w_0()
        .pl(px(BRANCH))
        .when(!is_first, |this| this.pt(px(GAP)))
        .child(trunk)
        .child(twig)
        .child(card)
        .child(port)
}
