use serde_json::Value;

use crate::design::i18n::pick;

pub(crate) fn applies_to_label(locale: &str) -> &'static str {
    pick(locale, "Vale para", "Applies to")
}

pub(crate) fn space_name<'snapshot>(snapshot: &'snapshot Value, space_id: &str, locale: &str) -> &'snapshot str {
    snapshot["projectSpaces"]["spaces"].as_array().into_iter().flatten()
        .find(|space| space["id"] == space_id)
        .and_then(|space| space["name"].as_str())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| pick(locale, "Geral", "General"))
}

pub(crate) fn current_space_name<'snapshot>(snapshot: &'snapshot Value, locale: &str) -> &'snapshot str {
    space_name(snapshot, snapshot["projectSpaces"]["currentId"].as_str().unwrap_or_default(), locale)
}

pub(crate) fn current_project_name(snapshot: &Value) -> &str {
    snapshot.pointer("/conversation/workspace/name").and_then(Value::as_str).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use core::prelude::rust_2024::test;
    use serde_json::json;

    use super::{current_project_name, current_space_name, space_name};

    #[test]
    fn names_come_from_the_current_project_and_its_space() {
        let snapshot = json!({
            "conversation": {"workspace": {"name": "loja"}},
            "projectSpaces": {"selectedId": "all", "currentId": "work", "spaces": [{"id": "default", "name": ""}, {"id": "work", "name": "Trabalho"}]}
        });
        assert_eq!(current_project_name(&snapshot), "loja");
        assert_eq!(current_space_name(&snapshot, "pt"), "Trabalho");
        assert_eq!(space_name(&snapshot, "default", "pt"), "Geral");
        assert_eq!(current_space_name(&json!({}), "en"), "General");
    }
}
