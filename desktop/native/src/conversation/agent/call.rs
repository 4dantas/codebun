use crate::design::kit;
use gpui_kit::component::menu::{PopupMenu, PopupMenuItem};
use gpui_kit::base::A11yDisabledExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::cell::Cell;
use std::rc::Rc;
use std::time::Duration;

use super::context::field;
use super::voice;
use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

pub fn clock(seconds: u64) -> String {
    let (hours, minutes, seconds) = (seconds / 3600, seconds / 60 % 60, seconds % 60);
    let hours = if hours > 0 { format!("{hours}:") } else { String::new() };
    format!("{hours}{minutes:02}:{seconds:02}")
}

pub fn apply_rows(rows: &mut BTreeMap<i64, Value>, delta: &Value) {
    if delta["reset"] == true {
        rows.clear();
    }
    for row in delta["rows"].as_array().into_iter().flatten() {
        if let Some(id) = row["id"].as_i64() {
            rows.insert(id, row.clone());
        }
    }
}

fn phase(state: &str, muted: bool, locale: &str) -> (&'static str, &'static str) {
    let title = match state {
        "listening" if muted => pick(locale, "Microfone fechado", "Microphone closed"),
        "listening" => pick(locale, "Ouvindo…", "Listening…"),
        "transcribing" => pick(locale, "Transcrevendo…", "Transcribing…"),
        "thinking" => pick(locale, "Pensando…", "Thinking…"),
        "speaking" => pick(locale, "Falando…", "Speaking…"),
        _ => pick(locale, "Chamando…", "Calling…"),
    };
    let hint = match state {
        "connecting" => pick(locale, "Preparando a conversa de voz.", "Getting your voice conversation ready."),
        "listening" if muted => pick(locale, "Abra o microfone quando quiser falar.", "Unmute whenever you want to speak."),
        "listening" => pick(locale, "Fale naturalmente. Estou ouvindo.", "Speak naturally. I'm listening."),
        _ => pick(locale, "Use Interromper para cortar a resposta.", "Use Interrupt to cut the answer short."),
    };
    (title, hint)
}

const PROMPTER_VISIBLE_LINES: f32 = 3.;
const PROMPTER_LINES_ABOVE_READING_LINE: f32 = 1.;
const PROMPTER_EASING: f32 = 0.3;
const PROMPTER_SETTLED_DISTANCE: f32 = 0.5;
const PROMPTER_FADE_LINE_FRACTION: f32 = 0.5;
const GLOW_HEIGHT_FRACTION: f32 = 0.8;
const TRANSCRIPT_MAX_HEIGHT: Pixels = px(240.);
const CARD_HORIZONTAL_PADDING: Pixels = px(24.);
const CARD_VERTICAL_MARGIN: Pixels = px(12.);
const SHIMMER_SWEEP: Duration = Duration::from_millis(1600);
const SHIMMER_WIDTH_FRACTION: f32 = 0.5;
const SHIMMER_PEAK_ALPHA: f32 = 0.42;
const SHIMMER_MAX_FPS: f32 = 30.;
const HANDOFF_ICON_TOP_MARGIN: Pixels = px(3.);

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Caption {
    pub text: String,
    pub level: f32,
    pub row_id: Option<i64>,
    pub script: String,
}

impl Caption {
    fn from_event(payload: &Value) -> Self {
        Self {
            text: field(payload, "text").to_owned(),
            level: voice::level(&payload["level"]),
            row_id: payload["rowId"].as_i64(),
            script: field(payload, "script").to_owned(),
        }
    }
}

#[derive(Debug, PartialEq)]
pub struct Prompt {
    pub is_attendant: bool,
    pub spoken: String,
    pub upcoming: String,
}

impl Prompt {
    fn text(&self) -> String {
        [self.spoken.as_str(), self.upcoming.as_str()].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" ")
    }
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

