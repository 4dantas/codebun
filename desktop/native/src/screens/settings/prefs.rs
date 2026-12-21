use std::path::{Path, PathBuf};

use gpui_kit::*;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::host::local_state::write_native_preferences;
use crate::host::model::Model;
use crate::design::theme::{AppearancePreferences, Style};

pub(crate) const UI_SIZE_RANGE: (f64, f64, f64) = (11., 18., 1.);
pub(crate) const CODE_SIZE_RANGE: (f64, f64, f64) = (10., 20., 1.);
const DEFAULT_UI_SIZE: f64 = 13.;
const DEFAULT_CODE_SIZE: f64 = 12.;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub(crate) struct Prefs {
    pub ui_font: String,
    pub ui_custom_font_family: String,
    pub code_font: String,
    pub code_custom_font_family: String,
    pub ui_size: f64,
    pub code_size: f64,
    pub style: String,
    pub reduce_motion: bool,
    pub shows_prompt_suggestions: bool,
}

impl Default for Prefs {
    fn default() -> Self {
        Self {
            ui_font: "brand".into(),
            ui_custom_font_family: String::new(),
            code_font: "brand".into(),
            code_custom_font_family: String::new(),
            ui_size: DEFAULT_UI_SIZE,
            code_size: DEFAULT_CODE_SIZE,
            style: "default".into(),
            reduce_motion: false,
            shows_prompt_suggestions: true,
        }
    }
}

fn chosen_font_family(font_choice: &str, custom_family: &str, system_family: &str) -> Option<SharedString> {
    match font_choice {
        "system" => Some(system_family.to_owned().into()),
        "custom" => {
            let truncated_family_list = custom_family.chars().take(200).collect::<String>();
            let sanitized_family = truncated_family_list
                .split(',')
                .next()
                .unwrap_or_default()
                .replace(['"', '\'', '\\', ';', '{', '}', '<', '>'], "");
            let font_family = sanitized_family.trim();
            (!font_family.is_empty()).then(|| font_family.to_owned().into())
        }
        _ => None,
    }
}

fn clamp_font_size(size: f64, (minimum, maximum, _): (f64, f64, f64), default_size: f64) -> f64 {
    if size.is_finite() { size.round().clamp(minimum, maximum) } else { default_size }
}

impl Prefs {
    fn decode_stored_json(text: &str) -> (Self, Option<Value>) {
        let Ok(mut appearance) = serde_json::from_str::<Value>(text) else {
            return (Self::default(), None);
        };
        let mut migrated = false;
        if let Some(fields) = appearance.as_object_mut() {
            for (legacy, canonical) in [
                ("uiCustom", "uiCustomFontFamily"),
                ("codeCustom", "codeCustomFontFamily"),
            ] {
                if !fields.contains_key(canonical) {
                    if let Some(value) = fields.remove(legacy) {
                        fields.insert(canonical.into(), value);
                        migrated = true;
                    }
                }
            }
        }
        let mut prefs = Self::deserialize(&appearance).unwrap_or_default();
        prefs.ui_size = clamp_font_size(prefs.ui_size, UI_SIZE_RANGE, DEFAULT_UI_SIZE);
        prefs.code_size = clamp_font_size(prefs.code_size, CODE_SIZE_RANGE, DEFAULT_CODE_SIZE);
        (prefs, migrated.then_some(appearance))
    }

    pub fn appearance_preferences(&self) -> AppearancePreferences {
        AppearancePreferences {
            sans: chosen_font_family(&self.ui_font, &self.ui_custom_font_family, ".SystemUIFont"),
            mono: chosen_font_family(&self.code_font, &self.code_custom_font_family, "DejaVu Sans Mono"),
            ui_scale: self.ui_size as f32 / DEFAULT_UI_SIZE as f32,
            code_size: (self.code_size != DEFAULT_CODE_SIZE).then_some(self.code_size as f32),
            style: match self.style.as_str() {
                "brutal" => Style::Brutal,
                "glass" => Style::Glass,
                _ => Style::Default,
            },
            reduce_motion: self.reduce_motion,
            shows_prompt_suggestions: self.shows_prompt_suggestions,
        }
    }

