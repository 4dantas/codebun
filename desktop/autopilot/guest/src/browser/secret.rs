use super::{Browser, QUERY_TIMEOUT, read_evaluation, require_string};
use crate::display::Desktop;
use crate::protocol::{FAILED, INVALID_INPUT, Reply};
use serde_json::{Value, json};
use std::io::{self, ErrorKind};
use std::thread;
use std::time::{Duration, Instant};

pub(crate) struct FieldTarget<'a> {
    pub(crate) origin: &'a str,
    pub(crate) selector: &'a str,
}

const SUBMIT_TIMEOUT: Duration = Duration::from_secs(10);
const ADDRESS_REPAINT_TIME: Duration = Duration::from_secs(1);
const SUBMIT_RETRY: Duration = Duration::from_millis(75);

const PREPARE_FIELD: &str = r#"(origin, url, selector) => {
    if (window !== window.top || !isSecureContext || location.origin !== origin ||
        location.href !== url || document.visibilityState !== "visible") return null;
    const fields = document.querySelectorAll(selector);
    const field = fields[0];
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    function matchesField() {
        if (window !== window.top || location.origin !== origin || location.href !== url ||
            document.visibilityState !== "visible" || !(field instanceof HTMLInputElement) ||
            !field.isConnected || field.ownerDocument !== document || field.matches(":disabled") || field.readOnly ||
            !["password", "text", "email", "search", "tel", "url"].includes(field.type) ||
            !field.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) ||
            field.closest("[inert]")) return false;
        const matches = document.querySelectorAll(selector);
        if (matches.length !== 1 || matches[0] !== field) return false;
        const bounds = field.getBoundingClientRect();
        return bounds.width > 0 && bounds.height > 0 &&
            document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2) === field;
    }
    if (fields.length !== 1 || !setter || !matchesField()) return null;
    const originalStyle = field.getAttribute("style");
    function hideText() {
        for (const [property, value] of [["transition", "none"], ["color", "transparent"],
            ["-webkit-text-fill-color", "transparent"], ["text-shadow", "none"]])
            field.style.setProperty(property, value, "important");
    }
    return {
        clear() {
            setter.call(field, "");
            if (originalStyle === null) field.removeAttribute("style");
            else field.setAttribute("style", originalStyle);
            return field.value === "";
        },
        isGone() {
            return !field.isConnected || field.ownerDocument !== document;
        },
        write(credential) {
            if (!matchesField()) return false;
            field.autocomplete = "off";
            field.focus();
            if (!matchesField() || document.activeElement !== field) return false;
            hideText();
            setter.call(field, credential);
            if (field.value !== credential) {
                setter.call(field, "");
                return false;
            }
            field.dispatchEvent(new Event("input", {bubbles:true}));
            field.dispatchEvent(new Event("change", {bubbles:true}));
            return matchesField() && document.activeElement === field;
        }
    };
}"#;

struct PrivateField {
    session: String,
    loader: String,
    object: String,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Exposure {
    None,
    Earlier,
    Current,
}

pub(crate) struct FillOutcome {
    pub(crate) reply: Reply,
    pub(crate) can_resume: bool,
}

impl Browser {
    pub(crate) fn inspect_field(
        &mut self,
        desktop: &Desktop,
        origin: &str,
        selector: &str,
    ) -> Reply {
        let field = self.prepare_field(desktop, origin, selector)?;
        self.release_field(&field);
        Ok(Value::Null)
    }

