use crate::design::glyph::Glyph;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu};
use gpui_kit::component::progress::ProgressCircle;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::agent;
use crate::conversation::chat::prefs::{self, Prefs};
use crate::conversation::chat::PreviewState;
use crate::conversation::composer::Chip;
use crate::conversation::session_analysis::{OpenSessionAnalysis, ShowAnalysisMessage};
use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::design::key_badge::tooltip;
use crate::shell::{working_agents, badged, entry, focus_control, ghost_button, icon, icon_colors, text_at, toggle_inspector, toggle_sidebar, watch};
use crate::host::store::Store;
use crate::design::theme::Theme;

const WARNING_CONTEXT_PERCENT: f64 = 70.;
const CRITICAL_CONTEXT_PERCENT: f64 = 90.;
const CENTS_PER_DOLLAR: u64 = 100;
const CALL_MENU_MAX_HEIGHT: f32 = 420.;

pub(crate) const AGENT_HEADER_HEIGHT: f32 = 40.;

#[derive(Clone, Copy, Debug, PartialEq)]
enum ContextPressure {
    Normal,
    Warning,
    Critical,
}

#[derive(Clone, Debug, PartialEq)]
struct ContextMeter {
    percent: f32,
    level: ContextPressure,
    hint: SharedString,
}

fn context_meter(usage: &Value, is_portuguese: bool) -> Option<ContextMeter> {
    let used_tokens = usage["contextTokens"].as_f64()?;
    let context_capacity = usage["contextWindow"].as_f64().filter(|window| *window > 0.)?;
    let used_percent = used_tokens * 100. / context_capacity;
    let level = if used_percent > CRITICAL_CONTEXT_PERCENT {
        ContextPressure::Critical
    } else if used_percent >= WARNING_CONTEXT_PERCENT {
        ContextPressure::Warning
    } else {
        ContextPressure::Normal
    };
    let (label, separator) = if is_portuguese { ("Contexto", "de") } else { ("Context", "of") };
    let mut hint = format!("{label}: {} {separator} {} ({used_percent:.0}%)", compact_rounded_tokens(used_tokens, is_portuguese), compact_rounded_tokens(context_capacity, is_portuguese));
    if usage["estimated"] == true {
        hint += if is_portuguese { ", estimativa" } else { ", estimate" };
    }
    Some(ContextMeter { percent: used_percent.clamp(0., 100.) as f32, level, hint: hint.into() })
}

#[derive(PartialEq)]
struct HeaderState {
    is_portuguese: bool,
    conversation: SharedString,
    title: SharedString,
    usage: Option<(SharedString, SharedString)>,
    context: Option<ContextMeter>,
    is_starred: bool,
    is_in_call: bool,
    active_agent_count: usize,
    sidebar: bool,
    inspector: bool,
}

fn header_state(store: &Store) -> HeaderState {
    let is_portuguese = store.locale() == "pt";
    let conversation = store.conversation_id().unwrap_or_default();
    let session = store
        .sessions
        .iter()
        .flat_map(|sessions| &sessions.list)
        .find(|session| session.id == conversation);
    let mut title = text_at(store, "/conversation/title");
    if title.is_empty() {
        title = session.map(|session| session.title.clone()).unwrap_or_default().into();
    }
    let title: SharedString = title.split_whitespace().collect::<Vec<_>>().join(" ").into();
    let principal_id = text_at(store, "/principal/id");
    let principal_usage = store.snapshot.get("usage").and_then(|usage| usage.get(principal_id.as_ref()));
    let usage = principal_usage.and_then(|usage| format_header_usage(usage, is_portuguese));
    let context = principal_usage.and_then(|usage| context_meter(usage, is_portuguese));
    HeaderState {
        context,
        is_portuguese,
        conversation: conversation.to_owned().into(),
        title,
        usage,
        is_starred: session.is_some_and(|session| session.starred == Some(true)),
        is_in_call: store.snapshot.pointer("/voice/call").is_some_and(Value::is_object),
        active_agent_count: working_agents(store),
        sidebar: store.ui.sidebar,
        inspector: store.ui.inspector,
    }
}

