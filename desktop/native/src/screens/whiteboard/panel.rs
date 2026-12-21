use gpui_kit::component::slider::Slider;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::board::{Board, Tool};
use super::island;
use super::ops::{Order, is_text_style, locked};
use super::scene::paint;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::screens::previews::tool;
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;

const STROKES: [&str; 12] = [
    "#1e1e1e", "#868e96", "#7048e8", "#1971c2", "#0c8599", "#2f9e44",
    "#ae3ec9", "#d6336c", "#e03131", "#e8590c", "#f08c00", "#8d6e63",
];
const FILLS: [&str; 6] = ["transparent", "#ffc9c9", "#ffec99", "#b2f2bb", "#a5d8ff", "#e5dbff"];

fn color(paint: &str) -> Option<Hsla> {
    u32::from_str_radix(paint.strip_prefix('#')?, 16).ok().map(|value| rgb(value).into())
}

const TOOLBAR_SINGLE_ROW_WIDTH: Pixels = px(390.);
const SINGLE_ROW_TOP: Pixels = px(60.);
const DOUBLE_ROW_TOP: Pixels = px(94.);
const MAX_POPOVER_HEIGHT: Pixels = px(500.);
const MIN_STYLE_HEIGHT: Pixels = px(176.);
const PANEL_WIDTH: Pixels = px(196.);
const COLLAPSED_PANEL_WIDTH: Pixels = px(108.);
const PANEL_LEFT: Pixels = px(10.);
const PANEL_BOTTOM: Pixels = px(58.);
const CARD_PADDING: Pixels = px(12.);
const COLLAPSED_CARD_PADDING: Pixels = px(3.);
const SWATCH_SIZE: Pixels = px(18.);
const MIN_CANVAS_WIDTH: Pixels = px(320.);
const OPTION_WIDTH: Pixels = px(102.);
const SLIDER_THUMB_INSET: Pixels = px(10.);
const SWATCH_RING_GAP: Pixels = px(2.);

#[derive(Clone, Copy)]
enum SegmentLabel {
    Text(&'static str),
    Sample(StyleSample, &'static str),
    Icon(&'static str, &'static str),
}

#[derive(Clone, Copy)]
enum StyleSample {
    Fill(usize),
    Width(f32),
    Alignment(f32),
    Roughness(f32),
}

fn style_sample(sample: StyleSample, ink: Hsla) -> impl IntoElement {
    canvas(|_, _, _| (), move |bounds, _, window, _| {
        let at = |x, y| bounds.origin + point(px(x), px(y));
        let width = match sample { StyleSample::Width(width) => width, _ => 1.5 };
        let mut path = PathBuilder::stroke(px(width));
        match sample {
            StyleSample::Fill(2) => {
                window.paint_quad(fill(Bounds::new(at(4., 2.), size(px(17.), px(12.))), ink));
                return;
            }
            StyleSample::Fill(pattern) => {
                for offset in [0., 4., 8., 12.] {
                    path.move_to(at(4. + offset, 13.));
                    path.line_to(at(9. + offset, 3.));
                    if pattern == 1 {
                        path.move_to(at(4. + offset, 3.));
                        path.line_to(at(9. + offset, 13.));
                    }
                }
            }
            StyleSample::Alignment(anchor) => {
                for (height, length) in [(3., 18.), (8., 12.), (13., 16.)] {
                    let left = 4. + (18. - length) * anchor;
                    path.move_to(at(left, height));
                    path.line_to(at(left + length, height));
                }
            }
            StyleSample::Width(_) => {
                path.move_to(at(2., 8.));
                path.line_to(at(24., 8.));
            }
            StyleSample::Roughness(amplitude) => {
                path.move_to(at(1., 9.));
                for step in 1..=24 {
                    let x = step as f32;
                    path.line_to(at(x, 9. - x * 0.1 + (x * 0.48).sin() * amplitude));
                }
            }
        }
        if let Ok(path) = path.build() { window.paint_path(path, ink); }
    }).w(px(26.)).h(px(16.))
}

fn label(text: &'static str, theme: &Theme) -> Div {
    div().flex_shrink_0().mt(px(4.)).text_size(theme.text_xs.size).font_weight(FontWeight::MEDIUM).text_color(theme.muted).child(text)
}

fn option_row(name: &'static str, choices: Div, theme: &Theme) -> Div {
    div().flex_shrink_0().flex().items_center().justify_between().gap(px(4.))
        .child(div().flex_1().text_size(theme.text_xs.size).text_color(theme.muted).child(name))
        .child(choices.w(OPTION_WIDTH))
}

fn action_row() -> Div {
    div().flex().items_center().justify_between()
}

fn divider(theme: &Theme) -> Div {
    div().flex_shrink_0().my(px(4.)).h(px(1.)).bg(theme.line_subtle)
}

impl Board {
    fn current_style(&self, key: &str) -> Value {
        let targets_text = is_text_style(key);
        self.selection
            .iter()
            .filter_map(|&index| {
                let element = self.scene.elements.get(index)?;
                if targets_text && element["type"] != "text" {
                    self.scene.elements.get(self.scene.bound_text(index)?)
                } else {
                    Some(element)
                }
            })
            .find_map(|element| element.get(key).cloned())
            .or_else(|| self.style.get(key).cloned())
            .unwrap_or_else(|| if key == "textAlign" { json!("left") } else { Value::Null })
    }

    fn choices(&self, key: &'static str, options: &[(&'static str, Value)], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let labelled: Vec<(SegmentLabel, Value)> = options.iter().map(|(name, value)| (SegmentLabel::Text(name), value.clone())).collect();
        self.segments(key, &labelled, theme, cx)
    }

