use serde::Serialize;
use serde::de::DeserializeOwned;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

fn state_directory(read_env: impl Fn(&str) -> Option<OsString>) -> Option<PathBuf> {
    read_env("XDG_STATE_HOME")
        .map(PathBuf::from)
        .or_else(|| read_env("HOME").map(|home| PathBuf::from(home).join(".local/state")))
}

pub fn native_preferences_path(file_name: &str) -> Option<PathBuf> {
    state_directory(|name| std::env::var_os(name)).map(|directory| directory.join("codebun").join(file_name))
}

pub fn load_native_preferences<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

pub fn write_native_preferences(path: &Path, preferences: &impl Serialize) -> std::io::Result<()> {
    path.parent().map_or(Ok(()), std::fs::create_dir_all)?;
    std::fs::write(path, serde_json::to_string(preferences).unwrap_or_default())
}

pub fn workspace_state_directory() -> Option<PathBuf> {
    let nonempty_env = |name: &str| std::env::var_os(name).filter(|path| !path.is_empty());
    nonempty_env("CODEBUN_UI_STATE_DIR")
        .map(PathBuf::from)
        .or_else(|| state_directory(nonempty_env).map(|directory| directory.join("codebun/ui")))
}

pub fn ui_state_directory() -> PathBuf {
    workspace_state_directory().unwrap_or_else(|| std::env::temp_dir().join("codebun/ui"))
}

pub fn read_json<T: DeserializeOwned>(path: &Path) -> Option<T> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn read_unbounded_state_key<T: DeserializeOwned>(directory: &Path, key: &str) -> Option<T> {
    read_json(&directory.join(format!("{}.json", encode_state_key(key))))
}

pub fn encode_state_key(key: &str) -> String {
    let mut name = String::new();
    for byte in key.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-') {
            name.push(byte as char);
        } else {
            name.push_str(&format!("%{byte:02X}"));
        }
    }
    name
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    #[test]
    fn native_state_uses_xdg_before_home_and_accepts_an_empty_xdg_value() {
        for (xdg, home, expected) in [
            (Some("/state"), Some("/home/ana"), Some("/state")),
            (None, Some("/home/ana"), Some("/home/ana/.local/state")),
            (Some(""), Some("/home/ana"), Some("")),
            (None, None, None),
        ] {
            let read_env = |name: &str| match name {
                "XDG_STATE_HOME" => xdg.map(OsString::from),
                "HOME" => home.map(OsString::from),
                _ => None,
            };
            assert_eq!(state_directory(read_env), expected.map(PathBuf::from));
        }
    }

    #[test]
    fn preferences_keep_json_and_tolerate_missing_or_invalid_files() {
        let directory = std::env::temp_dir().join(format!("codebun-native-preferences-{}", std::process::id()));
        let preferences = directory.join("codebun/native-layout.json");
        assert_eq!(load_native_preferences::<Value>(&preferences), None);
        let sizes = json!({"sidebar": 260, "panel": 240});
        write_native_preferences(&preferences, &sizes).unwrap();
        assert_eq!(load_native_preferences::<Value>(&preferences), Some(sizes));
        std::fs::write(&preferences, "[invalid").unwrap();
        assert_eq!(load_native_preferences::<Value>(&preferences), None);

        let key = "codebun.files.tabs.w/1";
        assert_eq!(encode_state_key(key), "codebun.files.tabs.w%2F1");
        let tabs = json!({"groups": []});
        let stored_tabs = directory.join("codebun.files.tabs.w%2F1.json");
        std::fs::write(&stored_tabs, serde_json::to_vec(&tabs).unwrap()).unwrap();
        assert_eq!(read_unbounded_state_key(&directory, key), Some(tabs));
        std::fs::write(stored_tabs, [0xff]).unwrap();
        assert_eq!(read_unbounded_state_key::<Value>(&directory, key), None);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