fn format_header_usage(usage: &Value, is_portuguese: bool) -> Option<(SharedString, SharedString)> {
    let (input_tokens, output_tokens) = (usage["inputTokens"].as_f64(), usage["outputTokens"].as_f64());
    if input_tokens.is_none() && output_tokens.is_none() {
        return None;
    }
    let tokens = format!("↑{} ↓{}", compact_rounded_tokens(input_tokens.unwrap_or(0.), is_portuguese), compact_rounded_tokens(output_tokens.unwrap_or(0.), is_portuguese));
    let displayed_usage = usage["costUsd"].as_f64().map_or_else(|| tokens.clone(), |cost| usd_from_rounded_cents(cost, is_portuguese));
    let locale = if is_portuguese { "pt" } else { "en" };
    let hint = if usage["estimated"] == true {
        pick(locale, "Tokens enviados e recebidos nesta sessão (estimativa)", "Tokens sent and received in this session (estimate)")
    } else {
        pick(locale, "Tokens enviados e recebidos nesta sessão", "Tokens sent and received in this session")
    };
    Some((displayed_usage.into(), format!("{hint}: {tokens}").into()))
}

fn compact_rounded_tokens(value: f64, is_portuguese: bool) -> String {
    use crate::design::format::{COMPACT_UNIT_PROMOTION_THRESHOLD, compact_unit, decimal_tenth, format_compact_suffix};

    let locale = if is_portuguese { "pt" } else { "en" };
    match compact_unit(value, COMPACT_UNIT_PROMOTION_THRESHOLD, false) {
        Some((scale, english, portuguese)) => {
            let scaled = decimal_tenth(value / scale, locale);
            format_compact_suffix(&scaled, locale, english, portuguese, '\u{a0}')
        }
        None => format!("{value:.0}"),
    }
}

fn usd_from_rounded_cents(value: f64, is_portuguese: bool) -> String {
    let cents = (value.max(0.) * CENTS_PER_DOLLAR as f64).round() as u64;
    let mut whole = (cents / CENTS_PER_DOLLAR).to_string();
    let (group, point, symbol) = if is_portuguese { ('.', ',', "US$\u{a0}") } else { (',', '.', "$") };
    for at in (1..whole.len()).rev().skip(2).step_by(3) {
        whole.insert(at, group);
    }
    format!("{symbol}{whole}{point}{:02}", cents % CENTS_PER_DOLLAR)
}

pub struct AgentHeader {
    model: Entity<Model>,
    open_session_analysis: OpenSessionAnalysis,
    state: HeaderState,
    catalogue: Vec<(String, String, Vec<Value>)>,
    is_call_menu_open: bool,
    is_more_menu_open: bool,
    _changes: Subscription,
    _globals: [Subscription; 2],
}

impl AgentHeader {
    pub fn new(model: Entity<Model>, open_session_analysis: OpenSessionAnalysis, cx: &mut Context<Self>) -> Self {
        let _changes = watch(&model, cx, true, header_state, |view: &mut Self| &mut view.state);
        let state = header_state(&model.read(cx).store);
        let _globals = [
            cx.observe_global::<Prefs>(|_, cx| cx.notify()),
            cx.observe_global::<PreviewState>(|_, cx| cx.notify()),
        ];
        Self {
            model, open_session_analysis, state, catalogue: Vec::new(),
            is_call_menu_open: false, is_more_menu_open: false, _changes, _globals,
        }
    }

    fn load_agents(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let connected: Vec<(String, String)> = store.snapshot["plugins"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|plugin| plugin["connected"] == true)
            .filter_map(|plugin| {
                let id = plugin["id"].as_str()?;
                Some((id.to_owned(), plugin["name"].as_str().unwrap_or(id).to_owned()))
            })
            .collect();
        self.catalogue.retain(|(id, ..)| connected.iter().any(|(engine, _)| engine == id));
        for (engine, name) in connected {
            if !self.catalogue.iter().any(|(id, ..)| *id == engine) {
                self.catalogue.push((engine.clone(), name, Vec::new()));
            }
            let answer = self.model.read(cx).call("callModels", json!({ "engine": engine, "refresh": true }), cx);
            cx.spawn(async move |this, cx| {
                if let Ok(Value::Array(models)) = answer.await {
                    let _ = this.update(cx, |this, _| {
                        if let Some(entry) = this.catalogue.iter_mut().find(|(id, ..)| *id == engine) {
                            entry.2 = models;
                        }
                    });
                }
            })
            .detach();
        }
    }

    fn call_pressed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let snapshot = &self.model.read(cx).store.snapshot;
        let is_enabled_at = |pointer: &str| snapshot.pointer(pointer) == Some(&json!(true));
        let (is_voice_supported, is_voice_installed, is_side_question) =
            (is_enabled_at("/voice/supported"), is_enabled_at("/voice/installed"), snapshot["sideConversation"].is_object());
        if self.state.is_in_call {
            return agent::run(&self.model, "callEnd", Value::Null, window, cx);
        }
        if is_side_question || !is_voice_supported {
            return;
        }
        if !is_voice_installed {
            return agent::voice::open_setup(&self.model, window, cx);
        }
        agent::run(&self.model, "callStart", json!({}), window, cx);
    }
}

