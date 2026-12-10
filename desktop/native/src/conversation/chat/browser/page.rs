use std::sync::Arc;

use futures::channel::mpsc::UnboundedReceiver;
use gpui_kit::RenderImage;
use serde_json::{Value, json};

use super::chrome::{Chrome, ChromeMessage};

const SAME_TAB_LINKS: &str = "window.open=function(url){if(url){location.href=new URL(url,location.href).href}return null};\
document.addEventListener('click',function(event){var link=event.target.closest&&event.target.closest('a[href]');if(link){link.target='_self'}},true);";
const SELECTED_TEXT: &str = "String(getSelection())";
const SCREENCAST_QUALITY: u8 = 80;

pub enum PageChange {
    Address(String),
    Loading(bool),
    Frame(Option<Arc<RenderImage>>),
    Copied(String),
    Closed,
}

pub struct Viewport {
    pub width: f32,
    pub height: f32,
    pub scale: f32,
}

pub struct Page {
    chrome: Chrome,
    target: Option<String>,
    session: Option<String>,
    queued: Vec<(&'static str, Value)>,
    create_request: u64,
    attach_request: Option<u64>,
    copy_request: Option<u64>,
    is_casting: bool,
}

pub fn dialog_answer(params: &Value) -> Value {
    let accepts = matches!(params["type"].as_str(), Some("alert" | "beforeunload"));
    json!({ "accept": accepts })
}

pub fn event_change(method: &str, params: &Value, main_frame: &str) -> Option<PageChange> {
    let is_main_frame = params["frameId"].as_str() == Some(main_frame);
    match method {
        "Page.frameNavigated" if params["frame"]["parentId"].is_null() => params["frame"]["url"].as_str().map(|url| PageChange::Address(url.to_owned())),
        "Page.navigatedWithinDocument" if is_main_frame => params["url"].as_str().map(|url| PageChange::Address(url.to_owned())),
        "Page.frameStartedLoading" if is_main_frame => Some(PageChange::Loading(true)),
        "Page.frameStoppedLoading" if is_main_frame => Some(PageChange::Loading(false)),
        "Target.targetCrashed" | "Target.detachedFromTarget" | "Inspector.detached" | "Inspector.targetCrashed" => Some(PageChange::Closed),
        _ => None,
    }
}

impl Page {
    pub fn launch(url: &str) -> Result<(Self, UnboundedReceiver<ChromeMessage>), String> {
        let (mut chrome, messages) = Chrome::launch()?;
        let create_request = chrome.send("Target.createTarget", json!({ "url": "about:blank" }), None);
        let page = Self {
            chrome,
            target: None,
            session: None,
            queued: vec![("Page.navigate", json!({ "url": url }))],
            create_request,
            attach_request: None,
            copy_request: None,
            is_casting: false,
        };
        Ok((page, messages))
    }

    pub fn send(&mut self, method: &'static str, params: Value) -> Option<u64> {
        match &self.session {
            Some(session) => Some(self.chrome.send(method, params, Some(session))),
            None => {
                self.queued.push((method, params));
                None
            }
        }
    }

    pub fn navigate(&mut self, url: &str) {
        self.send("Page.navigate", json!({ "url": url }));
    }

    pub fn step_history(&mut self, is_forward: bool) {
        let expression = if is_forward { "history.forward()" } else { "history.back()" };
        self.send("Runtime.evaluate", json!({ "expression": expression }));
    }

    pub fn reload(&mut self) {
        self.send("Page.reload", json!({}));
    }

    pub fn copy_selection(&mut self) {
        self.copy_request = self.send("Runtime.evaluate", json!({ "expression": SELECTED_TEXT, "returnByValue": true }));
    }

    pub fn resize(&mut self, viewport: &Viewport) {
        let metrics = json!({ "width": viewport.width.round(), "height": viewport.height.round(), "deviceScaleFactor": viewport.scale, "mobile": false });
        self.send("Emulation.setDeviceMetricsOverride", metrics);
    }

    pub fn set_casting(&mut self, is_casting: bool) {
        if self.is_casting == is_casting {
            return;
        }
        self.is_casting = is_casting;
        match is_casting {
            true => self.send("Page.startScreencast", json!({ "format": "jpeg", "quality": SCREENCAST_QUALITY })),
            false => self.send("Page.stopScreencast", json!({})),
        };
    }

