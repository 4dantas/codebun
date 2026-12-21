mod installations;
#[cfg(unix)]
#[path = "chrome/unix.rs"]
mod process;
#[cfg(windows)]
#[path = "chrome/windows.rs"]
mod process;
mod profile;

use std::ffi::OsString;
use std::io::{BufRead as _, BufReader, Read, Write};
use std::path::Path;
use std::process::Command;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, SyncSender, sync_channel};
use std::time::Duration;

use base64::Engine as _;
use futures::channel::mpsc::{UnboundedReceiver, UnboundedSender, unbounded};
use gpui_kit::RenderImage;
use serde_json::{Value, json};

use self::process::BrowserProcess;
use self::profile::Profile;
use super::PreviewMode;

const MESSAGE_END: u8 = 0;
const QUEUED_COMMAND_LIMIT: usize = 1024;
const EXIT_GRACE: Duration = Duration::from_secs(3);
#[cfg(unix)]
const EXIT_POLL: Duration = Duration::from_millis(100);

pub enum ChromeMessage {
    Reply { id: u64, result: Value, error: Option<String> },
    Event { method: String, params: Value },
    Frame { image: Option<Arc<RenderImage>>, number: Value },
    Closed,
}

pub struct Chrome {
    browser: Option<RunningBrowser>,
    commands: SyncSender<Value>,
    next_id: u64,
}

struct RunningBrowser {
    child: BrowserProcess,
    profile: Profile,
}

fn framed(message: &Value) -> Vec<u8> {
    let mut bytes = serde_json::to_vec(message).unwrap_or_default();
    bytes.push(MESSAGE_END);
    bytes
}

pub(crate) fn bgra_frame(encoded: &[u8]) -> Option<Arc<RenderImage>> {
    let mut pixels = image::load_from_memory(encoded)
        .ok()?
        .into_rgba8();
    for pixel in pixels.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    Some(Arc::new(RenderImage::new(vec![image::Frame::new(pixels)])))
}

fn decoded(raw: &[u8]) -> Option<ChromeMessage> {
    let mut message: Value = serde_json::from_slice(raw).ok()?;
    if let Some(id) = message["id"].as_u64() {
        let error = message.pointer("/error/message").and_then(Value::as_str).map(str::to_owned);
        return Some(ChromeMessage::Reply {
            id,
            result: message["result"].take(),
            error,
        });
    }
    let method = message["method"].as_str()?.to_owned();
    let params = message["params"].take();
    if method != "Page.screencastFrame" {
        return Some(ChromeMessage::Event { method, params });
    }
    let encoded = params["data"]
        .as_str()
        .and_then(|data| base64::engine::general_purpose::STANDARD.decode(data).ok());
    Some(ChromeMessage::Frame {
        image: encoded.as_deref().and_then(bgra_frame),
        number: params["sessionId"].clone(),
    })
}

fn read_replies(replies: impl Read, messages: UnboundedSender<ChromeMessage>) {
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

fn write_commands(mut pipe: impl Write, commands: Receiver<Value>) {
    for command in commands {
        if pipe.write_all(&framed(&command)).is_err() {
            break;
        }
    }
}

fn build_chrome_command(executable: &Path, profile: &Path, mode: Option<PreviewMode>) -> Command {
    let mut command = Command::new(executable);
    let mut profile_argument = OsString::from("--user-data-dir=");
    profile_argument.push(profile);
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
            "--force-color-profile=srgb",
        ])
        .arg(profile_argument);
    if mode != Some(PreviewMode::Media) {
        command.arg("--mute-audio");
    }
    if mode.is_some() {
        command.args(["--incognito", "--host-resolver-rules=MAP * ~NOTFOUND"]);
    }
    command
}

impl Chrome {
    pub fn launch(mode: Option<PreviewMode>) -> Result<(Self, UnboundedReceiver<ChromeMessage>), String> {
        let executable = installations::find_chrome().ok_or("chrome-missing")?;
        let cache = profile::cache_directory().ok_or("Chrome profile cache directory unavailable")?;
        let cache = if mode.is_some() { cache.join("codebun/html") } else { cache };
        Self::launch_in_cache(&executable, &cache, mode).map_err(|error| error.to_string())
    }

    fn launch_in_cache(executable: &Path, cache: &Path, mode: Option<PreviewMode>) -> std::io::Result<(Self, UnboundedReceiver<ChromeMessage>)> {
        let profile = Profile::claim(cache)?;
        let command = build_chrome_command(executable, &profile.directory, mode);
        let (child, commands_pipe, replies_pipe) = process::spawn(command)?;
        let (commands, queued_commands) = sync_channel(QUEUED_COMMAND_LIMIT);
        let (messages, received) = unbounded();
        std::thread::spawn(move || write_commands(commands_pipe, queued_commands));
        std::thread::spawn(move || read_replies(replies_pipe, messages));
        let browser = RunningBrowser { child, profile };
        Ok((
            Self {
                browser: Some(browser),
                commands,
                next_id: 0,
            },
            received,
        ))
    }