pub fn prompt(rows: &BTreeMap<i64, Value>, caption: &Caption, hearing: &str) -> Option<Prompt> {
    let spoken = collapse_whitespace(&caption.text);
    if !spoken.is_empty() || caption.row_id.is_some() || !caption.script.is_empty() {
        let script = Some(caption.script.as_str()).filter(|script| !script.trim().is_empty());
        let row_text = || caption.row_id.and_then(|id| rows.get(&id)).map(|row| field(row, "text"));
        let full = collapse_whitespace(script.or_else(row_text).unwrap_or_default());
        let upcoming = full.strip_prefix(spoken.as_str()).unwrap_or_default().trim_start().to_owned();
        return Some(Prompt { is_attendant: true, spoken, upcoming });
    }
    let hearing = collapse_whitespace(hearing);
    if !hearing.is_empty() {
        return Some(Prompt { is_attendant: false, spoken: hearing, upcoming: String::new() });
    }
    let row = rows.values().rev().find(|row| row["role"] != "tool")?;
    Some(Prompt { is_attendant: row["role"] != "user", spoken: collapse_whitespace(field(row, "text")), upcoming: String::new() })
}

fn prompter_target(reading_line_top: f32, text_height: f32, line_height: f32) -> f32 {
    let reading_line_in_place = reading_line_top - PROMPTER_LINES_ABOVE_READING_LINE * line_height;
    let last_lines_in_view = text_height - PROMPTER_VISIBLE_LINES * line_height;
    reading_line_in_place.min(last_lines_in_view).max(0.)
}

pub struct CallPanel {
    model: Entity<Model>,
    call: Value,
    locale: String,
    rows: BTreeMap<i64, Value>,
    caption: Caption,
    hearing: String,
    transcript: bool,
    level: f32,
    prompter_offset: f32,
    prompter_target: Rc<Cell<f32>>,
    scroll: ScrollHandle,
    clock: Option<Task<()>>,
    _events: Subscription,
}

impl CallPanel {
    pub fn new(model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let _events = cx.subscribe(&model, |this, _, event: &ModelEvent, cx| match event {
            ModelEvent::Other(name, payload) if name == "callTranscript" => {
                apply_rows(&mut this.rows, payload);
                this.scroll.scroll_to_bottom();
                cx.notify();
            }
            ModelEvent::Other(name, payload) if name == "callSpeech" => {
                this.caption = Caption::from_event(payload);
                cx.notify();
            }
            ModelEvent::Other(name, payload) if name == "callHearing" => {
                this.hearing = payload.as_str().unwrap_or_default().to_owned();
                cx.notify();
            }
            ModelEvent::Other(name, payload) if name == "microphoneLevel" => {
                if this.call["state"] == "listening" && this.call["muted"] != true {
                    this.level = voice::level(payload);
                    cx.notify();
                }
            }
            ModelEvent::Changed(changed) if changed.snapshot => this.sync(cx),
            _ => {}
        });
        let mut this = Self {
            model,
            call: Value::Null,
            locale: String::new(),
            rows: BTreeMap::new(),
            caption: Caption::default(),
            hearing: String::new(),
            transcript: false,
            level: 0.,
            prompter_offset: 0.,
            prompter_target: Rc::new(Cell::new(0.)),
            scroll: ScrollHandle::new(),
            clock: None,
            _events,
        };
        this.sync(cx);
        this
    }

    pub fn on(&self) -> bool {
        self.call.is_object()
    }

    fn sync(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let call = store.snapshot.pointer("/voice/call").cloned().unwrap_or_default();
        let locale = store.locale().to_owned();
        if call == self.call && locale == self.locale {
            return;
        }
        let answered = call["answeredAt"].is_number();
        if !answered {
            self.clock = None;
        } else if self.clock.is_none() {
            self.clock = Some(cx.spawn(async move |this, cx| {
                loop {
                    cx.background_executor().timer(Duration::from_secs(1)).await;
                    if this.update(cx, |_, cx| cx.notify()).is_err() {
                        break;
                    }
                }
            }));
        }
        if call["state"] != self.call["state"] {
            self.level = 0.;
        }
        if !call.is_object() {
            self.caption = Caption::default();
            self.hearing.clear();
        }
        self.call = call;
        self.locale = locale;
        cx.notify();
    }