    fn prepare_field(
        &mut self,
        desktop: &Desktop,
        origin: &str,
        selector: &str,
    ) -> Result<PrivateField, &'static str> {
        let deadline = Instant::now() + QUERY_TIMEOUT;
        if !desktop.is_browser_focused(self.process.pid) {
            return Err(INVALID_INPUT);
        }
        let page = self
            .find_visible_page(deadline)
            .map_err(|_| FAILED)?
            .ok_or(INVALID_INPUT)?;
        if page.origin.as_deref() != Some(origin)
            || !page.is_secure
            || !(origin.starts_with("https://") || origin.starts_with("http://"))
        {
            return Err(INVALID_INPUT);
        }
        let context = self
            .isolate(&page.session, &page.document.frame, deadline)
            .map_err(|_| FAILED)?;
        let expression = format!(
            "({PREPARE_FIELD})({},{},{})",
            json!(origin),
            json!(page.document.url),
            json!(selector)
        );
        let prepared = self
            .issue(
                "Runtime.evaluate",
                json!({"contextId": context, "expression": expression}),
                &page.session,
                deadline,
            )
            .map_err(|_| FAILED)?;
        let object = require_string(&prepared["result"]["objectId"]).map_err(|_| INVALID_INPUT)?;
        if prepared.get("exceptionDetails").is_some()
            || !desktop.is_browser_focused(self.process.pid)
        {
            return Err(INVALID_INPUT);
        }
        Ok(PrivateField {
            session: page.session,
            loader: page.document.loader,
            object,
        })
    }

    pub(crate) fn fill_secret(
        &mut self,
        desktop: &Desktop,
        FieldTarget { origin, selector }: FieldTarget<'_>,
        secret: String,
        submits: bool,
    ) -> FillOutcome {
        let field = match self.prepare_field(desktop, origin, selector) {
            Ok(field) => field,
            Err(error) => {
                return FillOutcome {
                    reply: Err(error),
                    can_resume: true,
                };
            }
        };
        if !submits {
            let _ = self.clear_field(&field);
            self.release_field(&field);
            return FillOutcome {
                reply: Err(INVALID_INPUT),
                can_resume: true,
            };
        }
        let deadline = Instant::now() + SUBMIT_TIMEOUT;
        let submitted = self
            .submit_field(desktop, &field, &secret, deadline)
            .unwrap_or(false);
        let has_cleared = self.clear_field(&field);
        self.release_field(&field);
        self.redactions.push(secret);
        let exposure = self.remove_exposed_addresses();
        let can_resume = has_cleared && exposure.is_ok();
        let was_exposed = exposure.is_ok_and(|exposure| exposure == Exposure::Current);
        FillOutcome {
            reply: if submitted && can_resume && !was_exposed {
                Ok(Value::Null)
            } else {
                Err(FAILED)
            },
            can_resume,
        }
    }

    fn submit_field(
        &mut self,
        desktop: &Desktop,
        field: &PrivateField,
        secret: &str,
        deadline: Instant,
    ) -> io::Result<bool> {
        let wrote = self.call_field(
            field,
            "function(credential) { return this.write(credential); }",
            json!([{"value": secret}]),
            deadline,
        );
        if !matches!(wrote, Ok(true)) || !desktop.is_browser_focused(self.process.pid) {
            return self.has_navigated(field, deadline);
        }
        self.send_enter(field, deadline)?;
        while Instant::now() < deadline {
            if self.has_navigated(field, deadline).unwrap_or(false)
                || self
                    .call_field(
                        field,
                        "function() { return this.isGone(); }",
                        json!([]),
                        deadline,
                    )
                    .unwrap_or(false)
            {
                return Ok(true);
            }
            thread::sleep(SUBMIT_RETRY);
        }
        Ok(false)
    }

    fn send_enter(&mut self, field: &PrivateField, deadline: Instant) -> io::Result<()> {
        for event in ["keyDown", "keyUp"] {
            let mut keys = json!({
                "type": event, "key": "Enter", "code": "Enter", "windowsVirtualKeyCode": 13, "nativeVirtualKeyCode": 13,
            });
            if event == "keyDown" {
                keys["text"] = json!("\r");
                keys["unmodifiedText"] = json!("\r");
            }
            self.issue("Input.dispatchKeyEvent", keys, &field.session, deadline)?;
        }
        Ok(())
    }

    fn has_navigated(&mut self, field: &PrivateField, deadline: Instant) -> io::Result<bool> {
        self.read_document(&field.session, deadline)
            .map(|document| document.loader != field.loader)
    }

