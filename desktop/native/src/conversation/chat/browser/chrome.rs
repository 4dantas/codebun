use std::io::{BufRead as _, BufReader, PipeReader, PipeWriter, Write as _};
use std::os::fd::AsRawFd as _;
use std::os::unix::process::CommandExt as _;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::time::{Duration, Instant};

use base64::Engine as _;
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use gpui_kit::RenderImage;
use serde_json::{Value, json};

const CHROME_NAMES: [&str; 7] =
    ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "brave-browser", "microsoft-edge-stable", "vivaldi-stable"];
const COMMAND_PIPE_DESCRIPTOR: i32 = 3;
const REPLY_PIPE_DESCRIPTOR: i32 = 4;
const FIRST_FREE_DESCRIPTOR: i32 = 10;
const MESSAGE_END: u8 = 0;
const QUEUED_COMMAND_LIMIT: usize = 1024;
const EXIT_GRACE: Duration = Duration::from_secs(3);
const EXIT_POLL: Duration = Duration::from_millis(100);

static CLAIMED_PROFILES: Mutex<BTreeSet<usize>> = Mutex::new(BTreeSet::new());

pub enum ChromeMessage {
    Reply { id: u64, result: Value, error: Option<String> },
    Event { method: String, params: Value },
    Frame { image: Option<Arc<RenderImage>>, number: Value },
    Closed,
}

pub struct Chrome {
    child: Option<Child>,
    profile_slot: usize,
    commands: SyncSender<Vec<u8>>,
    next_id: u64,
}

fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .flat_map(|directory| names.iter().map(move |name| directory.join(name)))
        .find(|candidate| candidate.is_file())
}

fn profile_directory(profile_slot: usize) -> Option<PathBuf> {
    let cache = std::env::var_os("XDG_CACHE_HOME")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".cache")))?;
    let name = match profile_slot {
        0 => "browser".to_owned(),
        slot => format!("browser-{slot}"),
    };
    Some(cache.join("codebun").join(name))
}

fn is_locked_by_another_process(profile: &Path) -> bool {
    let Ok(owner) = std::fs::read_link(profile.join("SingletonLock")) else { return false };
    let owner = owner.to_string_lossy();
    let process_id = owner.rsplit('-').next().unwrap_or_default();
    !process_id.is_empty() && Path::new("/proc").join(process_id).exists()
}

fn claim_profile_slot() -> usize {
    let mut claimed = CLAIMED_PROFILES.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let is_free = |slot: &usize| !claimed.contains(slot) && !profile_directory(*slot).is_some_and(|profile| is_locked_by_another_process(&profile));
    let free_slot = (0..).find(is_free).unwrap_or_default();
    claimed.insert(free_slot);
    free_slot
}

fn release_profile_slot(profile_slot: usize) {
    CLAIMED_PROFILES.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).remove(&profile_slot);
}

fn framed(message: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(message).unwrap_or_default();
    bytes.push(MESSAGE_END);
    bytes
}

fn bgra_frame(jpeg: &[u8]) -> Option<Arc<RenderImage>> {
    let mut pixels = image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg).ok()?.into_rgba8();
    for pixel in pixels.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(pixels)])))
}

fn decoded(raw: &[u8]) -> Option<ChromeMessage> {
    let mut message: Value = serde_json::from_slice(raw).ok()?;
    if let Some(id) = message["id"].as_u64() {
        let error = message.pointer("/error/message").and_then(Value::as_str).map(str::to_owned);
        return Some(ChromeMessage::Reply { id, result: message["result"].take(), error });
    }
    let method = message["method"].as_str()?.to_owned();
    let params = message["params"].take();
    if method != "Page.screencastFrame" {
        return Some(ChromeMessage::Event { method, params });
    }
    let jpeg = params["data"].as_str().and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok());
    Some(ChromeMessage::Frame { image: jpeg.as_deref().and_then(bgra_frame), number: params["sessionId"].clone() })
}

fn read_replies(replies: PipeReader, messages: UnboundedSender<ChromeMessage>) {
    let mut reader = BufReader::new(replies);
    let mut raw = Vec::new();
    loop {
        raw.clear();
        match reader.read_until(MESSAGE_END, &mut raw) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        raw.pop();
        if let Some(message) = decoded(&raw)
            && messages.unbounded_send(message).is_err()
        {
            break;
        }
    }
    let _ = messages.unbounded_send(ChromeMessage::Closed);
}

fn write_commands(mut pipe: PipeWriter, commands: Receiver<Vec<u8>>) {
    for bytes in commands {
        if pipe.write_all(&bytes).is_err() {
            break;
        }
    }
}

