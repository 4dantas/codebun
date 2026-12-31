use super::*;

impl Board {
    pub(super) fn press_with_select_tool(&mut self, pointer: ScenePoint, slack: f64, is_shift_pressed: bool) {
        let (frame, handles) = self.handles();
        if let Some(handle) = geometry::handle_at(&handles, pointer, self.zoom) {
            return self.grab_handle(handle, frame, pointer);
        }
        let is_inside_group = frame
            .filter(|_| self.selection_without_bound_labels().len() > 1)
            .is_some_and(|frame| frame.area.contains(pointer.0, pointer.1, slack));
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

    pub(super) fn grab_handle(&mut self, handle: Handle, frame: Option<Frame>, pointer: ScenePoint) {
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

    pub(in super::super) fn moved(&mut self, event: &MouseMoveEvent, cx: &mut Context<Self>) {
        let pointer = self.to_scene(event.position);
        self.pointer = pointer;
        if event.pressed_button != Some(MouseButton::Left) {
            return;
        }
        if self.extend_text_selection(pointer, cx) {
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
            Drag::Rotate { from, frame } => self.rotate_selection(RotationGesture { start: *from, frame: *frame, pointer, should_snap: shift }, cx),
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

    pub(super) fn drag_selection(
        &mut self,
        start: ScenePoint,
        pointer: ScenePoint,
        has_moved: &mut bool,
        cx: &mut Context<Self>,
    ) {
        if *has_moved || (pointer.0 - start.0).hypot(pointer.1 - start.1) * self.zoom > 2. {
            *has_moved = true;
            let (offset_x, offset_y) = (pointer.0 - start.0, pointer.1 - start.1);
            self.redo_drag_edit(cx, |scene, selection| {
                let original_positions: Vec<ScenePoint> =
                    selection.iter().map(|&index| bounds_origin(&scene.elements[index])).collect();
                scene.unbind_moved(selection);
                scene.translate(selection, &original_positions, offset_x, offset_y);
            });
        }
    }

    pub(super) fn resize_selection(&mut self, scale: geometry::Scale, cx: &mut Context<Self>) {
        self.redo_drag_edit(cx, |scene, selection| {
            scene.unbind_moved(selection);
            for &index in selection {
                if scene.elements[index]["containerId"].is_null() {
                    geometry::apply_scale(&mut scene.elements[index], scale);
                    if scene.elements[index]["type"] == "text" {
                        scene.layout_text(index);
                    } else {
                        Scene::touch(&mut scene.elements[index]);
                    }
                }
            }
        });
    }

    pub(super) fn rotate_selection(
        &mut self,
        RotationGesture { start, frame, pointer, should_snap }: RotationGesture,
        cx: &mut Context<Self>,
    ) {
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
}