fn toolbar_button(id: &'static str, active: bool, label: impl Into<SharedString>, theme: &Theme) -> Stateful<Div> {
    let label = label.into();
    focus_control(ghost_button(id, theme.control.xs, active, label.clone(), theme), theme)
        .aria_label(label)
}

fn toolbar_icon(name: &str, active: bool, theme: &Theme) -> Glyph {
    let (muted, fg) = icon_colors(false, theme);
    icon(name, active, theme.icon.sm, if active { theme.accent } else { muted }, if active { theme.accent } else { fg })
}

fn usage_label(displayed_usage: SharedString, hint: SharedString, theme: &Theme) -> Stateful<Div> {
    div()
        .id("usage-tokens")
        .flex_shrink_0()
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .text_color(theme.subtle)
        .tooltip(tooltip(hint))
        .child(displayed_usage)
}

fn context_ring(meter: ContextMeter, theme: &Theme) -> Stateful<Div> {
    let color = match meter.level {
        ContextPressure::Normal => theme.muted,
        ContextPressure::Warning => theme.warning,
        ContextPressure::Critical => theme.error,
    };
    div()
        .id("context-meter")
        .flex_shrink_0()
        .size(theme.control.xs)
        .flex()
        .items_center()
        .justify_center()
        .tooltip(tooltip(meter.hint.clone()))
        .child(ProgressCircle::new("context-ring").value(meter.percent).color(color).accessibility_label(meter.hint).size(theme.icon.sm))
}

