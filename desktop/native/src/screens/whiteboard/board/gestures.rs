mod shortcuts;

mod selection;

use gpui_kit::*;

use super::{Board, Drag, Tool, bounds_origin};
use crate::screens::whiteboard::geometry::{self, Frame, Handle, ScenePoint};
use crate::screens::whiteboard::ops::{Order, locked};
use crate::screens::whiteboard::scene::{self, Scene};

pub(super) fn constrain_drawing(tool: Tool, start: ScenePoint, pointer: ScenePoint) -> ScenePoint {
    let (delta_x, delta_y) = (pointer.0 - start.0, pointer.1 - start.1);
    match tool {
        Tool::Rectangle | Tool::Diamond | Tool::Ellipse => {
            let side = delta_x.abs().max(delta_y.abs());
            (start.0 + side.copysign(delta_x), start.1 + side.copysign(delta_y))
        }
        Tool::Arrow | Tool::Line => {
            let step = std::f64::consts::FRAC_PI_4;
            let angle = (delta_y.atan2(delta_x) / step).round() * step;
            let length = delta_x.hypot(delta_y);
            (start.0 + angle.cos() * length, start.1 + angle.sin() * length)
        }
        _ => pointer,
    }
}

struct RotationGesture {
    start: ScenePoint,
    frame: Frame,
    pointer: ScenePoint,
    should_snap: bool,
}

impl Board {
    pub(super) fn down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        if self.select_text_at(event, window, cx) {
            return;
        }
        self.stop_playback(cx);
        self.focus.focus(window, cx);
        self.commit_text(cx);
        let pointer = self.to_scene(event.position);
        let slack = 6. / self.zoom;
        if self.read_only {
            self.drag = Some(Drag::Pan { from: event.position, origin: self.origin });
            return cx.notify();
        }
        if event.click_count == 2 && matches!(self.tool, Tool::Select | Tool::Text) {
            self.drag = None;
            return self.begin_text_edit_at(pointer, window, cx);
        }
        match self.tool {
            Tool::Hand => self.drag = Some(Drag::Pan { from: event.position, origin: self.origin }),
            Tool::Select => self.press_with_select_tool(pointer, slack, event.modifiers.shift),
            Tool::Eraser => {
                let mut has_erased = false;
                self.erase_at(pointer, &mut has_erased, cx);
                self.drag = Some(Drag::Erase(has_erased));
            }
            Tool::Text => self.begin_text_edit_at(pointer, window, cx),
            tool => {
                if let Some(kind) = tool.element() {
                    self.remember();
                    let index = self.scene.add(kind, pointer.0, pointer.1, "#1e1e1e");
                    self.scene.apply_style(index, &self.style);
                    self.selection = vec![index];
                    self.drag = Some(Drag::Create(index));
                }
            }
        }
        cx.notify();
    }

    fn redo_drag_edit(&mut self, cx: &mut Context<Self>, edit: impl FnOnce(&mut Scene, &[usize])) {
        if let Some(before) = self.history.last() {
            self.scene.elements = before.clone();
        }
        edit(&mut self.scene, &self.selection);
        self.scene.settle_after_change(&self.selection);
        self.changed(cx);
    }

    fn bind_dropped_end(&mut self, index: usize, end: usize) {
        let points = geometry::world_points(&self.scene.elements[index]);
        let Some(&endpoint) = (if end == 0 { points.first() } else { points.last() }) else { return };
        let opposite_binding_key = if end == 0 { "endBinding" } else { "startBinding" };
        let target = self
            .scene
            .bindable_at(endpoint, index)
            .filter(|&shape| self.scene.elements[index][opposite_binding_key]["elementId"].as_str() != Some(scene::id(&self.scene.elements[shape])));
        self.scene.bind(index, end, target);
    }

    pub(super) fn up(&mut self, cx: &mut Context<Self>) {
        self.end_text_selection();
        if std::mem::take(&mut self.live) {
            self.draw(cx);
        }
        match self.drag.take() {
            Some(Drag::Create(index)) => {
                if self.scene.finish_drawing(index) {
                    if matches!(self.tool, Tool::Arrow | Tool::Line) {
                        self.bind_dropped_end(index, 0);
                        self.bind_dropped_end(index, 1);
                        self.scene.reroute(index);
                    }
                    if self.tool != Tool::Pen && !self.keep_drawing {
                        self.tool = Tool::Select;
                    } else {
                        self.selection.clear();
                    }
                    self.changed(cx);
                } else {
                    self.history.pop();
                    self.selection.clear();
                    self.draw(cx);
                }
            }
            Some(Drag::Resize { .. } | Drag::Rotate { .. } | Drag::End { .. }) if self.history.last() == Some(&self.scene.elements) => {
                self.history.pop();
            }
            Some(Drag::End { index, end }) => {
                self.bind_dropped_end(index, end);
                self.scene.reroute(index);
                self.scene.settle_after_change(&[index]);
                self.changed(cx);
            }
            Some(Drag::Move { moved: false, .. }) => {
                self.history.pop();
            }
            _ => {}
        }
        cx.notify();
    }

    pub(super) fn wheel(&mut self, event: &ScrollEvent, cx: &mut Context<Self>) {
        let delta = event.delta.pixel_delta(px(20.));
        if event.modifiers.control || event.modifiers.platform {
            let factor = if f32::from(delta.y) > 0. { 1.1 } else { 1. / 1.1 };
            self.zoom_at(factor, self.to_scene(event.position), cx);
        } else {
            self.origin.0 -= f64::from(f32::from(delta.x)) / self.zoom;
            self.origin.1 -= f64::from(f32::from(delta.y)) / self.zoom;
            self.draw(cx);
            cx.notify();
        }
    }

}
