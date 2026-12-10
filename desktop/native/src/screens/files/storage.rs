use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::path::PathBuf;

use crate::host::local_state::{encode_state_key, read_json, ui_state_directory};

#[derive(Clone, Debug)]
pub struct Storage {
    dir: PathBuf,
}

impl Default for Storage {
    fn default() -> Self {
        if cfg!(test) {
            return Self { dir: std::env::temp_dir().join(format!("codebun-ui-test-{}", std::process::id())) };
        }
        let dir = ui_state_directory();
        Self { dir }
    }
}

fn file_name(key: &str) -> String {
    let mut name = encode_state_key(key);
    if name.len() > MAX_FILE_NAME_BYTES {
        let hash = key.bytes().fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3));
        name.truncate(MAX_FILE_NAME_BYTES - 18);
        name = format!("{name}~{hash:016x}");
    }
    name + ".json"
}

const MAX_FILE_NAME_BYTES: usize = 238;

impl Storage {
    #[cfg(test)]
    pub fn at(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub fn get(&self, key: &str) -> Value {
        read_json(&self.dir.join(file_name(key))).unwrap_or(Value::Null)
    }

    pub fn get_with_legacy_key(&self, key: &str, legacy_key: &str) -> Value {
        let path = self.dir.join(file_name(key));
        match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let legacy_value = self.get(legacy_key);
                if legacy_value.is_null() {
                    return legacy_value;
                }
                let legacy_path = self.dir.join(file_name(legacy_key));
                match std::fs::hard_link(legacy_path, path) {
                    Ok(()) => self.get(key),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => self.get(key),
                    Err(_) => legacy_value,
                }
            }
            Err(_) => Value::Null,
        }
    }

    pub fn set(&self, key: &str, json: &Value) -> std::io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let path = self.dir.join(file_name(key));
        let temporary = path.with_extension(format!("json.{}.tmp", std::process::id()));
        std::fs::write(&temporary, serde_json::to_vec(json)?)?;
        std::fs::rename(temporary, path)
    }

    pub fn remove(&self, key: &str) -> std::io::Result<()> {
        match std::fs::remove_file(self.dir.join(file_name(key))) {
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    pub fn set_best_effort(&self, key: &str, json: &Value) {
        if let Err(error) = self.set(key, json) {
            eprintln!("codebun-ui: could not store {key}: {error}");
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Base {
    pub text: String,
    pub mtime_ms: f64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Draft {
    pub schema: u8,
    pub path: String,
    pub text: String,
    pub base: Base,
    pub updated_at: f64,
}

pub const MAX_DRAFT_CHARACTERS: usize = 1024 * 1024;

fn draft_key(path: &str) -> String {
    format!("codebun.files.draft.v1:{path}")
}

impl Draft {
    pub fn new(path: &str, text: String, base: Base) -> Self {
        let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0., |at| at.as_millis() as f64);
        Self { schema: 1, path: path.to_owned(), text, base, updated_at: now }
    }

    pub fn changed(&self, disk: &Base) -> bool {
        self.base.mtime_ms != disk.mtime_ms || self.base.text != disk.text
    }
}

impl Storage {
    pub fn read_draft(&self, path: &str) -> Option<Draft> {
        serde_json::from_value::<Draft>(self.get(&draft_key(path)))
            .ok()
            .filter(|draft| draft.schema == 1 && draft.path == path)
    }

    pub fn write_draft(&self, draft: &Draft) -> Result<(), String> {
        if draft.text == draft.base.text {
            return self.discard_draft(&draft.path);
        }
        if draft.text.chars().count() + draft.base.text.chars().count() > MAX_DRAFT_CHARACTERS {
            return Err("Draft too large".into());
        }
        let draft_json = serde_json::to_value(draft).map_err(|error| error.to_string())?;
        self.set(&draft_key(&draft.path), &draft_json).map_err(|error| error.to_string())
    }

    pub fn discard_draft(&self, path: &str) -> Result<(), String> {
        self.remove(&draft_key(path)).map_err(|error| error.to_string())
    }

    pub fn move_draft(&self, from: &str, to: &str) -> Result<(), String> {
        if from == to {
            return Ok(());
        }
        let Some(draft) = self.read_draft(from) else { return Ok(()) };
        match self.read_draft(to) {
            Some(destination_draft) if destination_draft.text != draft.text => return Err("Destination has a draft".into()),
            Some(_) => {}
            None => self.write_draft(&Draft { path: to.to_owned(), ..draft })?,
        }
        self.discard_draft(from)
    }
}

#[cfg(test)]
mod tests {
    use super::{Base, Draft, MAX_DRAFT_CHARACTERS, Storage, file_name};
    use serde_json::json;

    fn temporary_storage(name: &str) -> Storage {
        let dir = std::env::temp_dir().join(format!("codebun-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        Storage::at(dir)
    }

    #[test]
    fn values_round_trip_by_key() {
        let storage = temporary_storage("values");
        assert_eq!(storage.get("codebun.files"), json!(null));
        storage.set("codebun.files.tabs.ws/1", &json!({"tabs": ["/a"]})).unwrap();
        assert_eq!(storage.get("codebun.files.tabs.ws/1"), json!({"tabs": ["/a"]}));
        assert_eq!(file_name("a/b c"), "a%2Fb%20c.json");
        let long_draft_key = format!("codebun.files.draft.v1:/home/{}/ação.ts", "pasta/".repeat(40));
        let ascii_draft_key = long_draft_key.replace("ação", "acao");
        assert!(file_name(&long_draft_key).len() + ".4194304.tmp".len() <= 255 && file_name(&long_draft_key) != file_name(&ascii_draft_key));
        storage.set(&long_draft_key, &json!("draft")).unwrap();
        assert_eq!(storage.get(&long_draft_key), json!("draft"));
        assert_eq!(storage.get(&ascii_draft_key), json!(null));
        storage.remove("codebun.files.tabs.ws/1").unwrap();
        storage.remove("never").unwrap();
        assert_eq!(storage.get("codebun.files.tabs.ws/1"), json!(null));
    }

    #[test]
    fn renamed_width_and_height_preferences_keep_legacy_values_and_prefer_the_new_key() {
        let storage = temporary_storage("renamed-preferences");
        for (legacy_key, key, value) in [
            ("codebun.files", "codebun.files.explorer-width", json!({"width": 280})),
            ("codebun.sessions.workspaces", "codebun.sessions.workspaces-height", json!({"height": 145})),
        ] {
            storage.set(legacy_key, &value).unwrap();
            assert_eq!(storage.get_with_legacy_key(key, legacy_key), value);
            assert_eq!(storage.get(key), value);
            storage.set(key, &json!({"new": true})).unwrap();
            assert_eq!(storage.get_with_legacy_key(key, legacy_key), json!({"new": true}));
            assert_eq!(storage.get(legacy_key), value);
        }
    }

    #[test]
    fn drafts_are_kept_moved_and_refused_when_too_large() {
        let storage = temporary_storage("drafts");
        let base = Base { text: "a".into(), mtime_ms: 1. };
        let draft = Draft::new("/r/x", "ab".into(), base.clone());
        storage.write_draft(&draft).unwrap();
        assert_eq!(storage.read_draft("/r/x"), Some(draft.clone()));
        assert!(!draft.changed(&base));
        assert!(draft.changed(&Base { text: "a".into(), mtime_ms: 2. }));
        storage.write_draft(&Draft::new("/r/x", "a".into(), base.clone())).unwrap();
        assert_eq!(storage.read_draft("/r/x"), None);
        storage.write_draft(&draft).unwrap();
        storage.move_draft("/r/x", "/r/y").unwrap();
        assert_eq!(storage.read_draft("/r/x"), None);
        assert_eq!(storage.read_draft("/r/y").unwrap().path, "/r/y");
        storage.write_draft(&Draft::new("/r/x", "other".into(), base.clone())).unwrap();
        assert!(storage.move_draft("/r/x", "/r/y").is_err());
        let oversized_draft = Draft::new("/r/z", "x".repeat(MAX_DRAFT_CHARACTERS), base);
        assert!(storage.write_draft(&oversized_draft).is_err());
    }
}
