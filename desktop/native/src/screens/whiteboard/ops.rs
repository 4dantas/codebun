use std::collections::HashMap;

use serde_json::{Map, Value, json};

use super::geometry::{ScenePoint, screen_bounds, center, hit, inside, middle, outline, rotate, world_points};
use super::scene::{Area, Scene, bounds, deleted, id, linear, new_id, num, random, text};

const BOUND_ARROW_GAP: f64 = 6.;
const BOUND_TEXT_PADDING: f64 = 5.;
const CLIPBOARD: &str = "excalidraw/clipboard";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Order {
    Back,
    Backward,
    Forward,
    Front,
}

pub(super) fn is_text_style(key: &str) -> bool {
    matches!(key, "fontSize" | "fontFamily" | "textAlign")
}

pub fn locked(element: &Value) -> bool {
    element.get("locked").and_then(Value::as_bool).unwrap_or(false)
}

fn container(element: &Value) -> Option<&str> {
    element.get("containerId").and_then(Value::as_str)
}

fn bindable(element: &Value) -> bool {
    matches!(text(element, "type"), "rectangle" | "diamond" | "ellipse" | "image" | "frame") || (text(element, "type") == "text" && container(element).is_none())
}

fn binding_key(end: usize) -> &'static str {
    if end == 0 { "startBinding" } else { "endBinding" }
}

fn bound_to(element: &Value, end: usize) -> Option<&str> {
    element.get(binding_key(end))?.get("elementId")?.as_str()
}

fn binding_aim(shape: &Value, binding: &Value) -> ScenePoint {
    let area = bounds(shape);
    let fixed = binding.get("fixedPoint").and_then(|fixed_point| Some((fixed_point.get(0)?.as_f64()?, fixed_point.get(1)?.as_f64()?)));
    match fixed {
        Some((fraction_x, fraction_y)) => rotate((area.x + area.width * fraction_x, area.y + area.height * fraction_y), middle(area), num(shape, "angle")),
        None => middle(area),
    }
}

pub fn text_width(line: &str, size: f64, family: i64) -> f64 {
    line.chars().count() as f64 * size * if matches!(family, 3 | 8) { 0.6 } else { 0.55 }
}

pub fn wrap(content: &str, max_width: f64, font_size: f64, font_family: i64) -> String {
    let columns = (max_width / text_width("m", font_size, font_family)).floor().max(1.) as usize;
    let mut wrapped_lines = Vec::new();
    for paragraph in content.split('\n') {
        let mut line = String::new();
        for word in paragraph.split(' ') {
            if !line.is_empty() && line.chars().count() + 1 + word.chars().count() > columns {
                wrapped_lines.push(std::mem::take(&mut line));
            } else if !line.is_empty() {
                line.push(' ');
            }
            for character in word.chars() {
                if line.chars().count() >= columns {
                    wrapped_lines.push(std::mem::take(&mut line));
                }
                line.push(character);
            }
        }
        wrapped_lines.push(line);
    }
    wrapped_lines.join("\n")
}

impl Scene {
    pub fn index_of(&self, wanted: &str) -> Option<usize> {
        self.live().find(|(_, element)| id(element) == wanted).map(|(index, _)| index)
    }

    pub fn bound_text(&self, index: usize) -> Option<usize> {
        let owner = id(&self.elements[index]);
        self.live().find(|(_, other)| text(other, "type") == "text" && container(other) == Some(owner)).map(|(label_index, _)| label_index)
    }

    pub fn hit(&self, x: f64, y: f64, slack: f64) -> Option<usize> {
        let under = |wanted: bool| {
            self.live()
                .rev()
                .find(|(index, element)| locked(element) == wanted && hit(element, (x, y), slack, self.bound_text(*index).is_some()))
                .map(|(index, element)| container(element).and_then(|owner| self.index_of(owner)).unwrap_or(index))
        };
        under(false).or_else(|| under(true))
    }