    fn row(&self, row: &Value, attendant: &str, theme: &Theme) -> Div {
        let locale = self.locale.as_str();
        let text = field(row, "text");
        if row["role"] == "tool" {
            let Ok(step) = serde_json::from_str::<Value>(text) else { return div() };
            let target = field(&step, "target");
            if target.is_empty() {
                return div();
            }
            let principal = target == "principal";
            let to = if principal {
                pick(locale, "Sessão principal", "Main session")
            } else {
                pick(locale, "Subagente", "Subagent")
            };
            let (glyph, color, state) = match field(&step, "state") {
                "queued" => ("Clock", theme.subtle, pick(locale, "na fila", "queued")),
                "running" => ("CircleDashed", theme.accent, pick(locale, "em andamento", "running")),
                "completed" => ("Check", theme.success, pick(locale, "concluído", "done")),
                "failed" => ("X", theme.error, pick(locale, "falhou", "failed")),
                "cancelled" => ("Minus", theme.subtle, pick(locale, "cancelado", "cancelled")),
                _ => ("Dot", theme.subtle, ""),
            };
            let id = row["id"].as_u64().unwrap_or(0);
            let (model, task) = (self.model.clone(), target.to_owned());
            return div()
                .flex()
                .items_start()
                .gap(px(6.))
                .text_size(theme.text_sm.size)
                .line_height(theme.text_sm.line)
                .text_color(theme.muted)
                .child(kit::icon("ArrowRight", theme.icon.xs, theme.subtle).mt(HANDOFF_ICON_TOP_MARGIN))
                .child(
                    div()
                        .id(("call-handoff", id))
                        .flex_1()
                        .min_w_0()
                        .child(format!("{to}: {}", field(&step, "title")))
                        .when(!principal, |line| {
                            line.cursor_pointer()
                                .hover(|style| style.text_color(theme.fg))
                                .on_click(move |_, _, cx| crate::shell::open_agent(&model, Some(task.clone()), cx))
                        }),
                )
                .child(
                    div()
                        .id(("call-handoff-state", id))
                        .flex_shrink_0()
                        .mt(HANDOFF_ICON_TOP_MARGIN)
                        .tooltip(crate::design::key_badge::plain_tooltip(state))
                        .child(kit::icon(glyph, theme.icon.xs, color)),
                );
        }
        let mine = row["role"] == "user";
        let who = if mine { pick(locale, "Você", "You").to_owned() } else { attendant.to_owned() };
        div()
            .child(div().font_family(theme.mono.clone()).text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                .text_color(theme.subtle).child(who))
            .child(div().when(mine, |text| text.text_color(theme.muted)).child(text.to_owned()))
    }
}


impl CallPanel {
    fn speaker(&self, is_attendant: bool, locale: &str, theme: &Theme) -> Div {
        let engine = field(&self.call["agent"], "engine");
        let (mark, name) = if is_attendant {
            (crate::design::art::engine_mark(engine, theme.icon.xs.into(), theme), theme.agents.label(engine))
        } else {
            (kit::icon("Mic", theme.icon.xs, theme.accent).into_any_element(), SharedString::new_static(pick(locale, "Você", "You")))
        };
        div()
            .flex()
            .min_w_0()
            .items_center()
            .gap(px(6.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .font_weight(FontWeight::SEMIBOLD)
            .child(mark)
            .child(div().min_w_0().truncate().child(name))
    }

    fn status_chip(&self, locale: &str, theme: &Theme) -> Div {
        let state = field(&self.call, "state");
        let muted = self.call["muted"] == true && state == "listening";
        let (title, _) = phase(state, muted, locale);
        let tint = if muted { theme.warning } else { theme.accent };
        div()
            .relative()
            .overflow_hidden()
            .flex_shrink_0()
            .flex()
            .items_center()
            .h(theme.control.xs)
            .px(px(8.))
            .rounded(theme.radius_pill)
            .bg(tint.opacity(0.14))
            .text_color(tint)
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .when(is_waiting(state), |chip| chip.child(shimmer(tint)))
            .child(div().relative().child(title))
    }

    fn header(&self, is_attendant: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let answered = self.call["answeredAt"].as_i64();
        let timer = answered.map(|at| clock(((chrono::Utc::now().timestamp_millis() - at).max(0) / 1000) as u64));
        let status = div()
            .flex()
            .flex_wrap()
            .min_w_0()
            .items_center()
            .gap(px(6.))
            .child(self.speaker(is_attendant, locale, theme))
            .when_some(timer, |status, timer| {
                status.child(div().whitespace_nowrap().font_family(theme.mono.clone()).text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line).text_color(theme.subtle).child(timer))
            })
            .child(self.status_chip(locale, theme));
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .gap(px(4.))
            .pl(px(16.))
            .pr(px(8.))
            .py(px(6.))
            .child(
                div().flex().flex_wrap().justify_between().items_center().gap(px(6.))
                    .child(status)
                    .child(self.actions(locale, theme, cx)),
            )
            .children(self.task_link(theme, cx))
    }

    fn task_link(&self, theme: &Theme, cx: &mut Context<Self>) -> Option<Stateful<Div>> {
        let task = self.call["task"]["name"].as_str()?.to_owned();
        let task_id = field(&self.call["task"], "id").to_owned();
        Some(div()
            .id("call-task")
            .min_w_0()
            .truncate()
            .cursor_pointer()
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.muted)
            .hover(|style| style.text_color(theme.fg))
            .tooltip(crate::design::key_badge::plain_tooltip(task.clone()))
            .child(task)
            .on_click(cx.listener(move |this, _, _, cx| crate::shell::open_agent(&this.model, Some(task_id.clone()), cx))))
    }

