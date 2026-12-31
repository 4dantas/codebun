mod pipe;
mod secret;

pub(crate) use secret::FieldTarget;

use crate::process::{ManagedProcess, Processes};
use crate::protocol::{FAILED, INVALID_INPUT, Reply};
use pipe::DebugPipe;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{self, ErrorKind};
use std::thread;
use std::time::{Duration, Instant};

const PAGE_TIMEOUT: Duration = Duration::from_secs(12);
const QUERY_TIMEOUT: Duration = Duration::from_secs(3);
const PAGE_RETRY: Duration = Duration::from_millis(50);
const FOCUS_TIMEOUT: Duration = Duration::from_millis(750);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const ISOLATED_WORLD: &str = "CodeBun guest";
const UNKNOWN_ORIGIN: &str = "null";

pub(crate) struct OpenFailure {
    pub(crate) code: &'static str,
    pub(crate) detail: Option<String>,
}

impl From<&'static str> for OpenFailure {
    fn from(code: &'static str) -> Self {
        Self { code, detail: None }
    }
}

pub(crate) struct Browser {
    pipe: DebugPipe,
    process: ManagedProcess,
    sessions: HashMap<String, String>,
    redactions: Vec<String>,
}

struct Document {
    frame: String,
    loader: String,
    url: String,
    embedded_origins: Vec<String>,
}

struct VisiblePage {
    session: String,
    document: Document,
    origin: Option<String>,
    has_focus: bool,
    is_secure: bool,
}

#[derive(Default)]
struct VisiblePages {
    pages: Vec<VisiblePage>,
    isolated_frame_origins: Vec<String>,
    has_unreadable: bool,
}

impl VisiblePages {
    fn into_active(mut self) -> Option<VisiblePage> {
        if self.pages.len() == 1 {
            return self.pages.pop();
        }
        let mut focused = self.pages.into_iter().filter(|page| page.has_focus);
        let first = focused.next();
        first.filter(|_| focused.next().is_none())
    }
}

impl Browser {
    pub(crate) fn launch(processes: &Processes) -> io::Result<Self> {
        let (pipe, process) = DebugPipe::launch(processes)?;
        Ok(Self {
            pipe,
            process,
            sessions: HashMap::new(),
            redactions: Vec::new(),
        })
    }

    pub(crate) fn is_alive(&self) -> bool {
        self.process.status().is_none()
    }

    pub(crate) fn pid(&self) -> i32 {
        self.process.pid
    }

    pub(crate) fn close(&mut self) {
        let deadline = Instant::now() + SHUTDOWN_TIMEOUT;
        let _ = self.pipe.issue("Browser.close", json!({}), None, deadline);
        while self.is_alive() && Instant::now() < deadline {
            thread::sleep(PAGE_RETRY);
        }
    }

    pub(crate) fn stop(&self) {
        self.process.kill_group();
    }

    pub(crate) fn open(
        &mut self,
        url: &str,
        is_focused: impl Fn() -> bool,
    ) -> Result<Value, OpenFailure> {
        let deadline = Instant::now() + PAGE_TIMEOUT;
        let page = self.wait_for_visible_page(deadline).map_err(|_| FAILED)?;
        let context = self
            .isolate(&page.session, &page.document.frame, deadline)
            .map_err(|_| FAILED)?;
        let url = self
            .canonical_url(&page.session, context, url, deadline)
            .ok_or(INVALID_INPUT)?;
        self.issue("Page.bringToFront", json!({}), &page.session, deadline)
            .map_err(|_| FAILED)?;
        self.navigate(&page.session, &url, deadline)?;
        let focus_deadline = (Instant::now() + FOCUS_TIMEOUT).min(deadline);
        while !is_focused() && Instant::now() < focus_deadline {
            thread::sleep(PAGE_RETRY);
        }
        let visible = self
            .read_visible_pages(Instant::now() + QUERY_TIMEOUT)
            .unwrap_or_else(|_| VisiblePages {
                has_unreadable: true,
                ..VisiblePages::default()
            });
        Ok(self.describe_pages(visible))
    }