    pub fn within(&self, area: Area) -> Vec<usize> {
        let is_enclosed = |element: &Value| {
            let element_bounds = screen_bounds(element);
            element_bounds.x >= area.x && element_bounds.y >= area.y && element_bounds.x + element_bounds.width <= area.x + area.width && element_bounds.y + element_bounds.height <= area.y + area.height
        };
        let mut selected_indexes: Vec<usize> = Vec::new();
        for (index, element) in self.live() {
            if locked(element) || container(element).is_some() || !is_enclosed(element) {
                continue;
            }
            let family = self.indexes_moving_with(index);
            if family.iter().all(|&member_index| container(&self.elements[member_index]).is_some() || is_enclosed(&self.elements[member_index])) {
                selected_indexes.extend(family.into_iter().filter(|member_index| !selected_indexes.contains(member_index)).collect::<Vec<_>>());
            }
        }
        selected_indexes
    }

    pub fn bindable_at(&self, at: ScenePoint, except: usize) -> Option<usize> {
        self.live()
            .rev()
            .find(|(index, element)| *index != except && bindable(element) && !locked(element) && inside(element, at, BOUND_ARROW_GAP * 2.))
            .map(|(index, _)| index)
    }

    fn set_bound_element_link(&mut self, shape: usize, other: &str, kind: &str, should_bind: bool) {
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
        if let Some(shape) = previous_shape_id.filter(|previous_shape_id| opposite_shape_id.as_ref() != Some(previous_shape_id)).and_then(|previous_shape_id| self.index_of(&previous_shape_id)) {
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
        for &arrow in &arrows {
            self.reroute(arrow);
        }
        for index in changed_indexes.iter().copied().chain(arrows) {
            if let Some(label) = self.bound_text(index) {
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

    pub fn delete(&mut self, indexes: &[usize]) {
        for &index in indexes {
            if linear(text(&self.elements[index], "type")) {
                self.bind(index, 0, None);
                self.bind(index, 1, None);
            }
        }
        for &index in indexes {
            let removed_id = id(&self.elements[index]).to_owned();
            if let Some(owner) = container(&self.elements[index]).and_then(|owner_id| self.index_of(owner_id)) {
                self.set_bound_element_link(owner, &removed_id, "text", false);
            }
            let arrows: Vec<usize> = self.live().filter(|(_, element)| [0, 1].iter().any(|&end| bound_to(element, end) == Some(&removed_id))).map(|(arrow_index, _)| arrow_index).collect();
            for arrow in arrows {
                for end in [0, 1] {
                    if bound_to(&self.elements[arrow], end) == Some(&removed_id) {
                        self.bind(arrow, end, None);
                    }
                }
            }
            let element = &mut self.elements[index];
            element["isDeleted"] = json!(true);
            Self::touch(element);
        }
    }

    pub fn layout_text(&mut self, index: usize) {
        let element = &self.elements[index];
        let font_size = element.get("fontSize").and_then(Value::as_f64).unwrap_or(20.);
        let leading = element.get("lineHeight").and_then(Value::as_f64).unwrap_or(1.25);
        let font_family = element.get("fontFamily").and_then(Value::as_i64).unwrap_or(5);
        let original = element.get("originalText").and_then(Value::as_str).unwrap_or_else(|| text(element, "text")).to_owned();
        let owner = container(element).and_then(|owner_id| self.index_of(owner_id));
        let label_width = match owner {
            Some(owner) if !linear(text(&self.elements[owner], "type")) => {
                let share = match text(&self.elements[owner], "type") {
                    "ellipse" => std::f64::consts::FRAC_1_SQRT_2,
                    "diamond" => 0.5,
                    _ => 1.,
                };
                Some(bounds(&self.elements[owner]).width * share - 2. * BOUND_TEXT_PADDING)
            }
            _ => None,
        };
        let content = match label_width {
            Some(available) => wrap(&original, available, font_size, font_family),
            None => original,
        };
        let width = content.split('\n').map(|line| text_width(line, font_size, font_family)).fold(0., f64::max);
        let height = content.split('\n').count() as f64 * font_size * leading;
        let half_gap = (label_width.unwrap_or(width) - width).max(0.) / 2.;
        let offset = match text(element, "textAlign") {
            "left" => -half_gap,
            "right" => half_gap,
            _ => 0.,
        };
        if let Some(owner) = owner {
            let shape = &mut self.elements[owner];
            let label_center = if linear(text(shape, "type")) {
                let points = world_points(shape);
                let point_count = points.len();
                match point_count {
                    0 => center(shape),
                    _ if point_count % 2 == 1 => points[point_count / 2],
                    _ => ((points[point_count / 2 - 1].0 + points[point_count / 2].0) / 2., (points[point_count / 2 - 1].1 + points[point_count / 2].1) / 2.),
                }
            } else {
                if num(shape, "height") < height + 2. * BOUND_TEXT_PADDING {
                    shape["height"] = json!(height + 2. * BOUND_TEXT_PADDING);
                    Self::touch(shape);
                }
                center(shape)
            };
            let angle = if linear(text(shape, "type")) { 0. } else { num(shape, "angle") };
            let label_center = rotate((label_center.0 + offset, label_center.1), label_center, angle);
            let element = &mut self.elements[index];
            element["x"] = json!(label_center.0 - width / 2.);
            element["y"] = json!(label_center.1 - height / 2.);
            element["angle"] = json!(angle);
        }
        let element = &mut self.elements[index];
        element["text"] = json!(content);
        element["width"] = json!(width);
        element["height"] = json!(height);
        Self::touch(element);
    }

    pub fn set_text(&mut self, index: usize, content: &str) {
        if content.trim().is_empty() {
            return self.delete(&[index]);
        }
        self.elements[index]["originalText"] = json!(content);
        self.elements[index]["text"] = json!(content);
        self.layout_text(index);
    }

    pub fn add_bound_text(&mut self, owner: usize, content: &str, style: &Map<String, Value>) -> usize {
        let at = center(&self.elements[owner]);
        let index = self.add_text(at.0, at.1, content, "#1e1e1e");
        self.apply_style(index, style);
        let owner_id = id(&self.elements[owner]).to_owned();
        let group = self.elements[owner].get("groupIds").cloned().unwrap_or_else(|| json!([]));
        let element = &mut self.elements[index];
        element["containerId"] = json!(owner_id);
        element["textAlign"] = style.get("textAlign").cloned().unwrap_or_else(|| json!("center"));
        element["verticalAlign"] = json!("middle");
        element["groupIds"] = group;
        element["backgroundColor"] = json!("transparent");
        let text_id = id(element).to_owned();
        self.set_bound_element_link(owner, &text_id, "text", true);
        self.layout_text(index);
        index
    }

    pub fn apply_style(&mut self, index: usize, style: &Map<String, Value>) {
        let element = &mut self.elements[index];
        let is_text = text(element, "type") == "text";
        for (key, value) in style {
            if !is_text_style(key) || is_text {
                element[key.as_str()] = value.clone();
            }
        }
    }

    pub fn restyle(&mut self, indexes: &[usize], key: &str, value: &Value) {
        let targets_text = is_text_style(key);
        let mut targets = indexes.to_vec();
        if targets_text || matches!(key, "strokeColor" | "opacity" | "locked") {
            targets.extend(indexes.iter().filter_map(|&index| self.bound_text(index)).filter(|index| !indexes.contains(index)).collect::<Vec<_>>());
        }
        for &index in &targets {
            let element = &mut self.elements[index];
            if targets_text && text(element, "type") != "text" {
                continue;
            }
            element[key] = value.clone();
            Self::touch(element);
            if targets_text {
                self.layout_text(index);
            }
        }
    }

    pub fn reorder(&mut self, indexes: &[usize], order: Order) {
        let mut ordered_elements: Vec<(bool, Value)> = std::mem::take(&mut self.elements).into_iter().enumerate().map(|(index, element)| (indexes.contains(&index), element)).collect();
        for (is_selected, element) in &mut ordered_elements {
            if *is_selected {
                if element.get("index").is_some() {
                    element["index"] = Value::Null;
                }
                Self::touch(element);
            }
        }
        match order {
            Order::Back => ordered_elements.sort_by_key(|(is_selected, _)| !*is_selected),
            Order::Front => ordered_elements.sort_by_key(|(is_selected, _)| *is_selected),
            Order::Forward => {
                for index in (0..ordered_elements.len()).rev() {
                    if ordered_elements[index].0
                        && let Some(next) = (index + 1..ordered_elements.len()).find(|&neighbor_index| !deleted(&ordered_elements[neighbor_index].1))
                        && !ordered_elements[next].0
                    {
                        let moved = ordered_elements.remove(index);
                        ordered_elements.insert(next, moved);
                    }
                }
            }
            Order::Backward => {
                for index in 0..ordered_elements.len() {
                    if ordered_elements[index].0
                        && let Some(previous) = (0..index).rev().find(|&neighbor_index| !deleted(&ordered_elements[neighbor_index].1))
                        && !ordered_elements[previous].0
                    {
                        let moved = ordered_elements.remove(index);
                        ordered_elements.insert(previous, moved);
                    }
                }
            }
        }
        self.elements = ordered_elements.into_iter().map(|(_, element)| element).collect();
    }

    pub fn copy(&self, indexes: &[usize]) -> String {
        let mut sorted_indexes = indexes.to_vec();
        sorted_indexes.sort_unstable();
        let elements: Vec<&Value> = sorted_indexes.iter().map(|&index| &self.elements[index]).collect();
        let files: Map<String, Value> = elements
            .iter()
            .filter_map(|element| element.get("fileId")?.as_str())
            .filter_map(|file| Some((file.to_owned(), self.file(file)?.clone())))
            .collect();
        json!({"type": CLIPBOARD, "elements": elements, "files": files}).to_string()
    }

    pub fn paste(&mut self, clipboard: &str, placement_offset: impl FnOnce(Area) -> ScenePoint) -> Option<Vec<usize>> {
        let clipboard_document: Value = serde_json::from_str(clipboard).ok()?;
        if clipboard_document.get("type")?.as_str()? != CLIPBOARD {
            return None;
        }
        let elements: Vec<Value> = clipboard_document.get("elements")?.as_array()?.iter().filter(|element| element.is_object()).cloned().collect();
        let corners: Vec<ScenePoint> = elements.iter().map(screen_bounds).flat_map(|area| [(area.x, area.y), (area.x + area.width, area.y + area.height)]).collect();
        if corners.is_empty() {
            return None;
        }
        let (offset_x, offset_y) = placement_offset(super::geometry::bounding_area(&corners));
        let ids: HashMap<String, String> = elements.iter().map(|element| (id(element).to_owned(), new_id())).collect();
        let mut groups: HashMap<String, String> = HashMap::new();
        let remap_element_id = |clipboard_document: &Value| clipboard_document.as_str().and_then(|old| ids.get(old)).map(|new| json!(new));
        let first_pasted_index = self.elements.len();
        for mut element in elements {
            element["id"] = json!(ids[id(&element)]);
            element["x"] = json!(num(&element, "x") + offset_x);
            element["y"] = json!(num(&element, "y") + offset_y);
            element["seed"] = json!(random() as u32);
            element["isDeleted"] = json!(false);
            if element.get("index").is_some() {
                element["index"] = Value::Null;
            }
            reconnect_pasted_element(&mut element, &mut groups, &remap_element_id);
            Self::touch(&mut element);
            self.elements.push(element);
        }
        if let Some(files) = clipboard_document.get("files").and_then(Value::as_object) {
            self.add_files(files);
        }
        Some((first_pasted_index..self.elements.len()).collect())
    }
}

fn reconnect_pasted_element(
    element: &mut Value, groups: &mut HashMap<String, String>, remap_element_id: impl Fn(&Value) -> Option<Value>,
) {
    if let Some(list) = element.get_mut("groupIds").and_then(Value::as_array_mut) {
        for group in list {
            let old_group_id = group.as_str().unwrap_or_default().to_owned();
            *group = json!(groups.entry(old_group_id).or_insert_with(new_id));
        }
    }
    if element.get("containerId").is_some_and(|container_id| !container_id.is_null()) {
        element["containerId"] = remap_element_id(&element["containerId"]).unwrap_or(Value::Null);
    }
    for end in [0, 1] {
        if bound_to(element, end).is_some() {
            match remap_element_id(&element[binding_key(end)]["elementId"]) {
                Some(new) => element[binding_key(end)]["elementId"] = new,
                None => element[binding_key(end)] = Value::Null,
            }
        }
    }
    if let Some(list) = element.get_mut("boundElements").and_then(Value::as_array_mut) {
        list.retain_mut(|bound| match remap_element_id(&bound["id"]) {
            Some(new) => {
                bound["id"] = new;
                true
            }
            None => false,
        });
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value, json};

    use super::{Order, wrap};
    use crate::screens::whiteboard::scene::{Area, Scene, parse};

    fn board() -> (Scene, usize, usize, usize) {
        let mut scene = Scene::empty();
        let mut shape = |shape_x: f64| {
            let shape_index = scene.add("rectangle", shape_x, 0., "#000");
            scene.stretch_to_pointer(shape_index, shape_x + 100., 100.);
            shape_index
        };
        let (start_shape, end_shape) = (shape(0.), shape(300.));
        let arrow_index = scene.add("arrow", 90., 50., "#000");
        scene.stretch_to_pointer(arrow_index, 310., 50.);
        scene.bind(arrow_index, 0, Some(start_shape));
        scene.bind(arrow_index, 1, Some(end_shape));
        scene.reroute(arrow_index);
        (scene, start_shape, end_shape, arrow_index)
    }

    fn ends(scene: &Scene, arrow_index: usize) -> Vec<(i64, i64)> {
        super::world_points(&scene.elements[arrow_index]).iter().map(|point| (point.0.round() as i64, point.1.round() as i64)).collect()
    }

    #[test]
    fn bound_arrow_endpoints_follow_moved_shapes_and_clear_on_deletion() {
        let (mut scene, start_shape, end_shape, arrow) = board();
        assert_eq!(ends(&scene, arrow), vec![(106, 50), (294, 50)]);
        assert_eq!(scene.elements[start_shape]["boundElements"][0]["id"], scene.elements[arrow]["id"]);
        assert_eq!(scene.elements[arrow]["endBinding"]["elementId"], scene.elements[end_shape]["id"]);
        scene.translate(&[end_shape], &[(300., 0.)], 0., 300.);
        scene.settle_after_change(&[end_shape]);
        let rerouted_points = ends(&scene, arrow);
        assert!(rerouted_points[1].1 > 250 && rerouted_points[0].1 > 50, "both ends turn towards the moved shape: {rerouted_points:?}");
        scene.delete(&[end_shape]);
        assert_eq!(scene.elements[arrow]["endBinding"], Value::Null);
        scene.delete(&[arrow]);
        assert_eq!(scene.elements[start_shape]["boundElements"], json!([]));
    }

    #[test]
    fn moving_an_arrow_without_its_shape_clears_that_binding() {
        let (mut scene, start_shape, end_shape, arrow) = board();
        scene.unbind_moved(&[arrow, start_shape]);
        assert!(!scene.elements[arrow]["startBinding"].is_null());
        assert!(scene.elements[arrow]["endBinding"].is_null());
        assert_eq!(scene.elements[end_shape]["boundElements"], json!([]));
    }

    #[test]
    fn alignment_moves_the_label_inside_a_shape_and_follows_its_rotation() {
        let (mut scene, owner, ..) = board();
        let label = scene.add_bound_text(owner, "OK", &Map::new());
        assert_eq!(scene.elements[label]["textAlign"], "center");
        scene.restyle(&[owner], "textAlign", &json!("left"));
        assert_eq!(scene.elements[label]["x"], super::BOUND_TEXT_PADDING);
        assert!(scene.elements[owner].get("textAlign").is_none());
        scene.elements[owner]["angle"] = json!(std::f64::consts::FRAC_PI_2);
        scene.restyle(&[owner], "textAlign", &json!("right"));
        let (center_x, center_y) = super::center(&scene.elements[label]);
        assert!((center_x - 50.).abs() < 1e-6);
        assert!((center_y - 84.).abs() < 1e-6);
        let restored = parse(&scene.to_json()).unwrap();
        assert_eq!(restored.elements[label]["textAlign"], "right");
    }

    #[test]
    fn bound_text_wraps_inside_its_shape_and_routes_hit_testing_to_it() {
        let (mut scene, owner_shape, ..) = board();
        let label = scene.add_bound_text(owner_shape, "one two three four five six seven", &Map::new());
        let element = &scene.elements[label];
        assert_eq!(element["containerId"], scene.elements[owner_shape]["id"]);
        assert!(element["text"].as_str().unwrap().contains('\n'));
        assert_eq!(element["originalText"], "one two three four five six seven");
        let middle = element["x"].as_f64().unwrap() + element["width"].as_f64().unwrap() / 2.;
        assert!((middle - 50.).abs() < 1e-6);
        assert_eq!(scene.hit(50., 50., 4.), Some(owner_shape), "the label answers as its shape");
        scene.set_text(label, "  ");
        assert!(scene.bound_text(owner_shape).is_none());
        assert_eq!(wrap("abcdefgh", 33., 20., 5), "abc\ndef\ngh");
    }

    #[test]
    fn marquee_selects_only_elements_fully_inside_its_bounds() {
        let (scene, start_shape, end_shape, arrow) = board();
        assert_eq!(scene.within(Area { x: -10., y: -10., width: 130., height: 130. }), vec![start_shape]);
        assert_eq!(scene.within(Area { x: -10., y: -10., width: 430., height: 130. }), vec![start_shape, end_shape, arrow]);
        assert!(scene.within(Area { x: 50., y: 0., width: 20., height: 20. }).is_empty());
    }

    #[test]
    fn locked_elements_support_hit_testing_and_are_excluded_from_marquee_selection() {
        let (mut scene, locked_shape, ..) = board();
        scene.restyle(&[locked_shape], "locked", &json!(true));
        assert_eq!(scene.hit(0., 20., 4.), Some(locked_shape), "still found, to be unlocked");
        assert!(scene.within(Area { x: -10., y: -10., width: 130., height: 130. }).is_empty());
    }

    #[test]
    fn paste_remaps_links_between_copied_elements_and_drops_external_links() {
        let (mut scene, start_shape, end_shape, arrow) = board();
        scene.add_bound_text(start_shape, "hi", &Map::new());
        let label = scene.bound_text(start_shape).unwrap();
        let clipboard = scene.copy(&[start_shape, label, arrow]);
        let pasted_indexes = scene.paste(&clipboard, |_| (10., 10.)).unwrap();
        let [shape, link, text] = [0, 1, 2].map(|position| scene.elements[pasted_indexes[position]].clone());
        assert_ne!(shape["id"], scene.elements[start_shape]["id"]);
        assert_eq!(text["containerId"], shape["id"]);
        assert_eq!(link["startBinding"]["elementId"], shape["id"]);
        assert!(link["endBinding"].is_null(), "{:?} stayed behind", scene.elements[end_shape]["id"]);
        assert_eq!(shape["x"], 10.);
        assert!(scene.paste("plain words", |_| (0., 0.)).is_none());
    }

    #[test]
    fn layer_commands_reorder_elements_in_the_scene_array() {
        let (mut scene, start_shape, ..) = board();
        let first = scene.elements[start_shape]["id"].clone();
        scene.reorder(&[0], Order::Forward);
        assert_eq!(scene.elements[1]["id"], first);
        scene.reorder(&[1], Order::Front);
        assert_eq!(scene.elements[2]["id"], first);
        scene.reorder(&[2], Order::Back);
        assert_eq!(scene.elements[0]["id"], first);
    }

    #[test]
    fn edits_survive_a_round_trip_without_losing_unknown_fields() {
        let mut scene = parse(include_str!("../../../tests/fixtures/sample.excalidraw")).unwrap();
        let rect = scene.index_of("rect").unwrap();
        scene.restyle(&[rect], "strokeStyle", &json!("dotted"));
        scene.settle_after_change(&[rect]);
        scene.reorder(&[rect], Order::Front);
        let again = parse(&scene.to_json()).unwrap();
        assert_eq!(again, scene);
        let element = &again.elements[again.index_of("rect").unwrap()];
        assert_eq!(element["customData"]["keep"], true);
        assert_eq!(element["strokeStyle"], "dotted");
        let written: Value = serde_json::from_str(&again.to_json()).unwrap();
        assert_eq!(written["appState"]["gridSize"], 20);
        assert_eq!(written["files"]["img1"]["mimeType"], "image/png");
    }
}
