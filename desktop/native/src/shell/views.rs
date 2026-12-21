use gpui_kit::SharedString;
use serde_json::Value;
use crate::design::i18n::pick;

#[derive(Clone, Debug, PartialEq)]
pub(crate) struct ViewItem {
    pub id: SharedString,
    pub icon: SharedString,
    pub label: SharedString,
    pub shortcut: Option<SharedString>,
    pub keywords: SharedString,
    pub settings: bool,
    is_hidden_from_tab_bar: bool,
}

pub(crate) fn is_feature_on(snapshot: &Value, id: &str, requires_enabled_flag: bool) -> bool {
    snapshot["features"][id].as_bool().unwrap_or(!requires_enabled_flag)
}

pub(crate) fn feature_manifests(snapshot: &Value) -> impl Iterator<Item = (&str, &Value)> {
    snapshot["featureManifests"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|manifest| Some((manifest["id"].as_str()?, manifest)))
}

pub(crate) fn localized_feature_text<'a>(text: &'a Value, locale: &str) -> Option<&'a str> {
    text[locale].as_str().or_else(|| text["en"].as_str())
}

fn feature_view(id: &str, manifest: &Value, locale: &str) -> Option<ViewItem> {
    let view = manifest["view"].as_object()?;
    Some(ViewItem {
        id: id.into(),
        icon: manifest["icon"].as_str()?.into(),
        label: localized_feature_text(&manifest["name"], locale)?.into(),
        shortcut: view.get("shortcut").and_then(Value::as_str).map(Into::into),
        keywords: view.get("keywords").and_then(Value::as_str).unwrap_or_default().into(),
        settings: view.get("group").and_then(Value::as_str) == Some("settings"),
        is_hidden_from_tab_bar: view.get("isHiddenFromTabBar") == Some(&Value::Bool(true)),
    })
}

pub(crate) fn all_views(snapshot: &Value, locale: &str, is_registered: impl Fn(&str) -> bool) -> Vec<ViewItem> {
    let item = |id: &'static str, icon: &'static str, label_pt, label_en, shortcut: Option<&'static str>, keywords: &'static str| ViewItem {
        id: id.into(),
        icon: icon.into(),
        label: pick(locale, label_pt, label_en).into(),
        shortcut: shortcut.map(Into::into),
        keywords: keywords.into(),
        settings: false,
        is_hidden_from_tab_bar: false,
    };
    let mut views = vec![
        item("agent", "MessageSquareText", "Agente", "Agent", Some("F7"), ""),
        item("sessions", "History", "Sessões", "Sessions", Some("F3"), ""),
        item("files", "Files", "Arquivos", "Files", Some("F8"), "files arquivos explorer"),
        item("orchestrator", "Orchestrator", "Orquestrador", "Orchestrator", None, "configuração agentes settings routing nodes execução execution ambientes environments virtual remote remoto ssh"),
        ViewItem {
            settings: true,
            ..item("plugins", "LayoutGrid", "Extensões", "Extensions", Some("Ctrl Shift X"), "lightpanda panda codegraph indexação mcp skills extensions extensões")
        },
        ViewItem { settings: true, ..item("usage", "Gauge", "Uso", "Usage", Some("F6"), "") },
    ];
    let mut feature_views: Vec<_> = feature_manifests(snapshot)
        .filter(|(id, manifest)| is_registered(id) && is_feature_on(snapshot, id, manifest["requiresEnabledFlag"] == true))
        .filter_map(|(id, manifest)| {
            let order = manifest["view"]["order"].as_i64().unwrap_or(i64::MAX);
            Some((order, feature_view(id, manifest, locale)?))
        })
        .collect();
    feature_views.sort_by_key(|(order, _)| *order);
    views.extend(feature_views.into_iter().map(|(_, view)| view));
    views.push(item("settings", "Settings", "Configurações", "Settings", Some("Ctrl ,"), ""));
    views
}

pub(super) fn tab_items(views: &[ViewItem], locale: &str) -> Vec<ViewItem> {
    views.iter()
        .filter(|view| !view.settings && !view.is_hidden_from_tab_bar && !matches!(view.id.as_str(), "sessions" | "orchestrator" | "usage" | "settings"))
        .cloned()
        .map(|view| match view.id.as_str() {
            "agent" => ViewItem { label: pick(locale, "Sessões", "Sessions").into(), icon: "MessagesSquare".into(), ..view },
            "files" => ViewItem { label: "Editor".into(), icon: "Code2".into(), ..view },
            _ => view,
        })
        .collect()
}

pub(super) fn gear_items(views: &[ViewItem]) -> Vec<ViewItem> {
    let mut items: Vec<ViewItem> =
        views.iter().filter(|view| view.settings || view.id == "settings").cloned().collect();
    items.sort_by_key(|view| view.id != "settings");
    items
}

pub(super) fn menu_views(views: &[ViewItem]) -> Vec<ViewItem> {
    views.iter().filter(|view| !view.settings && view.id != "settings").cloned().collect()
}

#[cfg(test)]
pub(crate) fn feature_flag_cases() -> [(Value, bool, bool); 4] {
    use serde_json::json;

    [
        (json!({ "flag": true }), true, true),
        (json!({ "flag": false }), false, false),
        (json!({}), true, false),
        (json!({ "flag": "true" }), true, false),
    ]
}
