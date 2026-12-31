use std::ops::Range;

use gpui_kit::*;
use unicode_segmentation::UnicodeSegmentation;

use super::{Board, TextDraft, Typing};
use crate::design::theme::Theme;
use crate::screens::whiteboard::geometry::{ScenePoint, inside, middle, rotate};
use crate::screens::whiteboard::scene::{Area, bounds, num};
use crate::screens::whiteboard::text_layout::{TextLine, alignment, font_size, line_height, original_text};

const CARET_WIDTH: f64 = 1.5;
const POINTER_SLOP: f64 = 5.;
const SELECTION_OPACITY: f32 = 0.35;
const INPUT_RIGHT_MARGIN: f32 = 10.;

impl TextLine {
    fn offset_at(&self, position: f64) -> usize {
        self.stops.windows(2).find(|pair| position < (pair[0].1 + pair[1].1) / 2.).map_or(self.range.end, |pair| pair[0].0)
    }

    fn advance_to(&self, offset: usize) -> f64 {
        self.stops.iter().find(|(byte, _)| *byte >= offset).map_or(self.width, |(_, advance)| *advance)
    }
}

impl TextDraft {
    fn line_left(&self, line: &TextLine) -> f64 {
        let area = bounds(self.label());
        area.x + (area.width - line.width) * alignment(self.label())
    }

    pub(in crate::screens::whiteboard::board) fn offset_at(&self, pointer: ScenePoint) -> usize {
        let label = self.label();
        let area = bounds(label);
        let (left, top) = rotate(pointer, middle(area), -num(label, "angle"));
        let row = ((top - area.y) / line_height(label)).floor() as usize;
        let line = &self.lines[row.min(self.lines.len() - 1)];
        line.offset_at(left - self.line_left(line))
    }

    fn selection_areas(&self, selection: Range<usize>, zoom: f64) -> Vec<Area> {
        let label = self.label();
        let height = line_height(label);
        let first = self.lines.partition_point(|line| line.range.start <= selection.start).saturating_sub(1);
        let mut areas = Vec::new();
        for (row, line) in self.lines.iter().enumerate().skip(first) {
            if line.range.start >= selection.end && row > first {
                break;
            }
            let left = line.advance_to(selection.start);
            let right = line.advance_to(selection.end);
            areas.push(Area {
                x: self.line_left(line) + left,
                y: num(label, "y") + row as f64 * height,
                width: (right - left).max(CARET_WIDTH / zoom),
                height,
            });
        }
        areas
    }
}

impl Typing {
    fn select_through(&self, anchor: usize, offset: usize, cx: &mut Context<Board>) {
        self.field.update(cx, |field, cx| {
            field.set_selected_range_with_direction(anchor.min(offset)..anchor.max(offset), offset < anchor, cx);
        });
    }

    fn select_word(&self, offset: usize, cx: &mut Context<Board>) {
        let content = original_text(self.draft.label());
        let word = content.split_word_bound_indices().find(|(start, word)| start + word.len() > offset);
        if let Some((start, word)) = word {
            self.select_through(start, start + word.len(), cx);
        }
    }
}

impl Board {
    pub(in crate::screens::whiteboard::board) fn select_text_at(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let pointer = self.to_scene(event.position);
        let Some(typing) = &mut self.typing else { return false };
        if !inside(typing.draft.label(), pointer, POINTER_SLOP / self.zoom) {
            return false;
        }
        window.prevent_default();
        let offset = typing.draft.offset_at(pointer);
        if event.click_count >= 3 {
            typing.field.update(cx, |field, cx| field.select_all(window, cx));
        } else if event.click_count == 2 {
            typing.select_word(offset, cx);
        } else {
            let field = typing.field.read(cx);
            let anchor = match (event.modifiers.shift, field.is_selection_reversed()) {
                (false, _) => offset,
                (true, true) => field.selected_range().end,
                (true, false) => field.selected_range().start,
            };
            typing.selection_anchor = Some(anchor);
            typing.select_through(anchor, offset, cx);
        }
        true
    }

    pub(in crate::screens::whiteboard::board) fn extend_text_selection(&self, pointer: ScenePoint, cx: &mut Context<Self>) -> bool {
        let Some(typing) = &self.typing else { return false };
        let Some(anchor) = typing.selection_anchor else { return false };
        typing.select_through(anchor, typing.draft.offset_at(pointer), cx);
        true
    }

    pub(in crate::screens::whiteboard::board) fn end_text_selection(&mut self) {
        if let Some(typing) = &mut self.typing {
            typing.selection_anchor = None;
        }
    }

    fn selection_corners(&self, area: Area, label: &serde_json::Value) -> [(f32, f32); 4] {
        let (left, top) = (area.x, area.y);
        let (right, bottom) = (left + area.width, top + area.height);
        let center = middle(bounds(label));
        [(left, top), (right, top), (right, bottom), (left, bottom)].map(|corner| {
            let (horizontal, vertical) = rotate(corner, center, num(label, "angle"));
            self.to_screen(horizontal, vertical)
        })
    }

    pub(in crate::screens::whiteboard::board) fn text_field(&self, theme: &Theme, cx: &App) -> Option<Div> {
        let typing = self.typing.as_ref()?;
        let label = typing.draft.label();
        let selection = typing.field.read(cx).selected_range();
        let ink = if selection.is_empty() { theme.info } else { theme.info.opacity(SELECTION_OPACITY) };
        let areas = typing.draft.selection_areas(selection, self.zoom);
        let corners: Vec<_> = areas.into_iter().map(|area| self.selection_corners(area, label)).collect();
        let area = bounds(label);
        let (left, top) = self.to_screen(area.x, area.y);
        let size = (font_size(label) * self.zoom) as f32;
        let family = if matches!(label["fontFamily"].as_i64(), Some(3 | 8)) { "DM Mono" } else { "DM Sans" };
        let input = div()
            .absolute()
            .left(px(left))
            .top(px(top))
            .w(px((area.width * self.zoom) as f32 + INPUT_RIGHT_MARGIN))
            .h(px((area.height * self.zoom) as f32))
            .font_family(family)
            .text_size(px(size))
            .line_height(px((line_height(label) * self.zoom) as f32))
            .opacity(0.)
            .child(typing.field.clone())
            .child(div().absolute().size_full().occlude().cursor_text());
        let highlight = canvas(
            |_, _, _| (),
            move |bounds, _, window, _| {
                for rectangle in corners {
                    let points = rectangle.map(|(left, top)| bounds.origin + point(px(left), px(top)));
                    let mut path = PathBuilder::fill();
                    path.move_to(points[0]);
                    for corner in &points[1..] {
                        path.line_to(*corner);
                    }
                    path.close();
                    if let Ok(path) = path.build() {
                        window.paint_path(path, ink);
                    }
                }
            },
        )
        .absolute()
        .size_full();
        Some(div().absolute().size_full().child(input).child(highlight))
    }
}
