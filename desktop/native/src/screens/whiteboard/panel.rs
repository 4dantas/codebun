mod controls;
mod samples;
use samples::style_sample;

use crate::shell::preview_controls::ToolbarTool;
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

const NORMAL_FONT_FAMILY: i64 = 6;
const CODE_FONT_FAMILY: i64 = 8;

fn offered_font_family(family: &Value) -> Value {
    json!(if matches!(family.as_i64(), Some(3 | CODE_FONT_FAMILY)) { CODE_FONT_FAMILY } else { NORMAL_FONT_FAMILY })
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
            .map(|style| if key == "fontFamily" { offered_font_family(&style) } else { style })
            .unwrap_or_else(|| if key == "textAlign" { json!("left") } else { Value::Null })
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