    pub(crate) fn page(&mut self) -> Reply {
        let deadline = Instant::now() + QUERY_TIMEOUT;
        let visible = self.read_visible_pages(deadline).map_err(|_| FAILED)?;
        Ok(self.describe_pages(visible))
    }

    fn describe_pages(&self, visible: VisiblePages) -> Value {
        let mut origins: Vec<_> = visible
            .pages
            .iter()
            .map(|page| {
                page.origin
                    .clone()
                    .filter(|origin| !self.contains_secret(origin))
                    .unwrap_or_else(|| UNKNOWN_ORIGIN.to_owned())
            })
            .collect();
        if visible.has_unreadable {
            origins.push(UNKNOWN_ORIGIN.to_owned());
        }
        let embedded: Vec<_> = visible
            .pages
            .iter()
            .flat_map(|page| &page.document.embedded_origins)
            .chain(&visible.isolated_frame_origins)
            .map(|origin| {
                if self.contains_secret(origin) {
                    UNKNOWN_ORIGIN
                } else {
                    origin
                }
            })
            .collect();
        let mut description = json!({"visibleOrigins": origins, "embeddedOrigins": embedded});
        if let Some(page) = visible.into_active() {
            if let Some(origin) = page.origin.filter(|origin| !self.contains_secret(origin)) {
                description["origin"] = json!(origin);
            }
            if !self.contains_secret(&page.document.url) {
                description["url"] = json!(page.document.url);
            }
        }
        description
    }

    fn contains_secret(&self, text: &str) -> bool {
        let decoded = decode_url_text(text);
        self.redactions
            .iter()
            .any(|secret| !secret.is_empty() && (text.contains(secret) || decoded.contains(secret)))
    }

    fn navigate(&mut self, session: &str, url: &str, deadline: Instant) -> Result<(), OpenFailure> {
        let navigation = match self.issue("Page.navigate", json!({"url": url}), session, deadline) {
            Ok(navigation) => navigation,
            Err(error) if matches!(error.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) => {
                return Ok(());
            }
            Err(_) => return Err(FAILED.into()),
        };
        if let Some(error_text) = navigation["errorText"].as_str() {
            return Err(OpenFailure {
                code: FAILED,
                detail: network_error_code(error_text),
            });
        }
        if navigation["isDownload"] != true {
            self.wait_for_document(session, navigation["loaderId"].as_str(), deadline);
        }
        Ok(())
    }

    fn wait_for_document(&mut self, session: &str, loader: Option<&str>, deadline: Instant) {
        while Instant::now() < deadline {
            if let Ok(document) = self.read_document(session, deadline)
                && loader.is_none_or(|loader| loader == document.loader)
                && let Ok(context) = self.isolate(session, &document.frame, deadline)
                && let Ok(state) = self.evaluate(session, context, "document.readyState", deadline)
                && state == "complete"
            {
                return;
            }
            thread::sleep(PAGE_RETRY);
        }
    }

    fn canonical_url(
        &mut self,
        session: &str,
        context: u64,
        url: &str,
        deadline: Instant,
    ) -> Option<String> {
        let expression = format!(
            "(() => {{ const url = new URL({}); return ['http:', 'https:'].includes(url.protocol) ? url.href : null; }})()",
            json!(url),
        );
        self.evaluate(session, context, &expression, deadline)
            .ok()?
            .as_str()
            .map(str::to_owned)
    }

    fn wait_for_visible_page(&mut self, deadline: Instant) -> io::Result<VisiblePage> {
        while Instant::now() < deadline {
            match self.find_visible_page(deadline) {
                Ok(Some(page)) => return Ok(page),
                Err(error) if error.kind() == ErrorKind::UnexpectedEof => return Err(error),
                _ => thread::sleep(PAGE_RETRY),
            }
        }
        Err(ErrorKind::TimedOut.into())
    }