fn chrome_command(executable: &Path, profile: &Path) -> Command {
    let mut command = Command::new(executable);
    command
        .args([
            "--headless",
            "--remote-debugging-pipe",
            "--no-first-run",
            "--no-default-browser-check",
            "--disable-extensions",
            "--disable-background-networking",
            "--disable-component-update",
            "--disable-sync",
            "--mute-audio",
            "--force-color-profile=srgb",
        ])
        .arg(format!("--user-data-dir={}", profile.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    command
}

impl Chrome {
    pub fn launch() -> Result<(Self, UnboundedReceiver<ChromeMessage>), String> {
        let executable = find_on_path(&CHROME_NAMES).ok_or("chrome-missing")?;
        let profile_slot = claim_profile_slot();
        let launched = Self::launch_with_profile(&executable, profile_slot);
        if launched.is_err() {
            release_profile_slot(profile_slot);
        }
        launched
    }

    fn launch_with_profile(executable: &Path, profile_slot: usize) -> Result<(Self, UnboundedReceiver<ChromeMessage>), String> {
        let profile = profile_directory(profile_slot).ok_or("chrome-missing")?;
        let (child_commands, commands_pipe) = std::io::pipe().map_err(|error| error.to_string())?;
        let (replies_pipe, child_replies) = std::io::pipe().map_err(|error| error.to_string())?;
        let (command_descriptor, reply_descriptor) = (child_commands.as_raw_fd(), child_replies.as_raw_fd());
        let mut command = chrome_command(executable, &profile);
        unsafe {
            command.pre_exec(move || {
                let moved_command = libc::fcntl(command_descriptor, libc::F_DUPFD, FIRST_FREE_DESCRIPTOR);
                let moved_reply = libc::fcntl(reply_descriptor, libc::F_DUPFD, FIRST_FREE_DESCRIPTOR);
                let has_failed = moved_command < 0
                    || moved_reply < 0
                    || libc::dup2(moved_command, COMMAND_PIPE_DESCRIPTOR) < 0
                    || libc::dup2(moved_reply, REPLY_PIPE_DESCRIPTOR) < 0;
                if has_failed {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn().map_err(|error| error.to_string())?;
        drop((child_commands, child_replies));
        let (commands, queued_commands) = sync_channel(QUEUED_COMMAND_LIMIT);
        let (messages, received) = unbounded();
        std::thread::spawn(move || write_commands(commands_pipe, queued_commands));
        std::thread::spawn(move || read_replies(replies_pipe, messages));
        Ok((Self { child: Some(child), profile_slot, commands, next_id: 0 }, received))
    }

    pub fn send(&mut self, method: &str, params: Value, session: Option<&str>) -> u64 {
        self.next_id += 1;
        let mut message = json!({ "id": self.next_id, "method": method, "params": params });
        if let Some(session) = session {
            message["sessionId"] = session.into();
        }
        let _ = self.commands.try_send(framed(&message));
        self.next_id
    }
}

impl Drop for Chrome {
    fn drop(&mut self) {
        let Some(mut child) = self.child.take() else { return };
        let process_group = child.id() as i32;
        unsafe {
            libc::kill(-process_group, libc::SIGTERM);
        }
        let profile_slot = self.profile_slot;
        std::thread::spawn(move || {
            let deadline = Instant::now() + EXIT_GRACE;
            while matches!(child.try_wait(), Ok(None)) && Instant::now() < deadline {
                std::thread::sleep(EXIT_POLL);
            }
            unsafe {
                libc::kill(-process_group, libc::SIGKILL);
            }
            let _ = child.wait();
            release_profile_slot(profile_slot);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::{ChromeMessage, claim_profile_slot, decoded, framed, is_locked_by_another_process, profile_directory, release_profile_slot};
    use serde_json::json;

    #[test]
    fn concurrent_browsers_get_their_own_profile_and_a_released_one_is_reused() {
        let first = claim_profile_slot();
        let second = claim_profile_slot();
        assert_ne!(first, second);
        assert_ne!(profile_directory(first), profile_directory(second));
        release_profile_slot(first);
        assert_eq!(claim_profile_slot(), first);
        release_profile_slot(first);
        release_profile_slot(second);
    }

    #[test]
    fn a_profile_is_locked_only_while_its_owner_process_lives() {
        let profile = std::env::temp_dir().join(format!("codebun-browser-lock-{}", std::process::id()));
        std::fs::create_dir_all(&profile).unwrap();
        let lock = profile.join("SingletonLock");
        assert!(!is_locked_by_another_process(&profile));
        std::os::unix::fs::symlink(format!("host-{}", std::process::id()), &lock).unwrap();
        assert!(is_locked_by_another_process(&profile));
        std::fs::remove_file(&lock).unwrap();
        std::os::unix::fs::symlink("host-4294967294", &lock).unwrap();
        assert!(!is_locked_by_another_process(&profile));
        std::fs::remove_dir_all(&profile).unwrap();
    }

    #[test]
    fn messages_end_with_a_nul_and_replies_events_and_frames_are_told_apart() {
        assert_eq!(framed(&json!({"id": 1})).last(), Some(&0));
        let reply = decoded(br#"{"id":7,"result":{"targetId":"T"}}"#);
        assert!(matches!(reply, Some(ChromeMessage::Reply { id: 7, error: None, ref result }) if result["targetId"] == "T"));
        let failed = decoded(br#"{"id":8,"error":{"message":"No target"}}"#);
        assert!(matches!(failed, Some(ChromeMessage::Reply { error: Some(ref message), .. }) if message == "No target"));
        let event = decoded(br#"{"method":"Page.frameNavigated","params":{"frame":{"url":"https://a.dev/"}},"sessionId":"S"}"#);
        assert!(matches!(event, Some(ChromeMessage::Event { ref method, ref params }) if method == "Page.frameNavigated" && params["frame"]["url"] == "https://a.dev/"));
        let frame = decoded(br#"{"method":"Page.screencastFrame","params":{"data":"bm90IGEganBlZw==","sessionId":3},"sessionId":"S"}"#);
        assert!(matches!(frame, Some(ChromeMessage::Frame { image: None, ref number }) if *number == json!(3)), "a frame that is not a JPEG is still numbered for its acknowledgement");
        assert!(decoded(b"not json").is_none());
    }
}