    fn preferences_path() -> Option<PathBuf> {
        let config_directory = std::env::var_os("XDG_CONFIG_HOME")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))?;
        Some(config_directory.join("codebun/native-appearance.json"))
    }

    pub fn load() -> Self {
        Self::preferences_path().map_or_else(Self::default, |path| Self::load_at(&path))
    }

    fn load_at(path: &Path) -> Self {
        let Ok(text) = std::fs::read_to_string(path) else { return Self::default() };
        let (prefs, migrated_appearance) = Self::decode_stored_json(&text);
        if let Some(appearance) = migrated_appearance {
            Self::save_json(path, &appearance, Some(&text));
        }
        prefs
    }

    pub fn save(&self) {
        let Some(path) = Self::preferences_path() else { return };
        self.save_at(&path);
    }

    fn save_at(&self, path: &Path) {
        Self::save_json(path, self, None);
    }

    fn save_json(path: &Path, value: &impl Serialize, previous_json: Option<&str>) {
        if let Err(error) = write_appearance_atomically(path, value, previous_json) {
            eprintln!("codebun-ui: could not save {}: {error}", path.display());
        }
    }
}

fn write_appearance_atomically(path: &Path, value: &impl Serialize, previous_json: Option<&str>) -> std::io::Result<()> {
    let path = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
    if let Some(directory) = path.parent() {
        std::fs::create_dir_all(directory)?;
    }
    let preferences_lock = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(path.with_extension("json.lock"))?;
    preferences_lock.lock()?;
    if let Some(previous_json) = previous_json {
        if std::fs::read_to_string(&path)? != previous_json {
            return Ok(());
        }
    }
    let mut file_name = path.file_name().unwrap_or_default().to_owned();
    file_name.push(format!(".{}.tmp", std::process::id()));
    let temporary = path.with_file_name(file_name);
    let appearance = serde_json::to_value(value)?;
    let appearance = if previous_json.is_none() {
        merge_saved_appearance(&path, appearance)
    } else {
        appearance
    };
    let bytes = serde_json::to_vec_pretty(&appearance)?;
    let written = std::fs::write(&temporary, bytes).and_then(|()| {
        if let Ok(metadata) = std::fs::metadata(&path) {
            std::fs::set_permissions(&temporary, metadata.permissions())?;
        }
        std::fs::rename(&temporary, &path)
    });
    if written.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    written
}

fn merge_saved_appearance(path: &Path, mut appearance: Value) -> Value {
    let saved = std::fs::read_to_string(path).ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok());
    if let (Some(Value::Object(saved)), Some(fields)) = (saved, appearance.as_object_mut()) {
        for (key, field) in saved {
            fields.entry(key).or_insert(field);
        }
    }
    appearance
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum ZoomStep {
    In,
    Out,
    Reset,
}

impl Prefs {
    fn zoomed(mut self, step: ZoomStep) -> Self {
        let (ui_delta, code_delta) = match step {
            ZoomStep::In => (UI_SIZE_RANGE.2, CODE_SIZE_RANGE.2),
            ZoomStep::Out => (-UI_SIZE_RANGE.2, -CODE_SIZE_RANGE.2),
            ZoomStep::Reset => (DEFAULT_UI_SIZE - self.ui_size, DEFAULT_CODE_SIZE - self.code_size),
        };
        self.ui_size = clamp_font_size(self.ui_size + ui_delta, UI_SIZE_RANGE, DEFAULT_UI_SIZE);
        self.code_size = clamp_font_size(self.code_size + code_delta, CODE_SIZE_RANGE, DEFAULT_CODE_SIZE);
        self
    }
}

pub(crate) fn zoom(model: &Entity<Model>, step: ZoomStep, cx: &mut App) {
    let before = Prefs::load();
    let prefs = before.clone().zoomed(step);
    if prefs == before {
        return;
    }
    prefs.save();
    model.update(cx, |model, cx| model.set_appearance(prefs.appearance_preferences(), cx));
}

const LEGACY_REASONING_KEY: &str = "showReasoning";
const CHAT_REASONING_KEY: &str = "reasoning";