impl AgentHeader {
    fn locale(&self) -> &'static str {
        if self.state.is_portuguese { "pt" } else { "en" }
    }

    fn sidebar_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let (locale, open) = (self.locale(), self.state.sidebar);
        let label = if open {
            pick(locale, "Ocultar barra lateral (Ctrl+B)", "Hide sidebar (Ctrl+B)")
        } else {
            pick(locale, "Mostrar barra lateral (Ctrl+B)", "Show sidebar (Ctrl+B)")
        };
        toolbar_button("sidebar", open, label, theme)
            .child(toolbar_icon("PanelLeft", open, theme))
            .on_click(cx.listener(|this, _, _, cx| toggle_sidebar(&this.model, cx)))
    }

    fn title(&self, theme: &Theme) -> Div {
        let title = if self.state.title.is_empty() {
            pick(self.locale(), "Nova conversa", "New conversation").into()
        } else {
            self.state.title.clone()
        };
        div()
            .flex_1()
            .min_w(px(96.))
            .pl(px(4.))
            .truncate()
            .text_size(theme.text_md.size)
            .line_height(theme.text_md.line)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .child(title)
    }

    fn reasoning_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let is_reasoning_visible = prefs::reasoning(cx);
        let label = pick(self.locale(), "Mostrar ou ocultar o raciocínio (Ctrl+T)", "Show or hide reasoning (Ctrl+T)");
        toolbar_button("reasoning", is_reasoning_visible, label, theme)
            .child(toolbar_icon("Brain", is_reasoning_visible, theme))
            .on_click(|_, _, cx| prefs::change(cx, |prefs| prefs.reasoning = !prefs.reasoning))
    }

    fn call_group(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (locale, is_in_call) = (self.locale(), self.state.is_in_call);
        let (muted, fg) = icon_colors(false, theme);
        let color = if is_in_call { theme.success } else { muted };
        let label = if is_in_call { pick(locale, "Encerrar a ligação", "End the call") } else { pick(locale, "Ligar", "Call") };
        let call_menu_label = pick(locale, "Quem atende a ligação", "Who answers the call");
        let ring = crate::design::kit::focus_ring(theme);
        let engine_chip = Chip::new("call-who", theme, theme.muted)
            .w(px(16.))
            .ml(px(-2.))
            .px(px(0.))
            .justify_center()
            .when(!self.is_call_menu_open, |chip| chip.tooltip(tooltip(call_menu_label)))
            .child(icon("ChevronDown", false, theme.icon.xs, muted, fg));
        let header = cx.entity();
        div()
            .flex()
            .flex_shrink_0()
            .child(
                toolbar_button("call", is_in_call, label, theme)
                    .child(icon(if is_in_call { "PhoneOff" } else { "Phone" }, is_in_call, theme.icon.sm, color, if is_in_call { color } else { fg }))
                    .on_click(cx.listener(|this, _, window, cx| this.call_pressed(window, cx))),
            )
            .child(if is_in_call {
                engine_chip.into_any_element()
            } else {
                engine_chip
                    .role(Role::Button)
                    .aria_label(call_menu_label)
                    .tab_index(0)
                    .focus_visible(move |style| style.shadow(ring.clone()))
                    .dropdown_menu_with_anchor(Anchor::TopRight, {
                        let header = header.clone();
                        move |menu: PopupMenu, _, cx| {
                            let this = header.read(cx);
                            agent::call::agent_menu(menu.scrollable(true).max_h(px(CALL_MENU_MAX_HEIGHT)), &this.model, &this.catalogue, cx)
                        }
                    })
                    .on_open_change(move |open, _, cx| {
                        header.update(cx, |this, cx| {
                            this.is_call_menu_open = *open;
                            if *open {
                                this.load_agents(cx);
                            }
                            cx.notify();
                        });
                    })
                    .into_any_element()
            })
    }

    fn side_panel_button(&self, open: bool, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale();
        let label = match open {
            true => pick(locale, "Ocultar painel lateral", "Hide side panel"),
            false => pick(locale, "Abrir recursos da conversa", "Open conversation resources"),
        };
        toolbar_button("preview", open, label, theme)
            .child(toolbar_icon("PanelRight", open, theme))
            .on_click(cx.listener(|this, _, _, cx| agent::signal(&this.model, "preview", Value::Null, cx)))
    }

    fn inspector_button(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let (locale, active_agent_count, open) = (self.locale(), self.state.active_agent_count, self.state.inspector);
        let mut label = pick(locale, "Orquestrador: ver os agentes", "Orchestrator: show the agents").to_owned();
        if active_agent_count > 0 {
            label += &format!(": {} {}", active_agent_count, pick(locale, "trabalhando", "working"));
        }
        label += " (F5)";
        toolbar_button("inspector", open, label, theme)
            .child(badged(toolbar_icon("Orchestrator", open, theme), active_agent_count, (6.6, 5.4), theme))
            .on_click(cx.listener(|this, _, _, cx| toggle_inspector(&this.model, cx)))
    }

    fn more_menu(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let open_session_analysis = self.open_session_analysis;
        let locale = self.locale();
        let (muted, fg) = icon_colors(false, theme);
        let model = self.model.clone();
        let conversation = self.state.conversation.to_string();
        let is_starred = self.state.is_starred;
        let label = pick(locale, "Mais ações", "More actions");
        let ring = crate::design::kit::focus_ring(theme);
        let header = cx.entity();
        Chip::new("more", theme, muted)
            .role(Role::Button)
            .aria_label(label)
            .tab_index(0)
            .focus_visible(move |style| style.shadow(ring.clone()))
            .w(theme.control.xs)
            .px(px(0.))
            .justify_center()
            .when(!self.is_more_menu_open, |chip| chip.tooltip(tooltip(label)))
            .child(icon("Ellipsis", false, theme.icon.sm, muted, fg))
            .dropdown_menu_with_anchor(Anchor::TopRight, move |menu: PopupMenu, _, _| {
                let star_label = match is_starred {
                    true => pick(locale, "Remover dos favoritos", "Unstar session"),
                    false => pick(locale, "Favoritar sessão", "Star session"),
                };
                let (find_model, review_model, star_model, orchestrator_model, insights_model) =
                    (model.clone(), model.clone(), model.clone(), model.clone(), model.clone());
                let (star_conversation, insights_conversation) = (conversation.clone(), conversation.clone());
                let (changes_model, browser_model) = (model.clone(), model.clone());
                menu.item(entry(pick(locale, "Buscar na conversa", "Find in conversation"), "Ctrl+F", Some("Search"), move |_, cx| {
                    agent::signal(&find_model, "search", Value::Null, cx)
                }))
                .item(entry(pick(locale, "Revisar alterações", "Review changes"), "", Some("GitCompareArrows"), move |window, cx| {
                    agent::review::open(&review_model, None, window, cx)
                }))
                .item(entry(pick(locale, "Ver alterações da sessão", "Show session changes"), "", Some("FileDiff"), move |_, cx| {
                    agent::signal(&changes_model, "changes", Value::Null, cx)
                }))
                .item(entry(pick(locale, "Abrir navegador", "Open browser"), "", Some("Globe"), move |_, cx| {
                    agent::signal(&browser_model, "browse", Value::Null, cx)
                }))
                .item(entry(star_label, "", Some("Star"), move |_, cx| {
                    let input = json!({"id": star_conversation, "starred": !is_starred});
                    star_model.read(cx).call("setSessionStarred", input, cx).detach();
                }))
                .separator()
                .item(entry(pick(locale, "Configurar o orquestrador", "Configure the orchestrator"), "", Some("Layers"), move |_, cx| {
                    orchestrator_model.update(cx, |model, cx| model.navigate("orchestrator", cx))
                }))
                .item(entry(pick(locale, "Analisar sessão", "Analyze session"), "", Some("ScanSearch"), move |window, cx| {
                    let chat = insights_model.clone();
                    let show: ShowAnalysisMessage =
                        std::rc::Rc::new(move |id, _, cx| agent::signal(&chat, "reveal", json!({ "id": id }), cx));
                    open_session_analysis(insights_model.clone(), insights_conversation.clone(), Some(show), window, cx);
                }))
            })
            .on_open_change(move |open, _, cx| {
                header.update(cx, |this, cx| {
                    this.is_more_menu_open = *open;
                    cx.notify();
                });
            })
    }
}

