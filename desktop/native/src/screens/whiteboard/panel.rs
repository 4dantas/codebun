use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::board::{Board, Tool};
use super::ops::{Order, locked};
use super::scene::paint;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::screens::previews::tool;
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;

const STROKES: [&str; 5] = ["#1e1e1e", "#e03131", "#2f9e44", "#1971c2", "#f08c00"];
const FILLS: [&str; 5] = ["transparent", "#ffc9c9", "#b2f2bb", "#a5d8ff", "#ffec99"];

fn color(paint: &str) -> Option<Hsla> {
    u32::from_str_radix(paint.strip_prefix('#')?, 16).ok().map(|value| rgb(value).into())
}

const PANEL_WIDTH: Pixels = px(204.);
const SWATCH_SIZE: Pixels = px(20.);
const SEGMENT_HEIGHT: Pixels = px(22.);

#[derive(Clone, Copy)]
enum SegmentLabel {
    Text(&'static str),
    Icon(&'static str, &'static str),
}

fn label(text: &'static str, theme: &Theme) -> Div {
    div().mt(px(8.)).mb(px(2.)).text_size(theme.text_xs.size).font_weight(FontWeight::MEDIUM).text_color(theme.muted).child(text)
}

fn row() -> Div {
    div().flex().flex_wrap().gap(px(4.))
}

impl Board {
    fn current(&self, key: &str) -> Value {
        let font = matches!(key, "fontSize" | "fontFamily");
        self.selection
            .iter()
            .filter_map(|&i| if font && self.scene.elements.get(i)?["type"] != "text" { self.scene.elements.get(self.scene.bound_text(i)?) } else { self.scene.elements.get(i) })
            .find_map(|element| element.get(key).cloned())
            .or_else(|| self.style.get(key).cloned())
            .unwrap_or(Value::Null)
    }