    pub fn received(&mut self, message: ChromeMessage) -> Option<PageChange> {
        match message {
            ChromeMessage::Reply { id, result, error } => self.replied(id, result, error),
            ChromeMessage::Event { method, params } if method == "Page.javascriptDialogOpening" => {
                self.send("Page.handleJavaScriptDialog", dialog_answer(&params));
                None
            }
            ChromeMessage::Event { method, params } => event_change(&method, &params, self.target.as_deref().unwrap_or_default()),
            ChromeMessage::Frame { image, number } => {
                self.send("Page.screencastFrameAck", json!({ "sessionId": number }));
                Some(PageChange::Frame(image))
            }
            ChromeMessage::Closed => Some(PageChange::Closed),
        }
    }

    fn replied(&mut self, id: u64, result: Value, error: Option<String>) -> Option<PageChange> {
        let is_setup = id == self.create_request || Some(id) == self.attach_request;
        if is_setup && error.is_some() {
            return Some(PageChange::Closed);
        }
        if id == self.create_request {
            let target = result["targetId"].as_str()?.to_owned();
            self.attach_request = Some(self.chrome.send("Target.attachToTarget", json!({ "targetId": target, "flatten": true }), None));
            self.target = Some(target);
        } else if Some(id) == self.attach_request {
            self.attached(result["sessionId"].as_str()?.to_owned());
        } else if Some(id) == self.copy_request {
            self.copy_request = None;
            return result["result"]["value"].as_str().map(|text| PageChange::Copied(text.to_owned()));
        }
        None
    }

    fn attached(&mut self, session: String) {
        self.chrome.send("Page.enable", json!({}), Some(&session));
        self.chrome.send("Page.addScriptToEvaluateOnNewDocument", json!({ "source": SAME_TAB_LINKS }), Some(&session));
        self.chrome.send("Emulation.setFocusEmulationEnabled", json!({ "enabled": true }), Some(&session));
        self.session = Some(session);
        for (method, params) in std::mem::take(&mut self.queued) {
            self.send(method, params);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{PageChange, dialog_answer, event_change};
    use serde_json::json;

    #[test]
    fn only_main_frame_events_move_the_address_and_the_loading_state() {
        let navigated = json!({ "frame": { "id": "MAIN", "url": "http://localhost:8765/" } });
        assert!(matches!(event_change("Page.frameNavigated", &navigated, "MAIN"), Some(PageChange::Address(ref url)) if url == "http://localhost:8765/"));
        let child = json!({ "frame": { "id": "CHILD", "parentId": "MAIN", "url": "https://ads.example/" } });
        assert!(event_change("Page.frameNavigated", &child, "MAIN").is_none());
        let anchor = json!({ "frameId": "MAIN", "url": "http://localhost:8765/#part" });
        assert!(matches!(event_change("Page.navigatedWithinDocument", &anchor, "MAIN"), Some(PageChange::Address(ref url)) if url.ends_with("#part")));
        assert!(matches!(event_change("Page.frameStartedLoading", &json!({ "frameId": "MAIN" }), "MAIN"), Some(PageChange::Loading(true))));
        assert!(event_change("Page.frameStoppedLoading", &json!({ "frameId": "CHILD" }), "MAIN").is_none());
        assert!(matches!(event_change("Target.targetCrashed", &json!({}), "MAIN"), Some(PageChange::Closed)));
        assert!(event_change("Page.domContentEventFired", &json!({}), "MAIN").is_none());
        assert!(matches!(event_change("Inspector.targetCrashed", &json!({}), "MAIN"), Some(PageChange::Closed)));
    }

    #[test]
    fn page_dialogs_never_wait_and_only_harmless_ones_are_accepted() {
        assert_eq!(dialog_answer(&json!({ "type": "alert" })), json!({ "accept": true }));
        assert_eq!(dialog_answer(&json!({ "type": "beforeunload" })), json!({ "accept": true }));
        assert_eq!(dialog_answer(&json!({ "type": "confirm" })), json!({ "accept": false }));
        assert_eq!(dialog_answer(&json!({ "type": "prompt" })), json!({ "accept": false }));
    }
}