    fn find_visible_page(&mut self, deadline: Instant) -> io::Result<Option<VisiblePage>> {
        self.read_visible_pages(deadline)
            .map(VisiblePages::into_active)
    }

    fn read_visible_pages(&mut self, deadline: Instant) -> io::Result<VisiblePages> {
        let targets = self.list_targets(deadline)?;
        self.sessions
            .retain(|target, _| targets.iter().any(|entry| entry["targetId"] == *target));
        let mut visible = VisiblePages::default();
        for target in targets.iter().filter(|target| target["type"] == "page") {
            let Some(target) = target["targetId"].as_str() else {
                continue;
            };
            match self.read_visible_target(target, deadline) {
                Ok(Some(page)) => visible.pages.push(page),
                Ok(None) => {}
                Err(_) => visible.has_unreadable = true,
            }
        }
        if !visible.pages.is_empty() {
            visible.isolated_frame_origins = targets
                .iter()
                .filter(|target| {
                    target["type"] == "iframe" && !belongs_to_parent_page(&target["url"])
                })
                .map(|target| read_origin(target["url"].as_str().unwrap_or_default()))
                .collect();
        }
        Ok(visible)
    }

    fn list_targets(&mut self, deadline: Instant) -> io::Result<Vec<Value>> {
        let targets = self
            .pipe
            .issue("Target.getTargets", json!({}), None, deadline)?;
        targets["targetInfos"]
            .as_array()
            .cloned()
            .ok_or_else(|| ErrorKind::InvalidData.into())
    }

    fn read_visible_target(
        &mut self,
        target: &str,
        deadline: Instant,
    ) -> io::Result<Option<VisiblePage>> {
        let session = self.attach(target, deadline)?;
        let document = self.read_document(&session, deadline)?;
        let context = self.isolate(&session, &document.frame, deadline)?;
        let state = self.evaluate(
            &session, context,
            "({url:location.href,origin:location.origin,visible:document.visibilityState==='visible',focused:document.hasFocus(),secure:isSecureContext})",
            deadline,
        )?;
        if state["visible"] != true {
            return Ok(None);
        }
        if state["url"] != document.url {
            return Err(ErrorKind::InvalidData.into());
        }
        let origin = state["origin"]
            .as_str()
            .filter(|origin| *origin != UNKNOWN_ORIGIN)
            .map(str::to_owned);
        Ok(Some(VisiblePage {
            session,
            document,
            origin,
            has_focus: state["focused"] == true,
            is_secure: state["secure"] == true,
        }))
    }

    fn attach(&mut self, target: &str, deadline: Instant) -> io::Result<String> {
        if let Some(session) = self.sessions.get(target) {
            return Ok(session.clone());
        }
        let response = self.pipe.issue(
            "Target.attachToTarget",
            json!({"targetId": target, "flatten": true}),
            None,
            deadline,
        )?;
        let session = require_string(&response["sessionId"])?;
        self.sessions.insert(target.to_owned(), session.clone());
        Ok(session)
    }

    fn read_document(&mut self, session: &str, deadline: Instant) -> io::Result<Document> {
        let tree = self.issue("Page.getFrameTree", json!({}), session, deadline)?;
        let frame = &tree["frameTree"]["frame"];
        let mut url = require_string(&frame["url"])?;
        if let Some(fragment) = frame["urlFragment"].as_str() {
            url.push_str(fragment);
        }
        let mut embedded_origins = Vec::new();
        collect_embedded_origins(&tree["frameTree"], &mut embedded_origins);
        Ok(Document {
            embedded_origins,
            frame: require_string(&frame["id"])?,
            loader: require_string(&frame["loaderId"])?,
            url,
        })
    }

