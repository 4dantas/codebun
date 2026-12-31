use super::*;

impl Scene {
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
        let elements: Vec<Value> =
            clipboard_document.get("elements")?.as_array()?.iter().filter(|element| element.is_object()).cloned().collect();
        let corners: Vec<ScenePoint> = elements
            .iter()
            .map(screen_bounds)
            .flat_map(|area| [(area.x, area.y), (area.x + area.width, area.y + area.height)])
            .collect();
        if corners.is_empty() {
            return None;
        }
        let (offset_x, offset_y) = placement_offset(super::super::geometry::bounding_area(&corners));
        let ids: HashMap<String, String> = elements.iter().map(|element| (id(element).to_owned(), new_id())).collect();
        let mut groups: HashMap<String, String> = HashMap::new();
        let remap_element_id =
            |clipboard_document: &Value| clipboard_document.as_str().and_then(|old| ids.get(old)).map(|new| json!(new));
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

pub(super) fn reconnect_pasted_element(
    element: &mut Value,
    groups: &mut HashMap<String, String>,
    remap_element_id: impl Fn(&Value) -> Option<Value>,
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