    fn choices(&self, key: &'static str, options: &[(&'static str, Value)], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let labelled: Vec<(SegmentLabel, Value)> = options.iter().map(|(name, value)| (SegmentLabel::Text(name), value.clone())).collect();
        self.segments(key, &labelled, theme, cx)
    }

    fn segments(&self, key: &'static str, options: &[(SegmentLabel, Value)], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let current = self.current(key);
        let mut track = div().w_full().flex().gap(px(2.)).p(px(2.)).rounded_full().bg(theme.hover);
        for (n, (name, value)) in options.iter().enumerate() {
            let on = current.as_f64().zip(value.as_f64()).map_or(current == *value, |(a, b)| a == b);
            let (value, hover) = (value.clone(), theme.fg);
            let segment = div()
                .id(SharedString::from(format!("wb-{key}-{n}")))
                .flex_1()
                .min_w_0()
                .h(SEGMENT_HEIGHT)
                .px(px(6.))
                .flex()
                .items_center()
                .justify_center()
                .rounded_full()
                .text_size(theme.text_xs.size)
                .cursor_pointer()
                .map(|segment| match on {
                    true => segment.bg(theme.active).text_color(theme.fg),
                    false => segment.text_color(theme.muted).hover(move |style| style.text_color(hover)),
                })
                .on_click(cx.listener(move |this, _, _, cx| this.set_style(key, value.clone(), cx)));
            track = track.child(match *name {
                SegmentLabel::Text(text) => segment.child(div().truncate().child(text)),
                SegmentLabel::Icon(glyph, text) => segment
                    .role(Role::Button)
                    .aria_label(text)
                    .tooltip(tooltip(text))
                    .child(svg().path(kit::icon_path(glyph)).size(theme.icon.sm).text_color(if on { theme.fg } else { theme.muted })),
            });
        }
        track
    }

    fn swatches(&self, key: &'static str, colors: [&'static str; 5], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let current = self.current(key);
        let dark = theme.mode.is_dark();
        let mut line = div().flex().items_center().gap(px(6.));
        for (n, value) in colors.into_iter().enumerate() {
            let on = current.as_str() == Some(value);
            let dot = div().size(SWATCH_SIZE).rounded_full().flex().items_center().justify_center().border_1().border_color(theme.line);
            let dot = match color(&paint(value, dark)) {
                Some(shown) => dot.bg(shown),
                None => dot.child(kit::icon("Ban", theme.icon.sm, theme.muted)),
            };
            let ring = if on { theme.accent } else { transparent_black() };
            let line_hover = theme.line_strong;
            line = line.child(
                div()
                    .id(SharedString::from(format!("wb-{key}-{n}")))
                    .p(px(2.))
                    .rounded_full()
                    .border_2()
                    .border_color(ring)
                    .cursor_pointer()
                    .when(!on, |swatch| swatch.hover(move |style| style.border_color(line_hover)))
                    .child(dot)
                    .on_click(cx.listener(move |this, _, _, cx| this.set_style(key, json!(value), cx))),
            );
        }
        line
    }

    fn shape_style_controls(&self, mut body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        body = body
            .child(label(pick(locale, "Fundo", "Background"), theme))
            .child(self.swatches("backgroundColor", FILLS, theme, cx))
            .child(label(pick(locale, "Preenchimento", "Fill"), theme))
            .child(self.choices(
                "fillStyle",
                &[(pick(locale, "Hachura", "Hachure"), json!("hachure")), (pick(locale, "Cruz", "Cross"), json!("cross-hatch")), (pick(locale, "Sólido", "Solid"), json!("solid"))],
                theme,
                cx,
            ))
            .child(label(pick(locale, "Espessura", "Stroke width"), theme))
            .child(self.choices("strokeWidth", &[(pick(locale, "Fina", "Thin"), json!(1)), (pick(locale, "Média", "Bold"), json!(2)), (pick(locale, "Grossa", "Extra"), json!(4))], theme, cx))
            .child(label(pick(locale, "Estilo do traço", "Stroke style"), theme))
            .child(self.segments(
                "strokeStyle",
                &[
                    (SegmentLabel::Icon("StrokeSolid", pick(locale, "Contínuo", "Solid")), json!("solid")),
                    (SegmentLabel::Icon("StrokeDashed", pick(locale, "Tracejado", "Dashed")), json!("dashed")),
                    (SegmentLabel::Icon("StrokeDotted", pick(locale, "Pontilhado", "Dotted")), json!("dotted")),
                ],
                theme,
                cx,
            ))
            .child(label(pick(locale, "Desenho à mão", "Sloppiness"), theme))
            .child(self.choices("roughness", &[("0", json!(0)), ("1", json!(1)), ("2", json!(2))], theme, cx));
        body
    }

    fn text_style_controls(&self, mut body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        body = body
            .child(label(pick(locale, "Tamanho da fonte", "Font size"), theme))
            .child(self.choices("fontSize", &[("S", json!(16)), ("M", json!(20)), ("L", json!(28)), ("XL", json!(36))], theme, cx))
            .child(label(pick(locale, "Fonte", "Font family"), theme))
            .child(self.choices("fontFamily", &[(pick(locale, "Mão", "Hand"), json!(5)), ("Normal", json!(6)), (pick(locale, "Código", "Code"), json!(8))], theme, cx));
        body
    }

    fn arrangement_controls(&self, mut body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        let is_locked = self.selection.iter().all(|&i| self.scene.elements.get(i).is_some_and(locked));
        let order = |id: &'static str, glyph: &'static str, name: &'static str, order: Order, cx: &mut Context<Self>| {
            tool(id, glyph, name, false, true, theme).on_click(cx.listener(move |this, _, _, cx| this.reorder(order, cx)))
        };
        body = body
            .child(label(pick(locale, "Camadas", "Layers"), theme))
            .child(
                row()
                    .child(order("wb-back", "ArrowDownToLine", pick(locale, "Enviar para trás (Ctrl+Shift+[)", "Send to back (Ctrl+Shift+[)"), Order::Back, cx))
                    .child(order("wb-backward", "ArrowDown", pick(locale, "Recuar (Ctrl+[)", "Send backward (Ctrl+[)"), Order::Backward, cx))
                    .child(order("wb-forward", "ArrowUp", pick(locale, "Avançar (Ctrl+])", "Bring forward (Ctrl+])"), Order::Forward, cx))
                    .child(order("wb-front", "ArrowUpToLine", pick(locale, "Trazer para frente (Ctrl+Shift+])", "Bring to front (Ctrl+Shift+])"), Order::Front, cx)),
            )
            .child(label(pick(locale, "Ações", "Actions"), theme))
            .child(
                row()
                    .child(
                        tool("wb-duplicate", "Copy", pick(locale, "Duplicar (Ctrl+D)", "Duplicate (Ctrl+D)"), false, true, theme)
                            .on_click(cx.listener(|this, _, _, cx| this.duplicate(cx))),
                    )
                    .child(
                        tool("wb-lock", "Lock", pick(locale, "Travar (Ctrl+Shift+L)", "Lock (Ctrl+Shift+L)"), is_locked, true, theme)
                            .on_click(cx.listener(|this, _, _, cx| this.toggle_lock(cx))),
                    )
                    .child(
                        tool("wb-remove", "Trash2", pick(locale, "Excluir (Delete)", "Delete (Delete)"), false, !is_locked, theme)
                            .on_click(cx.listener(|this, _, _, cx| this.delete(cx))),
                    ),
            );
        body
    }

    pub(super) fn properties(&self, top: Pixels, cx: &mut Context<Self>) -> Option<impl IntoElement + use<>> {
        if self.selection.is_empty() && matches!(self.tool, Tool::Select | Tool::Hand | Tool::Eraser) {
            return None;
        }
        let theme = Theme::global(cx).clone();
        let locale = self.locale.as_str();
        let kinds: Vec<&str> = self.selection.iter().filter_map(|&i| self.scene.elements.get(i)?["type"].as_str()).collect();
        let has_text = self.tool == Tool::Text || kinds.contains(&"text") || self.selection.iter().any(|&i| i < self.scene.elements.len() && self.scene.bound_text(i).is_some());
        let only_text = !kinds.is_empty() && kinds.iter().all(|kind| *kind == "text");
        let panel = div()
            .id("wb-properties")
            .absolute()
            .left(px(10.))
            .top(top)
            .bottom(px(10.))
            .w(PANEL_WIDTH)
            .flex()
            .flex_col()
            .items_start()
            .child({
                let mut body = div()
                    .id("wb-properties-body")
                    .max_h_full()
                    .w_full()
                    .overflow_y_scroll()
                    .flex()
                    .flex_col()
                    .gap(px(4.))
                    .px(px(12.))
                    .pt(px(4.))
                    .pb(px(12.))
                    .rounded(theme.radius_xl)
                    .border_1()
                    .border_color(theme.line_subtle)
                    .bg(theme.surface)
                    .shadow_lg()
                    .occlude()
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_scroll(|_, _, cx| cx.stop_propagation())
                    .child(label(pick(locale, "Traço", "Stroke"), &theme))
                    .child(self.swatches("strokeColor", STROKES, &theme, cx));
                if !only_text {
                    body = self.shape_style_controls(body, &theme, cx);
                }
                if has_text {
                    body = self.text_style_controls(body, &theme, cx);
                }
                body = body
                    .child(label(pick(locale, "Opacidade", "Opacity"), &theme))
                    .child(self.choices("opacity", &[("25", json!(25)), ("50", json!(50)), ("75", json!(75)), ("100", json!(100))], &theme, cx));
                if !self.selection.is_empty() {
                    body = self.arrangement_controls(body, &theme, cx);
                }
                body
            });
        Some(panel)
    }
}
