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

impl Board {
    pub(super) fn down(&mut self, event: &MouseDownEvent, window: &mut Window, cx: &mut Context<Self>) {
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

    fn press_with_select_tool(&mut self, pointer: ScenePoint, slack: f64, is_shift_pressed: bool) {
        let (frame, handles) = self.handles();
        if let Some(handle) = geometry::handle_at(&handles, pointer, self.zoom) {
            return self.grab_handle(handle, frame, pointer);
        }
        let is_inside_group = frame.filter(|_| self.selection_without_bound_labels().len() > 1).is_some_and(|frame| frame.area.contains(pointer.0, pointer.1, slack));
        let hit_index = self.scene.hit(pointer.0, pointer.1, slack);
        match hit_index {
            Some(index) => {
                let family = self.scene.indexes_moving_with(index);
                if locked(&self.scene.elements[index]) {
                    self.selection = family;
                    return;
                }
                if is_shift_pressed && self.selection.contains(&index) {
                    self.selection.retain(|index| !family.contains(index));
                    return;
                }
                if !self.selection.contains(&index) {
                    if !is_shift_pressed {
                        self.selection.clear();
                    }
                    self.selection.retain(|&index| !locked(&self.scene.elements[index]));
                    self.selection.extend(family);
                }
                self.remember();
                self.drag = Some(Drag::Move { from: pointer, moved: false });
            }
            None if is_inside_group && !is_shift_pressed => {
                self.remember();
                self.drag = Some(Drag::Move { from: pointer, moved: false });
            }
            None => {
                let preserved_indexes = if is_shift_pressed { self.selection.clone() } else { Vec::new() };
                self.selection = preserved_indexes.clone();
                self.drag = Some(Drag::Marquee { from: pointer, to: pointer, keep: preserved_indexes });
            }
        }
    }

    fn grab_handle(&mut self, handle: Handle, frame: Option<Frame>, pointer: ScenePoint) {
        self.remember();
        self.drag = match (handle, frame) {
            (Handle::Start | Handle::End, _) => {
                Some(Drag::End { index: self.selection_without_bound_labels()[0], end: usize::from(handle == Handle::End) })
            }
            (Handle::Rotate, Some(frame)) => Some(Drag::Rotate { from: pointer, frame }),
            (_, Some(frame)) => Some(Drag::Resize { handle, frame }),
            _ => None,
        };
    }

    pub(super) fn moved(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let pointer = self.to_scene(event.position);
        self.pointer = pointer;
        if event.pressed_button != Some(MouseButton::Left) {
            return;
        }
        let shift = event.modifiers.shift;
        let Some(mut drag) = self.drag.take() else { return };
        self.live = !matches!(drag, Drag::Pan { .. } | Drag::Marquee { .. } | Drag::Erase(_));
        match &mut drag {
            Drag::Pan { from, origin } => {
                let offset_x = f64::from(f32::from(event.position.x - from.x)) / self.zoom;
                let offset_y = f64::from(f32::from(event.position.y - from.y)) / self.zoom;
                self.origin = (origin.0 - offset_x, origin.1 - offset_y);
                self.draw(cx);
            }
            Drag::Move { from, moved } => self.drag_selection(*from, pointer, moved, cx),
            Drag::Resize { handle, frame } => self.resize_selection(geometry::resize(*frame, *handle, pointer, shift), cx),
            Drag::Rotate { from, frame } => self.rotate_selection(*from, *frame, pointer, shift, cx),
            Drag::End { index, end } => {
                let (index, end) = (*index, *end);
                self.scene.set_endpoint(index, end, pointer);
                self.scene.settle_after_change(&[index]);
                self.changed(cx);
            }
            Drag::Marquee { from, to, keep } => {
                *to = pointer;
                let area = geometry::bounding_area(&[*from, pointer]);
                self.selection = keep.clone();
                let found = self.scene.within(area);
                self.selection.extend(found.into_iter().filter(|index| !keep.contains(index)));
            }
            Drag::Create(index) => {
                let index = *index;
                let endpoint = if shift {
                    constrain_drawing(self.tool, bounds_origin(&self.scene.elements[index]), pointer)
                } else {
                    pointer
                };
                self.scene.stretch_to_pointer(index, endpoint.0, endpoint.1);
                self.changed(cx);
            }
            Drag::Erase(erased) => self.erase_at(pointer, erased, cx),
        }
        self.drag = Some(drag);
        cx.notify();
    }

    fn drag_selection(&mut self, start: ScenePoint, pointer: ScenePoint, has_moved: &mut bool, cx: &mut Context<Self>) {
        if *has_moved || (pointer.0 - start.0).hypot(pointer.1 - start.1) * self.zoom > 2. {
            *has_moved = true;
            let (offset_x, offset_y) = (pointer.0 - start.0, pointer.1 - start.1);
            self.redo_drag_edit(cx, |scene, selection| {
                let original_positions: Vec<ScenePoint> = selection.iter().map(|&index| bounds_origin(&scene.elements[index])).collect();
                scene.unbind_moved(selection);
                scene.translate(selection, &original_positions, offset_x, offset_y);
            });
        }
    }

    fn resize_selection(&mut self, scale: geometry::Scale, cx: &mut Context<Self>) {
        self.redo_drag_edit(cx, |scene, selection| {
            scene.unbind_moved(selection);
            for &index in selection {
                if scene.elements[index]["containerId"].is_null() {
                    geometry::apply_scale(&mut scene.elements[index], scale);
                    Scene::touch(&mut scene.elements[index]);
                }
            }
        });
    }

    fn rotate_selection(&mut self, start: ScenePoint, frame: Frame, pointer: ScenePoint, should_snap: bool, cx: &mut Context<Self>) {
        let center = geometry::middle(frame.area);
        let mut delta = (pointer.1 - center.1).atan2(pointer.0 - center.0) - (start.1 - center.1).atan2(start.0 - center.0);
        if should_snap {
            let step = std::f64::consts::PI / 12.;
            delta = ((frame.angle + delta) / step).round() * step - frame.angle;
        }
        self.redo_drag_edit(cx, |scene, selection| {
            scene.unbind_moved(selection);
            for &index in selection {
                geometry::apply_rotation(&mut scene.elements[index], center, delta);
                Scene::touch(&mut scene.elements[index]);
            }
        });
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

    pub(super) fn key(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let keys = &event.keystroke;
        let has_command_modifier = keys.modifiers.control || keys.modifiers.platform;
        let is_shift_pressed = keys.modifiers.shift;
        if self.typing.is_some() {
            if keys.key == "escape" || (has_command_modifier && keys.key == "enter") {
                self.commit_text(cx);
                self.focus.focus(window, cx);
                cx.stop_propagation();
            }
            return;
        }
        if self.read_only && !(has_command_modifier && matches!(keys.key.as_str(), "=" | "+" | "-" | "c" | "a")) {
            return;
        }
        match keys.key.as_str() {
            "z" if has_command_modifier && is_shift_pressed => self.redo(cx),
            "z" if has_command_modifier => self.undo(cx),
            "y" if has_command_modifier => self.redo(cx),
            "s" if has_command_modifier && self.path.is_none() => return,
            "s" if has_command_modifier => self.save(cx).detach(),
            "c" if has_command_modifier => self.copy(cx),
            "x" if has_command_modifier => {
                self.copy(cx);
                self.delete(cx);
            }
            "v" if has_command_modifier => self.paste(cx),
            "d" if has_command_modifier => self.duplicate(cx),
            "a" if has_command_modifier => {
                self.selection = self.scene.live().filter(|(_, element)| !locked(element)).map(|(index, _)| index).collect();
                self.tool = Tool::Select;
                cx.notify();
            }
            "l" if has_command_modifier && is_shift_pressed => self.toggle_lock(cx),
            "]" | "}" if has_command_modifier => self.reorder(if is_shift_pressed || keys.key == "}" { Order::Front } else { Order::Forward }, cx),
            "[" | "{" if has_command_modifier => self.reorder(if is_shift_pressed || keys.key == "{" { Order::Back } else { Order::Backward }, cx),
            "delete" | "backspace" => self.delete(cx),
            "enter" if self.selection_without_bound_labels().len() == 1 => {
                let anchor = geometry::center(&self.scene.elements[self.selection_without_bound_labels()[0]]);
                self.begin_text_edit_at(anchor, window, cx);
            }
            "escape" if self.compact_style_open => {
                self.compact_style_open = false;
                cx.notify();
            }
            "escape" => {
                if self.selection.is_empty() && self.tool == Tool::Select {
                    return;
                }
                self.selection.clear();
                self.tool = Tool::Select;
                cx.notify();
            }
            "=" | "+" if has_command_modifier => self.zoom_at(1.25, self.center(), cx),
            "-" if has_command_modifier => self.zoom_at(0.8, self.center(), cx),
            "q" if !has_command_modifier && !keys.modifiers.alt => self.toggle_repeated_drawing(cx),
            key if !has_command_modifier && !keys.modifiers.alt && self.drag.is_none() => {
                let Some(tool) = Tool::by_key(key) else { return };
                self.choose_tool(tool, cx);
            }
            _ => return,
        }
        cx.stop_propagation();
    }
}
