use super::*;

impl Scene {
    pub fn bindable_at(&self, at: ScenePoint, except: usize) -> Option<usize> {
        self.live()
            .rev()
            .find(|(index, element)| *index != except && bindable(element) && !locked(element) && inside(element, at, BOUND_ARROW_GAP * 2.))
            .map(|(index, _)| index)
    }

    pub(super) fn set_bound_element_link(&mut self, shape: usize, other: &str, kind: &str, should_bind: bool) {
        let element = &mut self.elements[shape];
        let mut links = element.get("boundElements").and_then(Value::as_array).cloned().unwrap_or_default();
        let has_link = links.iter().any(|link| id(link) == other);
        if has_link == should_bind {
            return;
        }
        if should_bind {
            links.push(json!({"id": other, "type": kind}));
        } else {
            links.retain(|link| id(link) != other);
        }
        element["boundElements"] = Value::Array(links);
        Self::touch(element);
    }

    pub fn bind(&mut self, arrow: usize, end: usize, target: Option<usize>) {
        let arrow_id = id(&self.elements[arrow]).to_owned();
        let previous_shape_id = bound_to(&self.elements[arrow], end).map(str::to_owned);
        let opposite_shape_id = bound_to(&self.elements[arrow], 1 - end).map(str::to_owned);
        let target_shape_id = target.map(|target_index| id(&self.elements[target_index]).to_owned());
        if previous_shape_id == target_shape_id {
            return;
        }
        if let Some(shape) = previous_shape_id
            .filter(|previous_shape_id| opposite_shape_id.as_ref() != Some(previous_shape_id))
            .and_then(|previous_shape_id| self.index_of(&previous_shape_id))
        {
            self.set_bound_element_link(shape, &arrow_id, "arrow", false);
        }
        self.elements[arrow][binding_key(end)] = match target_shape_id {
            Some(shape) => json!({"elementId": shape, "focus": 0, "gap": BOUND_ARROW_GAP}),
            None => Value::Null,
        };
        if let Some(shape) = target {
            self.set_bound_element_link(shape, &arrow_id, "arrow", true);
        }
        Self::touch(&mut self.elements[arrow]);
    }

    pub fn set_endpoint(&mut self, index: usize, end: usize, target_point: ScenePoint) {
        let element = &mut self.elements[index];
        let mut points = world_points(element);
        if points.len() < 2 {
            return;
        }
        let point_index = if end == 0 { 0 } else { points.len() - 1 };
        points[point_index] = target_point;
        let origin = points[0];
        element["x"] = json!(origin.0);
        element["y"] = json!(origin.1);
        element["angle"] = json!(0);
        element["points"] = Value::Array(points.iter().map(|point| json!([point.0 - origin.0, point.1 - origin.1])).collect());
        let area = bounds(element);
        element["width"] = json!(area.width);
        element["height"] = json!(area.height);
        Self::touch(element);
    }

    pub fn reroute(&mut self, arrow: usize) {
        for end in [0, 1] {
            let element = &self.elements[arrow];
            let Some(shape) = bound_to(element, end).and_then(|shape_id| self.index_of(shape_id)) else { continue };
            let points = world_points(element);
            if points.len() < 2 {
                return;
            }
            let binding = element[binding_key(end)].clone();
            let mut approach_point = if end == 0 { points[1] } else { points[points.len() - 2] };
            if points.len() == 2
                && let Some(opposite_shape) = bound_to(element, 1 - end).and_then(|shape_id| self.index_of(shape_id))
            {
                approach_point = binding_aim(&self.elements[opposite_shape], &element[binding_key(1 - end)]);
            }
            let gap = binding.get("gap").and_then(Value::as_f64).unwrap_or(BOUND_ARROW_GAP);
            let shape = &self.elements[shape];
            let boundary_point = outline(shape, binding_aim(shape, &binding), approach_point, gap);
            self.set_endpoint(arrow, end, boundary_point);
        }
    }

    pub fn settle_after_change(&mut self, changed_indexes: &[usize]) {
        let changed_ids: Vec<String> = changed_indexes.iter().map(|&index| id(&self.elements[index]).to_owned()).collect();
        let arrows: Vec<usize> = self
            .live()
            .filter(|(index, element)| {
                !changed_indexes.contains(index) && linear(text(element, "type")) && [0, 1].iter().any(|&end| bound_to(element, end).is_some_and(|shape_id| changed_ids.iter().any(|index| index == shape_id)))
            })
            .map(|(index, _)| index)
            .collect();
        for &index in changed_indexes {
            if let Some(label) = self.bound_text(index) {
                self.layout_text(label);
            }
        }
        for arrow in arrows {
            self.reroute(arrow);
            if let Some(label) = self.bound_text(arrow) {
                self.layout_text(label);
            }
        }
    }

    pub fn unbind_moved(&mut self, moved: &[usize]) {
        for &index in moved {
            if !linear(text(&self.elements[index], "type")) {
                continue;
            }
            for end in [0, 1] {
                if let Some(shape) = bound_to(&self.elements[index], end).and_then(|shape_id| self.index_of(shape_id))
                    && !moved.contains(&shape)
                {
                    self.bind(index, end, None);
                }
            }
        }
    }
}
