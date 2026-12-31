use super::*;
use crate::host::store::Changed;

impl ChatSide {
    pub(super) fn on_model_event(
        &mut self,
        model: &Entity<Model>,
        event: &ModelEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            ModelEvent::Changed(changed) => self.sync_changes(model, changed, window, cx),
            ModelEvent::Other(name, payload) => match name.as_str() {
                "agent:snippet" => {
                    if field(payload, "conversationId") == self.conversation
                        && model.read(cx).store.ui.view == "agent"
                        && let Some(snippet) = snippets::Snippet::open(payload, model, window, cx)
                    {
                        self.snippet = Some(snippet);
                        self.activate(Section::Snippet, cx);
                    }
                }
                "agent:file" => self.follow(payload, false, window, cx),
                "editor:file" => {
                    let line = payload["line"].as_u64().map(|line| line as u32);
                    self.show(field(payload, "path").to_owned(), line, window, cx);
                }
                "whiteboardRequest" => whiteboard::accept_drawing_request(&self.model, payload, cx),
                "panelShow" => self.show_for_agent(payload, window, cx),
                "agent:whiteboard" => self.toggle_whiteboard(payload["open"] == true, cx),
                "agent:browse" => self.browse(payload["url"].as_str(), window, cx),
                "agent:changes" => self.show_changes(cx),
                "agent:preview" => {
                    if self.open {
                        self.open = false;
                        self.changed(cx);
                    } else if let Some(section) = self.section {
                        self.activate(section, cx);
                    } else {
                        self.activate(Section::Resources, cx);
                    }
                }
                _ => {}
            },
            _ => {}
        }
    }

    fn sync_changes(&mut self, model: &Entity<Model>, changed: &Changed, window: &mut Window, cx: &mut Context<Self>) {
        if model.read(cx).store.ui.view != "agent" {
            self.active_markdown = None;
        }
        if changed.snapshot {
            self.sync_scope(window, cx);
        }
        if self.open && self.section == Some(Section::Resources) {
            if changed.transcript {
                self.refresh_resources(cx);
            }
            if changed.snapshot {
                cx.notify();
            }
        }
        if self.open && model.read(cx).store.ui.inspector {
            self.open = false;
            self.changed(cx);
        }
        self.sync_panel_visibility(cx);
    }
}