    fn actions(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let state = field(&self.call, "state");
        let muted = self.call["muted"] == true;
        let can_interrupt = can_interrupt(state);
        let round = |button: Stateful<Div>| button.size(theme.control.sm).rounded(theme.radius_pill).bg(theme.raised);
        let mute_label = if muted { pick(locale, "Abrir o microfone", "Unmute") } else { pick(locale, "Fechar o microfone", "Mute") };
        let mute = round(kit::icon_button("call-mute", if muted { "MicOff" } else { "Mic" }, mute_label, theme))
            .when(muted, |button| button.bg(theme.warning.opacity(0.18)))
            .when(state != "connecting", |button| {
                button.on_click(cx.listener(move |this, _, window, cx| {
                    super::run(&this.model, "callMute", json!({ "muted": !muted }), window, cx)
                }))
            });
        let interrupt = round(kit::icon_button("call-interrupt", "Square", pick(locale, "Interromper", "Interrupt"), theme))
            .when(!can_interrupt, |button| button.opacity(0.5).cursor_default())
            .when(can_interrupt, |button| {
                button.on_click(cx.listener(|this, _, window, cx| super::run(&this.model, "callInterrupt", Value::Null, window, cx)))
            })
            .a11y_disabled(!can_interrupt);
        let settings = round(kit::icon_button("call-settings", "Settings", pick(locale, "Voz e ligações", "Voice and calls"), theme))
            .on_click(cx.listener(|this, _, _, cx| {
                this.model.update(cx, |model, cx| {
                    model.set_ui(cx, |ui| ui.settings_section = Some("voice".into()));
                    model.navigate("settings", cx);
                })
            }));
        let (glyph, transcript_label) = if self.transcript {
            ("ChevronUp", pick(locale, "Ocultar transcrição", "Hide transcript"))
        } else {
            ("ChevronDown", pick(locale, "Mostrar transcrição", "Show transcript"))
        };
        let transcript = kit::icon_button("call-transcript", glyph, transcript_label, theme).size(theme.control.sm).rounded(theme.radius_pill).on_click(
            cx.listener(|this, _, _, cx| {
                this.transcript = !this.transcript;
                cx.notify();
            }),
        );
        div()
            .flex()
            .flex_wrap()
            .flex_shrink_0()
            .max_w_full()
            .justify_end()
            .items_center()
            .gap(px(6.))
            .child(mute)
            .child(interrupt)
            .child(settings)
            .child(transcript)
            .child(end_button(locale, theme).on_click(
                cx.listener(|this, _, window, cx| super::run(&this.model, "callEnd", Value::Null, window, cx)),
            ))
    }