    pub(crate) fn hide_late_addresses(&mut self) -> io::Result<bool> {
        if self.redactions.is_empty() {
            return Ok(false);
        }
        let targets = self.list_page_targets(Instant::now() + QUERY_TIMEOUT)?;
        let is_exposed = targets.iter().any(|target| self.shows_secret(target));
        if is_exposed {
            self.remove_exposed_addresses()?;
        }
        Ok(is_exposed)
    }

    fn remove_exposed_addresses(&mut self) -> io::Result<Exposure> {
        let deadline = Instant::now() + SUBMIT_TIMEOUT;
        let mut exposure = Exposure::None;
        for target in self.list_page_targets(deadline)? {
            match self.remove_exposed_address(&target, deadline) {
                Ok(found) => exposure = exposure.max(found),
                Err(error) => {
                    let remaining = self.list_page_targets(deadline)?;
                    if remaining
                        .iter()
                        .any(|page| page["targetId"] == target["targetId"])
                    {
                        return Err(error);
                    }
                }
            }
        }
        if exposure != Exposure::None {
            thread::sleep(ADDRESS_REPAINT_TIME);
        }
        Ok(exposure)
    }

    fn list_page_targets(&mut self, deadline: Instant) -> io::Result<Vec<Value>> {
        let mut targets = self.list_targets(deadline)?;
        targets.retain(|target| target["type"] == "page");
        Ok(targets)
    }

    fn shows_secret(&self, target: &Value) -> bool {
        target["url"]
            .as_str()
            .is_some_and(|address| self.contains_secret(address))
    }

    fn open_blank_page(&mut self, session: &str, deadline: Instant) -> io::Result<()> {
        self.issue("Page.stopLoading", json!({}), session, deadline)?;
        self.navigate(session, "about:blank", deadline)
            .map_err(|_| ErrorKind::Other.into())
    }

    fn remove_exposed_address(
        &mut self,
        target: &Value,
        deadline: Instant,
    ) -> io::Result<Exposure> {
        let session = self.attach(&require_string(&target["targetId"])?, deadline)?;
        let mut exposure = Exposure::None;
        if self.shows_secret(target) {
            exposure = Exposure::Current;
            self.open_blank_page(&session, deadline)?;
        }
        while Instant::now() < deadline {
            let history = self.issue("Page.getNavigationHistory", json!({}), &session, deadline)?;
            let entries = history["entries"]
                .as_array()
                .ok_or(ErrorKind::InvalidData)?;
            let current = history["currentIndex"]
                .as_u64()
                .ok_or(ErrorKind::InvalidData)?;
            let is_exposed = |entry: &Value| {
                entry["url"]
                    .as_str()
                    .is_none_or(|address| self.contains_secret(address))
            };
            if !entries.iter().any(is_exposed) {
                return Ok(exposure);
            }
            if entries.get(current as usize).is_none_or(is_exposed) {
                exposure = Exposure::Current;
                self.open_blank_page(&session, deadline)?;
            }
            exposure = exposure.max(Exposure::Earlier);
            self.issue("Page.resetNavigationHistory", json!({}), &session, deadline)?;
        }
        Err(ErrorKind::TimedOut.into())
    }

    fn clear_field(&mut self, field: &PrivateField) -> bool {
        let deadline = Instant::now() + QUERY_TIMEOUT;
        self.call_field(
            field,
            "function() { return this.clear(); }",
            json!([]),
            deadline,
        )
        .unwrap_or(false)
            || self.has_navigated(field, deadline).unwrap_or(false)
    }

    fn release_field(&mut self, field: &PrivateField) {
        let _ = self.issue(
            "Runtime.releaseObject",
            json!({"objectId": field.object}),
            &field.session,
            Instant::now() + QUERY_TIMEOUT,
        );
    }

    fn call_field(
        &mut self,
        field: &PrivateField,
        declaration: &str,
        arguments: Value,
        deadline: Instant,
    ) -> io::Result<bool> {
        let response = self.issue("Runtime.callFunctionOn", json!({
            "objectId": field.object, "functionDeclaration": declaration, "arguments": arguments, "returnByValue": true,
        }), &field.session, deadline)?;
        read_evaluation(&response)?
            .as_bool()
            .ok_or_else(|| ErrorKind::InvalidData.into())
    }
}