    fn segments(&self, key: &'static str, options: &[(SegmentLabel, Value)], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let current = self.current_style(key);
        let mut track = div().flex_shrink_0().flex().gap(px(2.)).w_full().rounded(theme.radius).bg(theme.hover).p(px(2.));
        for (index, (segment_label, value)) in options.iter().enumerate() {
            let is_selected = current.as_f64().zip(value.as_f64()).map_or(current == *value, |(a, b)| a == b);
            let (value, hover) = (value.clone(), theme.fg);
            let ink = if is_selected { theme.fg } else { theme.muted };
            let name = match *segment_label {
                SegmentLabel::Text(name) | SegmentLabel::Sample(_, name) | SegmentLabel::Icon(_, name) => name,
            };
            let segment = kit::focusable_choice(div().id(SharedString::from(format!("wb-{key}-{index}"))), name, is_selected, theme)
                .flex_1()
                .min_w_0()
                .h(theme.control.xs)
                .flex()
                .items_center()
                .justify_center()
                .rounded(theme.radius_sm)
                .text_size(theme.text_xs.size)
                .cursor_pointer()
                .map(|segment| match is_selected {
                    true => segment.bg(theme.surface).shadow_sm().text_color(theme.fg),
                    false => segment.text_color(theme.muted).hover(move |style| style.text_color(hover)),
                })
                .on_click(cx.listener(move |this, _, _, cx| this.set_style(key, value.clone(), cx)));
            track = track.child(match *segment_label {
                SegmentLabel::Text(text) => segment.child(text),
                SegmentLabel::Sample(sample, text) => segment.tooltip(tooltip(text)).child(style_sample(sample, ink)),
                SegmentLabel::Icon(glyph, text) => segment.tooltip(tooltip(text)).child(kit::icon(glyph, theme.icon.sm, ink)),
            });
        }
        track
    }