    fn prompter(&mut self, prompt: Option<&Prompt>, locale: &str, theme: &Theme, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let line_height = f32::from(theme.text_xl.line);
        let visible_height = px(line_height * PROMPTER_VISIBLE_LINES);
        let text = prompt.map(Prompt::text).unwrap_or_default();
        let frame = div().relative().h(visible_height).overflow_hidden().px(px(16.));
        if text.is_empty() {
            let state = field(&self.call, "state");
            let (_, hint) = phase(state, self.call["muted"] == true && state == "listening", locale);
            self.prompter_offset = 0.;
            return frame.text_size(theme.text_lg.size).line_height(theme.text_lg.line).text_color(theme.subtle).child(hint);
        }
        let reading_index = prompt.map_or(0, |prompt| prompt.spoken.len());
        let styled = StyledText::new(text.clone()).with_highlights([(
            reading_index..text.len(),
            HighlightStyle { color: Some(theme.subtle), ..Default::default() },
        )]);
        self.ease_prompter(window, cx);
        let (layout, target, view) = (styled.layout().clone(), self.prompter_target.clone(), cx.entity().downgrade());
        let tracked = div().relative().top(px(-self.prompter_offset)).child(styled).on_children_prepainted(move |_, _, cx| {
            let Some(reading_line) = layout.position_for_index(reading_index) else { return };
            let bounds = layout.bounds();
            let next = prompter_target(f32::from(reading_line.y - bounds.top()), f32::from(bounds.size.height), f32::from(layout.line_height()));
            if (next - target.get()).abs() > PROMPTER_SETTLED_DISTANCE {
                target.set(next);
                let view = view.clone();
                cx.defer(move |cx| {
                    view.update(cx, |_, cx| cx.notify()).ok();
                });
            }
        });
        let fade = linear_gradient(180., linear_color_stop(theme.surface, 0.), linear_color_stop(theme.surface.opacity(0.), 1.));
        frame
            .text_size(theme.text_xl.size)
            .line_height(theme.text_xl.line)
            .font_weight(FontWeight::MEDIUM)
            .text_color(theme.fg)
            .child(tracked)
            .when(self.prompter_offset > PROMPTER_SETTLED_DISTANCE, |frame| {
                frame.child(div().absolute().top_0().left_0().right_0().h(theme.text_xl.line * PROMPTER_FADE_LINE_FRACTION).bg(fade))
            })
    }

    fn ease_prompter(&mut self, window: &mut Window, cx: &App) {
        let target = self.prompter_target.get();
        let distance = target - self.prompter_offset;
        if cx.reduce_motion() || distance.abs() <= PROMPTER_SETTLED_DISTANCE {
            self.prompter_offset = target;
            return;
        }
        self.prompter_offset += distance * PROMPTER_EASING;
        window.request_animation_frame();
    }

    fn glow(&self, is_attendant: bool, theme: &Theme) -> Div {
        let speaking = is_attendant && self.call["state"] == "speaking";
        let (tint, level) = if speaking { (theme.muted, self.caption.level) } else { (theme.info, self.level) };
        div()
            .absolute()
            .bottom_0()
            .left_0()
            .right_0()
            .h(relative(GLOW_HEIGHT_FRACTION))
            .rounded_b(theme.radius_xl)
            .bg(voice::glow(tint, level))
    }

    fn transcript_list(&self, attendant: &str, locale: &str, theme: &Theme) -> Stateful<Div> {
        let rows: Vec<Div> = self.rows.values().map(|row| self.row(row, attendant, theme)).collect();
        let empty = rows.is_empty();
        div()
            .id("call-rows")
            .max_h(TRANSCRIPT_MAX_HEIGHT)
            .flex()
            .flex_col()
            .gap(px(12.))
            .px(px(16.))
            .py(px(12.))
            .border_t_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .when(empty, |list| {
                list.child(div().text_color(theme.subtle).child(pick(
                    locale,
                    "Fale quando quiser. O que for trabalho vai para a sessão principal.",
                    "Speak whenever you like. Whatever is work goes to the main session.",
                )))
            })
            .children(rows)
    }
}