impl Render for AgentHeader {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let preview = cx.try_global::<PreviewState>().copied().unwrap_or_default();
        div()
            .w_full()
            .h(px(AGENT_HEADER_HEIGHT))
            .flex_shrink_0()
            .flex()
            .items_center()
            .gap(px(4.))
            .pl(px(8.))
            .pr(px(4.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(self.sidebar_button(theme, cx))
            .child(self.title(theme))
            .when_some(self.state.usage.clone(), |header, (displayed_usage, hint)| header.child(usage_label(displayed_usage, hint, theme)))
            .when_some(self.state.context.clone(), |this, meter| this.child(context_ring(meter, theme)))
            .child(self.reasoning_button(theme, cx))
            .child(self.inspector_button(theme, cx))
            .child(self.call_group(theme, cx))
            .child(self.side_panel_button(preview.open, theme, cx))
            .child(self.more_menu(theme, cx))
    }
}

#[cfg(test)]
mod tests {
    use super::{ContextPressure, compact_rounded_tokens, context_meter, usd_from_rounded_cents};
    use serde_json::json;

    #[test]
    fn context_meter_needs_both_numbers_and_colours_by_range() {
        let meter = |used_tokens: u32, is_portuguese| context_meter(&json!({"contextTokens": used_tokens, "contextWindow": 200_000}), is_portuguese).unwrap();
        let normal = meter(124_000, true);
        assert_eq!((normal.percent, normal.level), (62., ContextPressure::Normal));
        assert_eq!(normal.hint.as_ref(), "Contexto: 124\u{a0}mil de 200\u{a0}mil (62%)");
        assert_eq!(meter(124_000, false).hint.as_ref(), "Context: 124K of 200K (62%)");
        assert_eq!(meter(139_999, false).level, ContextPressure::Normal);
        assert_eq!(meter(140_000, false).level, ContextPressure::Warning);
        assert_eq!(meter(180_000, false).level, ContextPressure::Warning);
        assert_eq!(meter(180_001, false).level, ContextPressure::Critical);
        assert_eq!(meter(250_000, false).percent, 100.);
        let estimate = json!({"contextTokens": 1000, "contextWindow": 2000, "estimated": true});
        assert!(context_meter(&estimate, true).unwrap().hint.ends_with(", estimativa"));
        assert!(context_meter(&estimate, false).unwrap().hint.ends_with(", estimate"));
        for missing in [json!({"contextTokens": 1}), json!({"contextWindow": 1}), json!({"contextTokens": 1, "contextWindow": 0})] {
            assert!(context_meter(&missing, false).is_none(), "{missing}");
        }
    }

    #[test]
    fn formats_token_counts_and_us_dollars_in_both_locales() {
        assert_eq!(compact_rounded_tokens(48_210., false), "48.2K");
        assert_eq!(compact_rounded_tokens(48_210., true), "48,2\u{a0}mil");
        assert_eq!(compact_rounded_tokens(6_000., false), "6K");
        assert_eq!(compact_rounded_tokens(999., false), "999");
        assert_eq!(compact_rounded_tokens(999_999., false), "1M");
        assert_eq!(usd_from_rounded_cents(0.94, false), "$0.94");
        assert_eq!(usd_from_rounded_cents(1_234_567.5, true), "US$\u{a0}1.234.567,50");
        assert_eq!(usd_from_rounded_cents(100., false), "$100.00");
    }
}
