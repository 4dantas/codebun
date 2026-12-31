mod bindings;
mod clipboard;

mod stacking;

use std::collections::HashMap;

use serde_json::{Map, Value, json};

use super::geometry::{ScenePoint, screen_bounds, center, hit, inside, middle, outline, rotate, world_points};
use super::scene::{Area, Scene, bounds, deleted, id, linear, new_id, num, random, text};

const BOUND_ARROW_GAP: f64 = 6.;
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

    pub fn set_text(&mut self, index: usize, content: &str) {
        if content.trim().is_empty() {
            return self.delete(&[index]);
        }
        self.elements[index]["originalText"] = json!(content);
        self.layout_edited_text(index);
    }

    pub fn add_bound_text(&mut self, owner: usize, content: &str, style: &Map<String, Value>) -> usize {
        let index = self.create_bound_text(owner, content, style);
        self.layout_text(index);
        index
    }

    pub(super) fn create_bound_text(&mut self, owner: usize, content: &str, style: &Map<String, Value>) -> usize {
        let at = center(&self.elements[owner]);
        let index = self.create_text(at.0, at.1, content, "#1e1e1e");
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

}

#[cfg(test)]
mod tests {
    use serde_json::{Map, Value, json};

    use super::Order;
    use crate::screens::whiteboard::text_layout::BOUND_TEXT_PADDING;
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
        assert!((super::num(&scene.elements[label], "x") - BOUND_TEXT_PADDING).abs() < 1e-6);
        assert!(scene.elements[owner].get("textAlign").is_none());
        scene.elements[owner]["angle"] = json!(std::f64::consts::FRAC_PI_2);
        scene.restyle(&[owner], "textAlign", &json!("right"));
        let (center_x, center_y) = super::center(&scene.elements[label]);
        assert!((center_x - 50.).abs() < 1e-6);
        let half_width = super::bounds(&scene.elements[label]).width / 2.;
        assert!((center_y - (100. - BOUND_TEXT_PADDING - half_width)).abs() < 1e-6);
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
