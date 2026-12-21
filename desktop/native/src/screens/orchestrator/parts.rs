use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::{Disableable as _, Icon};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::model::{self, Tone};
use crate::design::i18n::pick;
use crate::design::kit;
pub(crate) use crate::design::kit::segmented;
use crate::host::model::Model;
use crate::design::theme::Theme;
use crate::screens::{git::section_label, settings::ui};

pub fn tone(tone: Tone, theme: &Theme) -> Hsla {
    match tone {
        Tone::Neutral => theme.subtle,
        Tone::Accent => theme.accent,
        Tone::Success => theme.success,
        Tone::Warning => theme.warning,
        Tone::Error => theme.error,
        Tone::Info => theme.info,
    }
}

pub fn dot(color: Hsla) -> Div {
    div().size(px(6.)).flex_shrink_0().rounded_full().bg(color)
}

pub fn row() -> Div {
    div().flex().items_center().gap(px(8.))
}

pub fn col() -> Div {
    div().flex().flex_col()
}

pub fn text_xs(theme: &Theme) -> Div {
    div().text_size(theme.text_xs.size).line_height(theme.text_xs.line)
}

pub fn text_sm(theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line)
}

pub fn mono_xs(theme: &Theme) -> Div {
    text_xs(theme).font_family(theme.mono.clone()).flex_shrink_0()
}

pub fn badge(label: impl Into<SharedString>, kind: Tone, theme: &Theme) -> Div {
    let color = if kind == Tone::Neutral { theme.muted } else { tone(kind, theme) };
    ui::badge(label, color, theme)
        .font_family(theme.mono.clone())
}

#[derive(Clone, Copy, PartialEq)]
pub enum Variant {
    Secondary,
    Primary,
    Ghost,
}

pub fn button(
    id: impl Into<ElementId>,
    glyph: Option<&str>,
    label: impl Into<SharedString>,
    variant: Variant,
    enabled: bool,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Button {
    let button = kit::small_button(id, label).flex_shrink_0().disabled(!enabled).on_click(on_click);
    let button = match variant {
        Variant::Primary => button.primary(),
        Variant::Secondary => button,
        Variant::Ghost => button.ghost(),
    };
    button.when_some(glyph, |button, name| button.icon(Icon::default().path(kit::icon_path(name))))
}

pub fn hint_icon(id: impl Into<ElementId>, glyph: &str, size: impl Into<Pixels>, color: Hsla, label: impl Into<SharedString>) -> Stateful<Div> {
    hinted(id, label).child(kit::icon(glyph, size.into(), color))
}

pub fn hinted(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Stateful<Div> {
    div().id(id).flex().flex_shrink_0().items_center().gap(px(4.)).tooltip(crate::design::key_badge::tooltip(label.into()))
}

pub fn state_icon(id: impl Into<ElementId>, state: &str, locale: &str, theme: &Theme) -> Stateful<Div> {
    let (kind, label_pt, label_en) = model::state_style(state);
    hint_icon(id, state_glyph(state), theme.icon.sm, tone(kind, theme), pick(locale, label_pt, label_en))
}

pub fn state_glyph(state: &str) -> &'static str {
    match state {
        "idle" => "Circle",
        "queued" => "Clock",
        "starting" | "running" => "Play",
        "waiting" => "MessageCircleQuestion",
        "cancelling" => "CircleStop",
        "completed" => "CheckCircle2",
        "failed" => "CircleAlert",
        "cancelled" => "Minus",
        _ => "CircleHelp",
    }
}

pub fn change_style(status: &str, locale: &str) -> (&'static str, Tone, &'static str) {
    match status {
        "pending" => ("Clock", Tone::Warning, pick(locale, "pendente", "pending")),
        "applied" => ("CheckCircle2", Tone::Success, pick(locale, "aplicado", "applied")),
        "conflict" => ("TriangleAlert", Tone::Error, pick(locale, "conflito", "conflict")),
        "discarded" => ("Trash2", Tone::Neutral, pick(locale, "descartado", "discarded")),
        _ => ("CircleHelp", Tone::Neutral, pick(locale, "desconhecido", "unknown")),
    }
}

pub fn tinted_icon_button(
    id: impl Into<ElementId>,
    glyph: &str,
    label: impl Into<SharedString>,
    color: Hsla,
    theme: &Theme,
) -> Stateful<Div> {
    let (hover, pressed) = (theme.hover, theme.active);
    div()
        .id(id)
        .size(theme.control.xs)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .rounded(theme.radius_md)
        .cursor_pointer()
        .hover(move |style| style.bg(hover))
        .active(move |style| style.bg(pressed))
        .tooltip(crate::design::key_badge::tooltip(label.into()))
        .child(kit::icon(glyph, theme.icon.sm, color))
}

pub fn disclosure(
    id: impl Into<ElementId>,
    open: bool,
    title: &str,
    theme: &Theme,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Stateful<Div> {
    mono_xs(theme)
        .id(id)
        .h(theme.control.sm)
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(6.))
        .px(px(4.))
        .min_w_0()
        .cursor_pointer()
        .text_color(theme.muted)
        .on_click(on_click)
        .child(kit::icon(if open { "ChevronDown" } else { "ChevronRight" }, theme.icon.sm, theme.subtle))
        .child(title.to_owned())
}

pub fn section_header(title: &'static str, count: Option<usize>, theme: &Theme) -> Div {
    section_label(title, count, theme).min_h(theme.control.sm).px(px(4.))
}

pub fn run<V: 'static>(
    model: &Entity<Model>,
    name: &str,
    input: Value,
    window: &mut Window,
    cx: &mut Context<V>,
    done: impl FnOnce(&mut V, Result<Value, String>, &mut Window, &mut Context<V>) + 'static,
) {
    let call = model.read(cx).call(name, input, cx);
    cx.spawn_in(window, async move |this, cx| {
        let answer = call.await;
        let _ = this.update_in(cx, |this, window, cx| {
            if let Err(error) = &answer {
                toast_error(error.clone(), window, cx);
            }
            done(this, answer, window, cx);
        });
    })
    .detach();
}

pub(crate) use crate::shell::{run_command as fire, toast_error};

pub fn limit_stepper(
    model: &Entity<Model>,
    limit: &'static str,
    locale: &str,
    theme: &Theme,
    cx: &App,
) -> Div {
    let snapshot = &model.read(cx).store.snapshot;
    let number = |pointer: String| snapshot.pointer(&pointer).and_then(Value::as_i64).unwrap_or(0);
    let value = number(format!("/limits/{limit}"));
    let min = number(format!("/limitRange/{limit}/min"));
    let max = number(format!("/limitRange/{limit}/max"));
    let step = |index: usize, glyph: &'static str, label: &'static str, next: i64| {
        let model = model.clone();
        let enabled = next >= min && next <= max;
        kit::disabled_icon_button(kit::IconButton::new((limit, index), glyph, label, theme), !enabled, move |_, window, cx| {
            fire(&model, "setLimits", json!({ limit: next }), window, cx)
        })
    };
    div()
        .flex()
        .flex_shrink_0()
        .items_center()
        .rounded(theme.radius_pill)
        .bg(theme.hover)
        .child(step(0, "Minus", pick(locale, "Diminuir", "Decrease"), value - 1))
        .child(text_sm(theme).w(theme.control.sm).flex().justify_center().font_family(theme.mono.clone()).child(value.to_string()))
        .child(step(1, "Plus", pick(locale, "Aumentar", "Increase"), value + 1))
}