    fn swatches(&self, key: &'static str, colors: &[&'static str], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let current = self.current_style(key);
        let is_dark = theme.mode.is_dark();
        let hover_ring = theme.line_strong;
        let mut line = div().flex_shrink_0().flex().flex_wrap().justify_between().items_center().gap(px(2.));
        for (index, &value) in colors.iter().enumerate() {
            let is_selected = current.as_str().is_some_and(|color| color.eq_ignore_ascii_case(value));
            let chip = div().size(SWATCH_SIZE).rounded_full().flex().items_center().justify_center().border_1().border_color(theme.line);
            let chip = match color(&paint(value, is_dark)) {
                Some(shown) => chip.bg(shown),
                None => chip.child(kit::icon("Ban", theme.icon.sm, theme.muted)),
            };
            line = line.child(
                kit::focusable_choice(div().id(SharedString::from(format!("wb-{key}-{index}"))), value, is_selected, theme)
                    .p(SWATCH_RING_GAP)
                    .rounded_full()
                    .bg(theme.surface)
                    .border_2()
                    .border_color(if is_selected { theme.accent } else { transparent_black() })
                    .cursor_pointer()
                    .when(!is_selected, |swatch| swatch.hover(move |style| style.border_color(hover_ring)))
                    .tooltip(tooltip(value))
                    .child(chip)
                    .on_click(cx.listener(move |this, _, _, cx| this.set_style(key, json!(value), cx))),
            );
        }
        line
    }

    fn fill_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        body
            .child(label(pick(locale, "Fundo", "Background"), theme).mt_0())
            .child(self.swatches("backgroundColor", &FILLS, theme, cx))
            .child(option_row(pick(locale, "Padrão", "Pattern"), self.segments("fillStyle", &[
                (SegmentLabel::Sample(StyleSample::Fill(0), pick(locale, "Hachura", "Hachure")), json!("hachure")),
                (SegmentLabel::Sample(StyleSample::Fill(1), pick(locale, "Cruzado", "Cross-hatch")), json!("cross-hatch")),
                (SegmentLabel::Sample(StyleSample::Fill(2), pick(locale, "Sólido", "Solid")), json!("solid")),
            ], theme, cx), theme))
    }

    fn stroke_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        let body = body
            .child(option_row(pick(locale, "Espessura", "Width"), self.segments("strokeWidth", &[
                (SegmentLabel::Sample(StyleSample::Width(1.), pick(locale, "Fina", "Thin")), json!(1)),
                (SegmentLabel::Sample(StyleSample::Width(2.), pick(locale, "Média", "Medium")), json!(2)),
                (SegmentLabel::Sample(StyleSample::Width(4.), pick(locale, "Grossa", "Thick")), json!(4)),
            ], theme, cx), theme))
            .child(option_row(pick(locale, "Linha", "Line"), self.segments("strokeStyle", &[
                (SegmentLabel::Icon("StrokeSolid", pick(locale, "Contínuo", "Solid")), json!("solid")),
                (SegmentLabel::Icon("StrokeDashed", pick(locale, "Tracejado", "Dashed")), json!("dashed")),
                (SegmentLabel::Icon("StrokeDotted", pick(locale, "Pontilhado", "Dotted")), json!("dotted")),
            ], theme, cx), theme));
        if self.tool == Tool::Pen || !self.selection.is_empty() && self.selection.iter().all(|&index| self.scene.elements.get(index).is_some_and(|element| element["type"] == "freedraw")) {
            return body;
        }
        body.child(option_row(pick(locale, "Desenho", "Drawing"), self.segments("roughness", &[
            (SegmentLabel::Sample(StyleSample::Roughness(0.), pick(locale, "Preciso", "Precise")), json!(0)),
            (SegmentLabel::Sample(StyleSample::Roughness(1.3), pick(locale, "À mão", "Hand-drawn")), json!(1)),
            (SegmentLabel::Sample(StyleSample::Roughness(2.8), pick(locale, "Esboço", "Sketch")), json!(2)),
        ], theme, cx), theme))
    }

    fn opacity_control(&self, window: &mut Window, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let name = pick(&self.locale, "Opacidade", "Opacity");
        let percent = self.current_style("opacity").as_f64().unwrap_or(100.).clamp(0., 100.) as f32;
        if self.opacity_slider.read(cx).value().end() != percent {
            self.opacity_slider.update(cx, |slider, cx| slider.set_value(percent, window, cx));
        }
        div().flex_shrink_0().flex().flex_col().gap(px(2.))
            .child(div().flex().justify_between().items_center()
                .child(label(name, theme))
                .child(div().text_size(theme.text_xs.size).text_color(theme.fg).child(format!("{percent:.0}%"))))
            .child(div().px(SLIDER_THUMB_INSET).child(Slider::new(&self.opacity_slider).accessibility_label(name).w_full()))
    }

    fn text_style_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        let sizes = self.choices("fontSize", &[("S", json!(16)), ("M", json!(20)), ("L", json!(28)), ("XL", json!(36))], theme, cx);
        let families = self.choices("fontFamily", &[
            (pick(locale, "Mão", "Hand"), json!(5)),
            ("Normal", json!(6)),
            (pick(locale, "Código", "Code"), json!(8)),
        ], theme, cx);
        body.child(option_row(pick(locale, "Tamanho", "Size"), sizes, theme))
            .child(families.id("wb-font-family").role(Role::Group).aria_label(pick(locale, "Fonte", "Font family")))
            .child(option_row(pick(locale, "Alinhar", "Align"), self.segments("textAlign", &[
                (SegmentLabel::Sample(StyleSample::Alignment(0.), pick(locale, "À esquerda", "Align left")), json!("left")),
                (SegmentLabel::Sample(StyleSample::Alignment(0.5), pick(locale, "Centralizar", "Center")), json!("center")),
                (SegmentLabel::Sample(StyleSample::Alignment(1.), pick(locale, "À direita", "Align right")), json!("right")),
            ], theme, cx), theme))
    }

    fn arrangement_controls(&self, body: Stateful<Div>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let locale = self.locale.as_str();
        let is_locked = self.selection.iter().all(|&index| self.scene.elements.get(index).is_some_and(locked));
        let mut layers = action_row();
        for (button_id, glyph, name, order) in [
            ("wb-back", "ArrowDownToLine", pick(locale, "Enviar para trás (Ctrl+Shift+[)", "Send to back (Ctrl+Shift+[)"), Order::Back),
            ("wb-backward", "ArrowDown", pick(locale, "Recuar (Ctrl+[)", "Send backward (Ctrl+[)"), Order::Backward),
            ("wb-forward", "ArrowUp", pick(locale, "Avançar (Ctrl+])", "Bring forward (Ctrl+])"), Order::Forward),
            ("wb-front", "ArrowUpToLine", pick(locale, "Trazer para frente (Ctrl+Shift+])", "Bring to front (Ctrl+Shift+])"), Order::Front),
        ] {
            layers = layers.child(tool(button_id, glyph, name, false, true, theme)
                .on_click(cx.listener(move |board, _, _, cx| board.reorder(order, cx))));
        }
        let actions = action_row()
            .child(tool("wb-duplicate", "Copy", pick(locale, "Duplicar (Ctrl+D)", "Duplicate (Ctrl+D)"), false, true, theme)
                .on_click(cx.listener(|board, _, _, cx| board.duplicate(cx))))
            .child(tool("wb-lock", "Lock", pick(locale, "Travar (Ctrl+Shift+L)", "Lock (Ctrl+Shift+L)"), is_locked, true, theme)
                .on_click(cx.listener(|board, _, _, cx| board.toggle_lock(cx))))
            .child(tool("wb-remove", "Trash2", pick(locale, "Excluir (Delete)", "Delete (Delete)"), false, !is_locked, theme)
                .on_click(cx.listener(|board, _, _, cx| board.delete(cx))));
        body.child(divider(theme))
            .child(option_row(pick(locale, "Camadas", "Layers"), layers, theme))
            .child(option_row(pick(locale, "Ações", "Actions"), actions, theme))
    }

    fn has_compact_style(&self) -> bool {
        self.bounds.size.width < PANEL_WIDTH + MIN_CANVAS_WIDTH || self.bounds.size.height < self.style_top() + PANEL_BOTTOM + MIN_STYLE_HEIGHT
    }

    fn style_top(&self) -> Pixels {
        if self.bounds.size.width < TOOLBAR_SINGLE_ROW_WIDTH { DOUBLE_ROW_TOP } else { SINGLE_ROW_TOP }
    }

    fn is_style_collapsed(&self) -> bool {
        if self.has_compact_style() { !self.compact_style_open } else { self.style_collapsed }
    }

    fn style_header(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let title = pick(&self.locale, "Estilo", "Style");
        div().id("wb-style-toggle").flex_shrink_0().flex().items_center().gap(px(8.)).py(px(8.))
            .rounded(theme.radius).cursor_pointer()
            .role(Role::Button).aria_label(title).aria_expanded(!self.is_style_collapsed()).tab_index(0)
            .focus_visible(|style| style.bg(theme.raised).shadow(kit::focus_ring(theme)))
            .child(kit::icon("SlidersHorizontal", theme.icon.sm, theme.muted))
            .child(div().flex_1().text_size(theme.text_sm.size).font_weight(FontWeight::SEMIBOLD).text_color(theme.fg).child(title))
            .child(kit::icon(if self.is_style_collapsed() { "ChevronDown" } else { "ChevronUp" }, theme.icon.xs, theme.muted))
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(|board, _, _, cx| {
                if board.has_compact_style() {
                    board.compact_style_open = !board.compact_style_open;
                } else {
                    board.style_collapsed = !board.style_collapsed;
                }
                cx.notify();
            }))
    }

    fn style_card(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        island(theme)
            .id("wb-style-card")
            .flex()
            .flex_col()
            .gap(px(4.))
            .px(CARD_PADDING)
            .pt(COLLAPSED_CARD_PADDING)
            .pb(if self.is_style_collapsed() { COLLAPSED_CARD_PADDING } else { CARD_PADDING })
            .on_scroll(|_, _, cx| cx.stop_propagation())
            .child(self.style_header(theme, cx))
            .when(!self.is_style_collapsed(), |card| card.child(div().flex_shrink_0().h(px(1.)).bg(theme.line_subtle)))
    }

    fn place_style_card(&self, card: Stateful<Div>, window: &Window, cx: &mut Context<Self>) -> AnyElement {
        if self.has_compact_style() && self.compact_style_open {
            let height = (window.viewport_size().height - PANEL_LEFT * 2.).min(MAX_POPOVER_HEIGHT);
            let card = card.w(PANEL_WIDTH).max_h(height)
                .on_mouse_down_out(cx.listener(|board, _, _, cx| {
                    board.compact_style_open = false;
                    cx.notify();
                }));
            let position = self.bounds.origin + point(PANEL_LEFT, self.style_top());
            return deferred(anchored().position(position).snap_to_window_with_margin(PANEL_LEFT).child(card))
                .with_priority(1).into_any_element();
        }
        let bottom = if self.has_compact_style() { PANEL_LEFT } else { PANEL_BOTTOM };
        let width = if self.is_style_collapsed() { COLLAPSED_PANEL_WIDTH } else { PANEL_WIDTH };
        div().id("wb-properties").absolute().left(PANEL_LEFT).top(self.style_top()).bottom(bottom)
            .w(width).flex().flex_col().items_start().child(card.w_full().max_h_full()).into_any_element()
    }

    pub(super) fn properties(&self, window: &mut Window, cx: &mut Context<Self>) -> Option<AnyElement> {
        if self.is_read_only() || self.ai_activity || self.selection.is_empty() && matches!(self.tool, Tool::Select | Tool::Hand | Tool::Eraser) {
            return None;
        }
        let theme = Theme::global(cx).clone();
        let locale = self.locale.as_str();
        let kinds: Vec<&str> = self.selection.iter().filter_map(|&i| self.scene.elements.get(i)?["type"].as_str()).collect();
        let has_text = self.tool == Tool::Text || kinds.contains(&"text") || self.selection.iter().any(|&i| i < self.scene.elements.len() && self.scene.bound_text(i).is_some());
        let only_text = if kinds.is_empty() { self.tool == Tool::Text } else { kinds.iter().all(|kind| *kind == "text") };
        let has_fill = matches!(self.tool, Tool::Rectangle | Tool::Ellipse | Tool::Diamond)
            || kinds.iter().any(|kind| matches!(*kind, "rectangle" | "ellipse" | "diamond"));
        let card = self.style_card(&theme, cx);
        if self.is_style_collapsed() { return Some(self.place_style_card(card, window, cx)); }
        let mut body = div().id("wb-properties-body").flex().flex_col().min_h_0().gap(px(4.))
            .overflow_y_scroll().on_scroll(|_, _, cx| cx.stop_propagation());
        body = body.child(label(pick(locale, "Traço", "Stroke"), &theme))
            .child(self.swatches("strokeColor", &STROKES, &theme, cx));
        body = body.child(self.opacity_control(window, &theme, cx)).child(divider(&theme));
        if has_fill {
            body = self.fill_controls(body, &theme, cx);
        }
        if !only_text {
            body = self.stroke_controls(body, &theme, cx);
        }
        if has_text {
            body = self.text_style_controls(body, &theme, cx);
        }
        if !self.selection.is_empty() {
            body = self.arrangement_controls(body, &theme, cx);
        }
        Some(self.place_style_card(card.child(body), window, cx))
    }
}