    pub fn send(&mut self, method: &str, params: Value, session: Option<&str>) -> u64 {
        self.next_id += 1;
        let mut message = json!({ "id": self.next_id, "method": method });
        message["params"] = params;
        if let Some(session) = session {
            message["sessionId"] = session.into();
        }
        let _ = self.commands.try_send(message);
        self.next_id
    }
}

impl Drop for Chrome {
    fn drop(&mut self) {
        if let Some(RunningBrowser { child, profile }) = self.browser.take() {
            child.shut_down(profile);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use futures::channel::mpsc::TryRecvError;
    use serde_json::json;

    use super::{Chrome, ChromeMessage, Profile, decoded, framed, installations};

    #[test]
    fn only_media_previews_enable_sound_and_they_still_block_external_hosts() {
        use super::{PreviewMode, build_chrome_command};
        use std::path::Path;

        let placeholder = Path::new("browser");
        for mode in [None, Some(PreviewMode::Static), Some(PreviewMode::Interactive), Some(PreviewMode::Media)] {
            let command = build_chrome_command(placeholder, placeholder, mode);
            let has_flag = |flag: &str| command.get_args().any(|argument| argument == flag);
            assert_eq!(has_flag("--mute-audio"), mode != Some(PreviewMode::Media));
            assert_eq!(has_flag("--host-resolver-rules=MAP * ~NOTFOUND"), mode.is_some());
        }
    }

    const BROWSER_START_TIMEOUT: Duration = Duration::from_secs(15);
    const BROWSER_POLL: Duration = Duration::from_millis(20);

    #[test]
    #[ignore = "requires a local Chrome or Chromium installation"]
    fn chrome_answers_devtools_commands_and_releases_its_profile() {
        let executable = installations::find_chrome().expect("install Chrome or Chromium");
        let cache = tempfile::Builder::new().prefix("codebun browser ").tempdir().unwrap();
        let first_directory = Profile::claim(cache.path()).unwrap().directory.clone();
        let (mut chrome, mut messages) = Chrome::launch_in_cache(&executable, cache.path(), None).unwrap();
        let version_request = chrome.send("Browser.getVersion", json!({}), None);
        let deadline = Instant::now() + BROWSER_START_TIMEOUT;
        loop {
            assert!(Instant::now() < deadline, "Chrome did not answer Browser.getVersion");
            match messages.try_recv() {
                Ok(ChromeMessage::Reply { id, result, error }) if id == version_request => {
                    assert!(error.is_none());
                    assert!(result["product"].as_str().is_some_and(|product| product.contains("Chrome")));
                    break;
                }
                Ok(ChromeMessage::Closed) | Err(TryRecvError::Closed) => panic!("Chrome closed before replying"),
                Err(TryRecvError::Empty) => std::thread::sleep(BROWSER_POLL),
                Ok(_) => {}
            }
        }
        drop(chrome);

        let deadline = Instant::now() + BROWSER_START_TIMEOUT;
        loop {
            let available = Profile::claim(cache.path()).unwrap();
            if available.directory == first_directory {
                break;
            }
            assert!(Instant::now() < deadline, "Chrome profile stayed locked after shutdown");
            std::thread::sleep(BROWSER_POLL);
        }
    }

    #[test]
    fn messages_end_with_a_nul_and_replies_events_and_frames_are_told_apart() {
        assert_eq!(framed(&json!({"id": 1})).last(), Some(&0));
        let reply = decoded(br#"{"id":7,"result":{"targetId":"T"}}"#);
        assert!(matches!(reply, Some(ChromeMessage::Reply { id: 7, error: None, ref result }) if result["targetId"] == "T"));
        let failed = decoded(br#"{"id":8,"error":{"message":"No target"}}"#);
        assert!(matches!(failed, Some(ChromeMessage::Reply { error: Some(ref message), .. }) if message == "No target"));
        let event = decoded(br#"{"method":"Page.frameNavigated","params":{"frame":{"url":"https://a.dev/"}},"sessionId":"S"}"#);
        assert!(
            matches!(event, Some(ChromeMessage::Event { ref method, ref params }) if method == "Page.frameNavigated" && params["frame"]["url"] == "https://a.dev/")
        );
        let frame =
            decoded(br#"{"method":"Page.screencastFrame","params":{"data":"bm90IGEganBlZw==","sessionId":3},"sessionId":"S"}"#);
        assert!(
            matches!(frame, Some(ChromeMessage::Frame { image: None, ref number }) if *number == json!(3)),
            "an invalid frame is still numbered for its acknowledgement"
        );
        assert!(decoded(b"not json").is_none());
    }
}