    fn isolate(&mut self, session: &str, frame: &str, deadline: Instant) -> io::Result<u64> {
        let world = self.issue(
            "Page.createIsolatedWorld",
            json!({"frameId": frame, "worldName": ISOLATED_WORLD}),
            session,
            deadline,
        )?;
        world["executionContextId"]
            .as_u64()
            .ok_or_else(|| ErrorKind::InvalidData.into())
    }

    fn evaluate(
        &mut self,
        session: &str,
        context: u64,
        expression: &str,
        deadline: Instant,
    ) -> io::Result<Value> {
        let response = self.issue(
            "Runtime.evaluate",
            json!({
                "contextId": context, "expression": expression, "returnByValue": true,
            }),
            session,
            deadline,
        )?;
        read_evaluation(&response).cloned()
    }

    fn issue(
        &mut self,
        method: &str,
        params: Value,
        session: &str,
        deadline: Instant,
    ) -> io::Result<Value> {
        self.pipe.issue(method, params, Some(session), deadline)
    }
}

fn collect_embedded_origins(tree: &Value, origins: &mut Vec<String>) {
    for child in tree["childFrames"].as_array().into_iter().flatten() {
        let frame = &child["frame"];
        if !belongs_to_parent_page(&frame["url"]) {
            origins.push(read_origin(
                frame["securityOrigin"].as_str().unwrap_or_default(),
            ));
        }
        collect_embedded_origins(child, origins);
    }
}

fn belongs_to_parent_page(frame_url: &Value) -> bool {
    frame_url
        .as_str()
        .is_some_and(|url| url.starts_with("about:"))
}

fn read_origin(address: &str) -> String {
    ["https://", "http://"]
        .into_iter()
        .find_map(|scheme| {
            let host = address
                .strip_prefix(scheme)?
                .split(['/', '?', '#'])
                .next()?;
            (!host.is_empty()).then(|| format!("{scheme}{host}"))
        })
        .unwrap_or_else(|| UNKNOWN_ORIGIN.to_owned())
}

fn require_string(field: &Value) -> io::Result<String> {
    field
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| ErrorKind::InvalidData.into())
}

fn read_evaluation(response: &Value) -> io::Result<&Value> {
    if response.get("exceptionDetails").is_some() {
        return Err(ErrorKind::InvalidData.into());
    }
    response["result"]
        .get("value")
        .ok_or_else(|| ErrorKind::InvalidData.into())
}

fn decode_url_text(text: &str) -> String {
    let mut decoded = Vec::new();
    let mut bytes = text.as_bytes().iter().copied().peekable();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let mut candidate = bytes.clone();
            if let (Some(high), Some(low)) = (candidate.next(), candidate.next())
                && let (Some(high), Some(low)) =
                    ((high as char).to_digit(16), (low as char).to_digit(16))
            {
                decoded.push((high * 16 + low) as u8);
                bytes = candidate;
                continue;
            }
        }
        decoded.push(if byte == b'+' { b' ' } else { byte });
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

fn network_error_code(error_text: &str) -> Option<String> {
    let code = error_text.strip_prefix("net::ERR_")?;
    if code.is_empty()
        || code.len() > 100
        || !code
            .bytes()
            .all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_')
    {
        return None;
    }
    Some(error_text.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn collects_the_origins_of_nested_frames_and_marks_opaque_ones() {
        let tree = json!({"childFrames": [
            {"frame": {"securityOrigin": "https://pay.test"}, "childFrames": [{"frame": {"securityOrigin": "://"}}]},
            {"frame": {"securityOrigin": "http://localhost:3000"}},
            {"frame": {"url": "about:blank", "securityOrigin": "://"}},
        ]});
        let mut origins = Vec::new();
        collect_embedded_origins(&tree, &mut origins);
        assert_eq!(
            origins,
            ["https://pay.test", "null", "http://localhost:3000"]
        );
        assert_eq!(
            read_origin("https://a.test:8443/path?query#part"),
            "https://a.test:8443"
        );
        assert_eq!(read_origin("about:srcdoc"), "null");
    }
}