fn end_button(locale: &str, theme: &Theme) -> Stateful<Div> {
    let label = pick(locale, "Encerrar", "End");
    let (foreground, focus) = (theme.on_accent, theme.fg);
    div()
        .id("call-end")
        .role(Role::Button)
        .aria_label(label)
        .tab_index(0)
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(4.))
        .h(theme.control.sm)
        .px(px(12.))
        .rounded(theme.radius_pill)
        .border_1()
        .border_color(transparent_black())
        .bg(theme.error)
        .text_color(foreground)
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .font_weight(FontWeight::SEMIBOLD)
        .cursor_pointer()
        .hover(move |style| style.border_color(foreground))
        .focus_visible(move |style| style.border_color(focus))
        .child(kit::icon("X", theme.icon.sm, foreground))
        .child(label)
}

fn is_waiting(state: &str) -> bool {
    matches!(state, "connecting" | "transcribing" | "thinking")
}

fn shimmer(tint: Hsla) -> impl IntoElement {
    let (clear, lit) = (tint.opacity(0.), tint.opacity(SHIMMER_PEAK_ALPHA));
    let half = |from: Hsla, to: Hsla| div().h_full().flex_1().bg(linear_gradient(90., linear_color_stop(from, 0.), linear_color_stop(to, 1.)));
    let travel = 1. - SHIMMER_WIDTH_FRACTION;
    div()
        .absolute()
        .top_0()
        .bottom_0()
        .w(relative(SHIMMER_WIDTH_FRACTION))
        .flex()
        .child(half(clear, lit))
        .child(half(lit, clear))
        .with_animation(
            "call-status-shimmer",
            Animation::new(SHIMMER_SWEEP).repeat().with_max_fps(SHIMMER_MAX_FPS),
            move |band, progress| band.left(relative(progress * travel)).opacity((progress * std::f32::consts::PI).sin()),
        )
}

fn can_interrupt(state: &str) -> bool {
    state != "connecting" && state != "listening"
}

impl Render for CallPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        if !self.on() {
            return div();
        }
        let theme = Theme::global(cx).clone();
        let locale = self.locale.clone();
        let locale = locale.as_str();
        let prompt = prompt(&self.rows, &self.caption, &self.hearing);
        let is_attendant = prompt.as_ref().map_or(self.call["state"] == "speaking", |prompt| prompt.is_attendant);
        let header = self.header(is_attendant, locale, &theme, cx);
        let prompter = self.prompter(prompt.as_ref(), locale, &theme, window, cx);
        let transcript = self.transcript.then(|| {
            let attendant = theme.agents.name(field(&self.call["agent"], "engine"));
            self.transcript_list(attendant, locale, &theme)
        });
        let card = div()
            .relative()
            .flex()
            .flex_col()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.line)
            .bg(theme.surface)
            .shadow_md()
            .child(self.glow(is_attendant, &theme))
            .child(header)
            .child(prompter.mb(px(16.)))
            .children(transcript);
        div().w_full().flex_shrink_0().px(CARD_HORIZONTAL_PADDING).py(CARD_VERTICAL_MARGIN).child(card)
    }
}

fn choice(engine: Option<&str>, model: Option<&str>, effort: &Value) -> Value {
    let mut input = json!({});
    if let Some(engine) = engine {
        input["engine"] = engine.into();
    }
    if let Some(model) = model {
        input["model"] = model.into();
    }
    if effort.is_string() {
        input["effort"] = effort.clone();
    }
    input
}

pub fn agent_menu(
    mut menu: PopupMenu,
    model: &Entity<Model>,
    catalogue: &[(String, String, Vec<Value>)],
    cx: &App,
) -> PopupMenu {
    let store = &model.read(cx).store;
    let locale = store.locale().to_owned();
    let locale = locale.as_str();
    let current = store.snapshot.pointer("/voice/callAgent").cloned().unwrap_or_default();
    let effort = current["effort"].clone();
    let item = |label: String, checked: bool, input: Value| {
        let model = model.clone();
        PopupMenuItem::new(label)
            .checked(checked)
            .on_click(move |_, window, cx| super::run(&model, "setCallAgent", input.clone(), window, cx))
    };
    menu = menu.item(item(
        pick(locale, "Automático — modelo rápido do agente da conversa", "Automatic — a fast model of the conversation's agent")
            .to_owned(),
        !current.is_object(),
        choice(None, None, &effort),
    ));
    for (engine, name, models) in catalogue {
        let chosen = current["engine"].as_str() == Some(engine);
        menu = menu.separator().label(SharedString::from(name.clone())).item(item(
            pick(locale, "Padrão do agente", "The agent's default").to_owned(),
            chosen && !current["model"].is_string(),
            choice(Some(engine), None, &effort),
        ));
        for entry in models {
            let id = field(entry, "id");
            let label = entry["name"].as_str().unwrap_or(id).to_owned();
            menu = menu.item(item(
                label,
                chosen && current["model"].as_str() == Some(id),
                choice(Some(engine), Some(id), &effort),
            ));
        }
    }
    menu
}