fn adopt_legacy_reasoning(appearance_path: &Path, chat_path: &Path) -> std::io::Result<()> {
    let Ok(text) = std::fs::read_to_string(appearance_path) else { return Ok(()) };
    let Ok(mut appearance) = serde_json::from_str::<Value>(&text) else { return Ok(()) };
    let Some(legacy) = appearance.as_object_mut().and_then(|fields| fields.remove(LEGACY_REASONING_KEY)) else {
        return Ok(());
    };
    keep_as_chat_reasoning(chat_path, legacy == Value::Bool(true))?;
    Prefs::save_json(appearance_path, &appearance, Some(&text));
    Ok(())
}

fn keep_as_chat_reasoning(chat_path: &Path, legacy: bool) -> std::io::Result<()> {
    let mut chat = match std::fs::read_to_string(chat_path) {
        Ok(text) => serde_json::from_str::<Map<String, Value>>(&text)?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Map::new(),
        Err(error) => return Err(error),
    };
    if chat.contains_key(CHAT_REASONING_KEY) {
        return Ok(());
    }
    chat.insert(CHAT_REASONING_KEY.into(), Value::Bool(legacy));
    write_native_preferences(chat_path, &chat)
}

pub fn restore(model: &Entity<Model>, cx: &mut App) {
    if let Some((appearance, chat)) = Prefs::preferences_path().zip(crate::conversation::chat::prefs::path())
        && let Err(error) = adopt_legacy_reasoning(&appearance, &chat)
    {
        eprintln!("codebun-ui: old reasoning preference not moved: {error}");
    }
    crate::conversation::chat::prefs::init(cx);
    restore_preferences(Prefs::load(), model, cx);
}

fn restore_preferences(prefs: Prefs, model: &Entity<Model>, cx: &mut App) {
    model.update(cx, |model, cx| model.set_appearance(prefs.appearance_preferences(), cx));
}

#[cfg(test)]
mod tests {
    use super::Prefs;
    use serde_json::{Value, json};

