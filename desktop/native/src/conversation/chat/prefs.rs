use std::collections::BTreeMap;
use std::path::PathBuf;

use gpui_kit::{App, BorrowAppContext as _, Global};
use serde::{Deserialize, Serialize};

use crate::host::local_state::{load_native_preferences, native_preferences_path, write_native_preferences};

const CHAT_PREFERENCES: &str = "native-chat.json";

#[derive(Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Prefs {
    pub reasoning: bool,
    pins: BTreeMap<String, Vec<i64>>,
}

impl Global for Prefs {}

impl Prefs {
    pub fn pins(&self, conversation: &str) -> &[i64] {
        self.pins.get(conversation).map_or(&[], Vec::as_slice)
    }

    pub fn toggle_pin(&mut self, conversation: &str, id: i64) {
        let pins = self.pins.entry(conversation.to_owned()).or_default();
        match pins.iter().position(|pin| *pin == id) {
            Some(at) => drop(pins.remove(at)),
            None => pins.push(id),
        }
        if pins.is_empty() {
            self.pins.remove(conversation);
        }
    }

    fn store(&self) {
        if cfg!(test) {
            return;
        }
        let Some(path) = path() else { return };
        if let Err(error) = write_native_preferences(&path, self) {
            eprintln!("codebun-ui: chat preferences not kept: {error}");
        }
    }
}

pub fn path() -> Option<PathBuf> {
    native_preferences_path(CHAT_PREFERENCES)
}

pub fn init(cx: &mut App) {
    if !cx.has_global::<Prefs>() {
        let stored = path().filter(|_| !cfg!(test)).and_then(|path| load_native_preferences(&path));
        cx.set_global::<Prefs>(stored.unwrap_or_default());
    }
}

pub fn change(cx: &mut App, apply: impl FnOnce(&mut Prefs)) {
    init(cx);
    cx.update_global::<Prefs, _>(|prefs, _| {
        apply(prefs);
        prefs.store();
    });
}

pub fn reasoning(cx: &App) -> bool {
    cx.try_global::<Prefs>().is_some_and(|prefs| prefs.reasoning)
}

pub fn pinned(conversation: &str, id: i64, cx: &App) -> bool {
    cx.try_global::<Prefs>().is_some_and(|prefs| prefs.pins(conversation).contains(&id))
}

#[cfg(test)]
mod tests {
    use super::Prefs;

    #[test]
    fn legacy_display_preferences_preserve_reasoning_and_pins() {
        let prefs: Prefs = serde_json::from_str(r#"{"compact":true,"reasoning":true,"pins":{"a":[2]}}"#).unwrap();
        let stored = serde_json::to_value(&prefs).unwrap();
        assert!(stored.get("compact").is_none());
        let restored: Prefs = serde_json::from_value(stored).unwrap();
        assert!(restored.reasoning);
        assert_eq!(restored.pins("a"), &[2]);
    }

    #[test]
    fn a_pin_toggles_in_its_conversation() {
        let mut prefs = Prefs::default();
        prefs.toggle_pin("a", 1);
        prefs.toggle_pin("a", 2);
        prefs.toggle_pin("a", 1);
        assert_eq!((prefs.pins("a"), prefs.pins("b")), (&[2][..], &[][..]));
        prefs.toggle_pin("a", 2);
        assert!(prefs.pins("a").is_empty());
    }
}