#[cfg(test)]
mod tests {
    use super::{Caption, Prompt, apply_rows, choice, clock, is_waiting, phase, prompt, prompter_target};
    use serde_json::{Value, json};
    use std::collections::BTreeMap;

    #[test]
    fn transcript_deltas_replace_rows_and_the_call_clock_formats_elapsed_time() {
        assert_eq!(clock(42), "00:42");
        assert_eq!(clock(3723), "1:02:03");
        let mut rows = BTreeMap::new();
        apply_rows(&mut rows, &json!({"rows": [{"id": 2, "text": "b"}, {"id": 1, "text": "a"}]}));
        apply_rows(&mut rows, &json!({"rows": [{"id": 2, "text": "bb"}]}));
        assert_eq!(rows.values().map(|r| r["text"].as_str().unwrap()).collect::<Vec<_>>(), ["a", "bb"]);
        apply_rows(&mut rows, &json!({"reset": true, "rows": []}));
        assert!(rows.is_empty());
        assert_eq!(phase("listening", true, "en").0, "Microphone closed");
        assert_eq!(phase("speaking", false, "pt").1, "Use Interromper para cortar a resposta.");
        assert!(is_waiting("thinking") && is_waiting("transcribing") && !is_waiting("speaking") && !is_waiting("listening"));
        assert_eq!(choice(None, None, &Value::Null), json!({}));
        assert_eq!(
            choice(Some("codex"), Some("m"), &json!("low")),
            json!({"engine": "codex", "model": "m", "effort": "low"})
        );
    }

    #[test]
    fn the_prompter_lights_the_spoken_words_and_keeps_the_reading_line_in_view() {
        let mut rows = BTreeMap::new();
        apply_rows(&mut rows, &json!({"rows": [
            {"id": 1, "role": "user", "text": "O que falta?"},
            {"id": 2, "role": "assistant", "text": "Vou verificar\n o andamento."},
            {"id": 3, "role": "tool", "text": "{}"}
        ]}));
        let speaking = Caption { text: "Vou verificar".into(), level: 0.4, row_id: Some(2), script: String::new() };
        assert_eq!(
            prompt(&rows, &speaking, ""),
            Some(Prompt { is_attendant: true, spoken: "Vou verificar".into(), upcoming: "o andamento.".into() })
        );
        let finished = prompt(&rows, &Caption::default(), "").unwrap();
        assert!(finished.is_attendant && finished.upcoming.is_empty() && finished.spoken == "Vou verificar o andamento.");
        apply_rows(&mut rows, &json!({"rows": [{"id": 4, "role": "user", "text": "Obrigado"}]}));
        assert!(!prompt(&rows, &Caption::default(), "").unwrap().is_attendant);
        assert_eq!(prompt(&BTreeMap::new(), &Caption::default(), ""), None);
        let scripted = Caption { text: "O plano".into(), level: 0., row_id: Some(2), script: "O plano é simples.".into() };
        assert_eq!(prompt(&rows, &scripted, "").unwrap().upcoming, "é simples.");
        let live = prompt(&rows, &Caption::default(), " Quero  saber ").unwrap();
        assert_eq!((live.is_attendant, live.spoken.as_str()), (false, "Quero saber"));
        assert!(prompt(&rows, &scripted, "Quero saber").unwrap().is_attendant);
        assert_eq!(prompter_target(20., 60., 20.), 0.);
        assert_eq!(prompter_target(100., 200., 20.), 80.);
        assert_eq!(prompter_target(100., 120., 20.), 60.);
    }
}
