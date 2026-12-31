use std::io::{BufRead as _, BufReader};
use std::process::{Child, Command, Stdio};

use futures::StreamExt as _;
use gpui_kit::*;
use serde_json::{Map, Value, json};

use super::shortcuts::{PermissionKeypress, PermissionKeys, PermissionShortcut, SHORTCUT_EVENT};
use super::state::read_control_state;
use crate::host::model::Model;

pub const PANEL_FLAG: &str = "--computer-control-panel";
const MIRRORED_SNAPSHOT_KEYS: [&str; 5] = ["computerControl", "locale", "plugins", "themes", "iconPacks"];
const RELAYED_COMMANDS: [&str; 3] = ["computerControlSet", "computerControlAnswer", "computerControlNoticeShown"];

fn mirrored_snapshot(snapshot: &Value, is_main_window_active: bool) -> Value {
    let mut mirrored: Map<String, Value> =
        MIRRORED_SNAPSHOT_KEYS.iter().map(|key| ((*key).to_owned(), snapshot[*key].clone())).collect();
    mirrored.insert("mainWindowActive".into(), is_main_window_active.into());
    Value::Object(mirrored)
}

pub(super) fn shortcut_message(snapshot: &Value, shortcut: PermissionShortcut) -> Option<Value> {
    let control = &snapshot["computerControl"];
    if control["phase"] != "asking" { return None; }
    let permission_id = control["permission"]["id"].as_str()?.to_owned();
    let keypress = PermissionKeypress { permission_id, shortcut };
    Some(json!({ "event": SHORTCUT_EVENT, "payload": keypress }))
}

fn panel_command() -> std::io::Result<Command> {
    if cfg!(target_os = "linux") && std::env::var_os("DISPLAY").is_none_or(|display| display.is_empty()) {
        return Err(std::io::Error::other("the panel needs an X11 display"));
    }
    let mut command = Command::new(std::env::current_exe()?);
    command.arg(PANEL_FLAG).stdin(Stdio::piped()).stdout(Stdio::piped()).env_remove("WAYLAND_DISPLAY");
    Ok(command)
}

fn write_lines_in_background(mut input: impl std::io::Write + Send + 'static) -> std::io::Result<std::sync::mpsc::Sender<String>> {
    let (lines, pending) = std::sync::mpsc::channel::<String>();
    std::thread::Builder::new().name("control-panel-writer".into()).spawn(move || {
        for line in pending {
            if writeln!(input, "{line}").and_then(|_| input.flush()).is_err() {
                return;
            }
        }
    })?;
    Ok(lines)
}

fn read_lines_in_background(output: impl std::io::Read + Send + 'static) -> std::io::Result<futures::channel::mpsc::UnboundedReceiver<String>> {
    let (lines, received) = futures::channel::mpsc::unbounded();
    std::thread::Builder::new().name("control-panel-reader".into()).spawn(move || {
        for line in BufReader::new(output).lines() {
            let Ok(line) = line else { return };
            if lines.unbounded_send(line).is_err() {
                return;
            }
        }
    })?;
    Ok(received)
}

struct PanelProcess {
    child: Child,
    lines: std::sync::mpsc::Sender<String>,
    _relay: Task<()>,
}

impl Drop for PanelProcess {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl PanelProcess {
    fn spawn(model: Entity<Model>, cx: &mut App) -> std::io::Result<Self> {
        let mut child = panel_command()?.spawn()?;
        let (Some(input), Some(output)) = (child.stdin.take(), child.stdout.take()) else {
            return Err(std::io::Error::other("the panel process has no pipes"));
        };
        let lines = write_lines_in_background(input)?;
        let mut requests = read_lines_in_background(output)?;
        let replies = lines.clone();
        let _relay = cx.spawn(async move |cx| {
            while let Some(request) = requests.next().await {
                cx.update(|cx| answer_request(&request, &model, &replies, cx));
            }
            cx.update(|cx| stop_control(&model, "the computer control panel closed", cx));
        });
        Ok(Self { child, lines, _relay })
    }