    #[test]
    fn restoring_legacy_appearance_does_not_send_a_notifications_command() {
        use crate::design::theme::Theme;
        use crate::host::{bridge::Bridge, model::Model};
        use gpui_kit::{AppContext as _, platform};

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("native-appearance.json");
        std::fs::write(&path, r#"{"notifications":false,"reduceMotion":true}"#).unwrap();
        let mut prefs = Prefs::load_at(&path);
        prefs.shows_prompt_suggestions = false;
        prefs.save_at(&path);
        let stored: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(stored["notifications"], false);
        assert_eq!(stored["showsPromptSuggestions"], false);
        let (bridge, requests) = Bridge::record_requests();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            super::restore_preferences(prefs, &model, cx);
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
        let commands: Vec<_> = requests.try_iter().map(|line| serde_json::from_str::<Value>(&line).unwrap()).collect();
        assert!(commands.iter().all(|request| request["command"] != "setNotificationsEnabled"), "{commands:?}");
    }

    #[test]
    fn the_old_reasoning_switch_moves_to_the_chat_preferences_only_when_they_say_nothing() {
        let directory = tempfile::tempdir().unwrap();
        let appearance = directory.path().join("native-appearance.json");
        let chat = directory.path().join("native-chat.json");
        let stored = |path| serde_json::from_str::<Value>(&std::fs::read_to_string(path).unwrap()).unwrap();
        for (chat_before, chat_after) in [
            (r#"{"pins":{"a":[2]}}"#, json!({"pins":{"a":[2]},"reasoning":true})),
            (r#"{"reasoning":false}"#, json!({"reasoning":false})),
        ] {
            std::fs::write(&appearance, r#"{"showReasoning":true,"reduceMotion":true}"#).unwrap();
            std::fs::write(&chat, chat_before).unwrap();
            super::adopt_legacy_reasoning(&appearance, &chat).unwrap();
            assert_eq!(stored(&chat), chat_after);
            assert_eq!(stored(&appearance), json!({"reduceMotion":true}));
        }
    }

    #[test]
    fn the_old_reasoning_switch_stays_when_the_chat_preferences_cannot_be_written() {
        let directory = tempfile::tempdir().unwrap();
        let appearance = directory.path().join("native-appearance.json");
        std::fs::write(&appearance, r#"{"showReasoning":true}"#).unwrap();
        assert!(super::adopt_legacy_reasoning(&appearance, directory.path()).is_err());
        let unreadable = directory.path().join("native-chat.json");
        std::fs::write(&unreadable, "{\"pins\":").unwrap();
        assert!(super::adopt_legacy_reasoning(&appearance, &unreadable).is_err());
        assert_eq!(std::fs::read_to_string(&unreadable).unwrap(), "{\"pins\":");
        assert_eq!(std::fs::read_to_string(&appearance).unwrap(), r#"{"showReasoning":true}"#);
    }

    #[test]
    fn zoom_steps_both_sizes_within_range_and_reset_restores_defaults() {
        use super::ZoomStep;
        let zoomed_in = Prefs::default().zoomed(ZoomStep::In);
        assert_eq!((zoomed_in.ui_size, zoomed_in.code_size), (14., 13.));
        let at_minimum = Prefs { ui_size: 11., code_size: 10., ..Prefs::default() }.zoomed(ZoomStep::Out);
        assert_eq!((at_minimum.ui_size, at_minimum.code_size), (11., 10.));
        let reset = Prefs { ui_size: 17., code_size: 19., ..Prefs::default() }.zoomed(ZoomStep::Reset);
        assert_eq!((reset.ui_size, reset.code_size), (13., 12.));
    }

    #[test]
    fn stored_preferences_clamp_font_sizes_and_sanitize_custom_families() {
        assert_eq!(Prefs::decode_stored_json("not json").0, Prefs::default());
        let (prefs, _) = Prefs::decode_stored_json(r#"{"uiSize":40,"codeSize":1,"uiFont":"custom","uiCustomFontFamily":"  \"Inter\"; , Arial"}"#);
        assert_eq!((prefs.ui_size, prefs.code_size), (18., 10.));
        assert_eq!(prefs.appearance_preferences().sans.as_deref(), Some("Inter"));
        assert_eq!(Prefs::decode_stored_json(r#"{"codeFont":"custom"}"#).0.appearance_preferences().mono, None);
        assert_eq!(Prefs::default().appearance_preferences().code_size, None);
        assert!(Prefs::decode_stored_json(r#"{"uiSize":13}"#).0.appearance_preferences().shows_prompt_suggestions);
        assert!(!Prefs::decode_stored_json(r#"{"showsPromptSuggestions":false}"#).0.appearance_preferences().shows_prompt_suggestions);
    }

    #[test]
    fn loading_legacy_appearance_rewrites_font_families_and_preserves_other_settings() {
        let directory = std::env::temp_dir().join(format!("codebun-appearance-migration-{}", std::process::id()));
        std::fs::create_dir_all(&directory).unwrap();
        let path = directory.join("native-appearance.json");
        std::fs::write(&path, r#"{"uiFont":"custom","codeFont":"custom","uiCustom":"Inter","codeCustom":"Iosevka","unknown":{"keep":true}}"#).unwrap();
        let prefs = Prefs::load_at(&path);
        assert_eq!(prefs.appearance_preferences().sans.as_deref(), Some("Inter"));
        assert_eq!(prefs.appearance_preferences().mono.as_deref(), Some("Iosevka"));
        let rewritten = std::fs::read_to_string(&path).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&rewritten).unwrap(), json!({
            "uiFont": "custom", "codeFont": "custom",
            "uiCustomFontFamily": "Inter", "codeCustomFontFamily": "Iosevka",
            "unknown": {"keep": true}
        }));
        assert_eq!(Prefs::load_at(&path), prefs);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), rewritten);

        std::fs::write(&path, r#"{"uiCustom":"Inter","uiCustomFontFamily":"Atkinson","codeCustom":"Iosevka"}"#).unwrap();
        let prefs = Prefs::load_at(&path);
        assert_eq!(prefs.ui_custom_font_family, "Atkinson");
        let rewritten: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(rewritten["uiCustom"], "Inter");
        assert_eq!(rewritten["codeCustomFontFamily"], "Iosevka");
        super::write_appearance_atomically(&path, &json!({"stale":true}), Some("{}")).unwrap();
        assert_eq!(serde_json::from_str::<Value>(&std::fs::read_to_string(&path).unwrap()).unwrap(), rewritten);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
