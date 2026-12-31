use super::*;

pub fn agents_of(value: &Value) -> Option<Vec<&str>> {
    value.get("agents")?.as_array().map(|list| list.iter().filter_map(Value::as_str).collect())
}

pub fn models_of<'a>(value: &'a Value, engine: &str) -> Option<Vec<&'a str>> {
    value.get("models")?.get(engine)?.as_array().map(|list| list.iter().filter_map(Value::as_str).collect())
}

pub fn with_agent(value: &Value, engine: &str, on: bool, catalogue: &crate::design::agents::Agents) -> Value {
    let kept = agents_of(value);
    let agents: Vec<&str> = catalogue
        .ids()
        .iter()
        .map(|id| id.as_str())
        .filter(|&id| if id == engine { on } else { kept.as_ref().is_none_or(|kept| kept.contains(&id)) })
        .collect();
    if agents.is_empty() {
        return value.clone();
    }
    let mut next = value.as_object().cloned().unwrap_or_default();
    next.remove("agents");
    if agents.len() != catalogue.ids().len() {
        next.insert("agents".into(), json!(agents));
    }
    Value::Object(next)
}

pub fn with_no_models(value: &Value, engine: &str) -> Value {
    let mut next = value.clone();
    next["models"][engine] = json!([]);
    next
}

pub fn with_model(value: &Value, ModelChange { engine, shown, id, on }: ModelChange<'_>) -> Value {
    let mut models: Map<String, Value> = value.get("models").and_then(Value::as_object).cloned().unwrap_or_default();
    match id {
        None if on => {
            models.remove(engine);
        }
        None if !shown.is_empty() => {
            models.insert(engine.into(), json!(shown));
        }
        None => {}
        Some(id) => {
            let kept = models_of(value, engine);
            let list: Vec<&String> = shown
                .iter()
                .filter(
                    |item| {
                        if item.as_str() == id { on } else { kept.as_ref().is_none_or(|kept| kept.contains(&item.as_str())) }
                    },
                )
                .collect();
            if list.is_empty() {
                return value.clone();
            }
            models.insert(engine.into(), json!(list));
        }
    }
    let mut next = value.as_object().cloned().unwrap_or_default();
    next.remove("models");
    if !models.is_empty() {
        next.insert("models".into(), Value::Object(models));
    }
    Value::Object(next)
}