    fn send(&self, message: Value) {
        let _ = self.lines.send(message.to_string());
    }
}

fn stop_control(model: &Entity<Model>, reason: impl std::fmt::Display, cx: &mut App) {
    eprintln!("codebun-ui: stopping computer control: {reason}");
    model.read(cx).call("computerControlSet", json!({ "action": "stop" }), cx).detach();
}

fn answer_request(request: &str, model: &Entity<Model>, replies: &std::sync::mpsc::Sender<String>, cx: &mut App) {
    let Ok(request) = serde_json::from_str::<Value>(request) else { return };
    let id = request["id"].clone();
    let command = request["command"].as_str().unwrap_or_default().to_owned();
    if command == "ready" {
        let model = model.read(cx);
        let snapshot = mirrored_snapshot(&model.store.snapshot, cx.active_window().is_some());
        let ready = json!({ "id": id, "result": { "snapshot": snapshot } });
        let _ = replies.send(ready.to_string());
        let _ = replies.send(json!({ "event": "themes", "payload": model.catalog }).to_string());
        return;
    }
    if !RELAYED_COMMANDS.contains(&command.as_str()) {
        let _ = replies.send(json!({ "id": id, "result": null }).to_string());
        return;
    }
    let outcome = model.read(cx).call(&command, request["input"].clone(), cx);
    let replies = replies.clone();
    cx.spawn(async move |_| {
        let reply = match outcome.await {
            Ok(result) => json!({ "id": id, "result": result }),
            Err(error) => json!({ "id": id, "error": error }),
        };
        let _ = replies.send(reply.to_string());
    })
    .detach();
}

#[derive(Default)]
pub struct ControlPanelProcess {
    process: Option<PanelProcess>,
    mirrored: Value,
    keys: PermissionKeys,
}

impl ControlPanelProcess {
    pub(crate) fn release_shortcut(&mut self, key: &str) {
        self.keys.release(key);
    }

    pub(crate) fn forward_shortcut(&mut self, keystroke: &Keystroke, is_available: impl FnOnce() -> bool) -> bool {
        self.keys.press(keystroke, |shortcut| {
            let Some(panel) = &self.process else { return false };
            if !is_available() { return false; }
            let Some(message) = shortcut_message(&self.mirrored, shortcut) else { return false };
            panel.send(message);
            true
        })
    }

    pub(crate) fn follow_focus(&mut self, is_active: bool) {
        let Some(panel) = &self.process else { return };
        if self.mirrored["mainWindowActive"] != is_active {
            self.mirrored["mainWindowActive"] = is_active.into();
            panel.send(json!({ "event": "snapshot", "payload": self.mirrored }));
        }
    }

    pub fn follow(&mut self, model: &Entity<Model>, is_main_window_active: bool, cx: &mut App) {
        let store = &model.read(cx).store;
        if read_control_state(&store.snapshot, store.locale()).is_none() {
            self.process = None;
            self.mirrored = Value::Null;
            return;
        }
        let mirrored = mirrored_snapshot(&store.snapshot, is_main_window_active);
        if mirrored == self.mirrored {
            return;
        }
        if let Some(process) = &self.process {
            process.send(json!({ "event": "snapshot", "payload": mirrored }));
        } else {
            match PanelProcess::spawn(model.clone(), cx) {
                Ok(process) => self.process = Some(process),
                Err(error) => stop_control(model, error, cx),
            }
        }
        self.mirrored = mirrored;
    }
}

#[cfg(test)]
mod tests {
    use super::mirrored_snapshot;
    use serde_json::json;

    #[test]
    fn the_panel_receives_only_what_it_draws() {
        let snapshot = json!({"computerControl": {"phase": "active"}, "locale": "pt", "tasks": [1]});
        let mirrored = mirrored_snapshot(&snapshot, false);
        assert_eq!(mirrored["mainWindowActive"], false);
        assert_eq!(mirrored["computerControl"]["phase"], "active");
        assert_eq!(mirrored.get("tasks"), None);
    }
}
