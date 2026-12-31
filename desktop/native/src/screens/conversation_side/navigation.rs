use super::*;

impl ChatSide {
    pub(super) fn sync_scope(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let workspace = store.workspace_scope();
        let conversation = store.conversation_id().unwrap_or_default();
        let did_switch_project = workspace.id() != self.project_id;
        if !did_switch_project && conversation == self.conversation {
            return;
        }
        self.project_id = workspace.id().to_owned();
        self.conversation = conversation.to_owned();
        self.scope_revision += 1;
        self.discard_question_preview();
        if did_switch_project {
            self.open = false;
        }
        whiteboard::discard_pending_drawings(&self.model, cx);
        self.resources = resources::ResourceLibrary::default();
        self.section = Some(Section::Resources);
        self.active_markdown = None;
        for tab in std::mem::take(&mut self.items) {
            self.release_markdown(&tab, cx);
        }
        self.active = 0;
        self.copied = false;
        self.snippet = None;
        self.annotations.clear();
        self.has_changes_tab = false;
        self.has_browser_tab = false;
        self.browser.update(cx, |browser, cx| browser.reset(window, cx));
        self.changed(cx);
    }

    pub(super) fn activate(&mut self, section: Section, cx: &mut Context<Self>) {
        self.section = Some(section);
        self.open = true;
        self.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.inspector = false));
        self.changed(cx);
    }

    pub(super) fn show_changes(&mut self, cx: &mut Context<Self>) {
        self.has_changes_tab = true;
        self.activate(Section::Changes, cx);
    }

    pub(super) fn browse(&mut self, url: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        self.has_browser_tab = true;
        self.activate(Section::Browser, cx);
        if let Some(url) = url {
            self.browser.update(cx, |browser, cx| browser.open(url, window, cx));
        }
    }

    pub(super) fn show_for_agent(&mut self, payload: &Value, window: &mut Window, cx: &mut Context<Self>) {
        if field(payload, "conversationId") != self.conversation {
            return;
        }
        match payload["url"].as_str() {
            Some(url) => self.browse(Some(url), window, cx),
            None => self.follow(payload, true, window, cx),
        }
    }

    pub(super) fn toggle_whiteboard(&mut self, is_open: bool, cx: &mut Context<Self>) {
        if is_open {
            self.maximized = false;
            self.activate(Section::Whiteboard, cx);
        } else {
            self.changed(cx);
        }
    }

    pub(super) fn sync_panel_visibility(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let is_chat_shown = store.ui.view == "agent";
        let is_shown = self.open && self.section == Some(Section::Browser) && is_chat_shown;
        let keeps_page = self.open && self.has_browser_tab;
        self.browser.update(cx, |browser, cx| browser.set_shown(is_shown, keeps_page, cx));
    }

    pub(super) fn changed(&mut self, cx: &mut Context<Self>) {
        self.active = self.active.min(self.items.len().saturating_sub(1));
        let available = [
            (Section::Snippet, self.snippet.is_some()),
            (Section::Preview, !self.items.is_empty()),
            (Section::Whiteboard, whiteboard::docked(&self.model, cx).is_some()),
            (Section::Changes, self.has_changes_tab),
            (Section::Browser, self.has_browser_tab),
            (Section::Question, self.question_tab.is_some()),
            (Section::Resources, true),
        ];
        let active_annotation =
            self.section.is_some_and(|section| self.annotations.iter().any(|annotation| annotation.section() == section));
        if !active_annotation {
            self.section = select_section(self.section, &available);
        }
        if self.section.is_none() {
            self.open = false;
        }
        self.maximized &= self.open;
        if self.open && self.section == Some(Section::Resources) {
            self.refresh_resources(cx);
        }
        let are_changes_visible = self.open && self.section == Some(Section::Changes);
        self.changes.update(cx, |changes, cx| changes.set_visible(are_changes_visible, cx));
        self.sync_panel_visibility(cx);
        let preview = PreviewState { open: self.open, maximized: self.maximized };
        if cx.try_global::<PreviewState>() != Some(&preview) {
            cx.set_global(preview);
        }
        self.reveal_active_tab(cx);
        cx.notify();
    }

    pub(super) fn reveal_active_tab(&self, cx: &App) {
        let annotations = self.annotations.iter().map(|annotation| annotation.section());
        let strip: Vec<Section> = [
            (Section::Question, self.question_tab.is_some()),
            (Section::Snippet, self.snippet.is_some()),
            (Section::Changes, self.has_changes_tab),
            (Section::Browser, self.has_browser_tab),
            (Section::Whiteboard, whiteboard::docked(&self.model, cx).is_some()),
        ]
        .into_iter()
        .filter_map(|(section, is_shown)| is_shown.then_some(section))
        .chain(annotations)
        .collect();
        if let Some(position) = tab_position(self.section, &strip, self.items.len(), self.active) {
            self.tabs_scroll.scroll_to_item(position);
        }
    }

    pub(super) fn follow(&mut self, payload: &Value, is_from_agent: bool, window: &mut Window, cx: &mut Context<Self>) {
        let link = FileLink { path: field(payload, "path").to_owned(), line: payload["line"].as_u64().map(|line| line as u32) };
        let chat = self.model.read(cx).store.ui.view == "agent";
        let store = &self.model.read(cx).store;
        let mut input = json!({ "path": link.path });
        if let Some(root) = store.snapshot.pointer("/conversation/workspace/activeRootId").and_then(Value::as_str) {
            input["rootId"] = root.into();
        }
        let answer = self.model.read(cx).call("fileResolve", input, cx);
        let origin = self.scope_revision;
        cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                if this.scope_revision != origin {
                    return;
                }
                let found = match answer {
                    Ok(found) if found.is_object() => found,
                    Ok(_) if is_from_agent => {
                        let locale = this.model.read(cx).store.locale();
                        let title = pick(locale, "Prévia indisponível", "Preview unavailable");
                        return crate::conversation::agent::toast(format!("{title} · {}", link.path), window, cx);
                    }
                    Ok(_) => return this.offer_to_locate_file(link, window, cx),
                    Err(error) => return crate::conversation::agent::toast(error, window, cx),
                };
                let path = field(&found, "path").to_owned();
                let folder = found["directory"] == true;
                if !is_from_agent && (folder || !chat) {
                    let document = DocumentRef { path, line: link.line, reveal: folder };
                    open_document(document, &this.model, cx);
                } else if !folder {
                    this.show(path, link.line, window, cx);
                }
            });
        })
        .detach();
    }

    pub(super) fn show(&mut self, path: String, line: Option<u32>, window: &mut Window, cx: &mut Context<Self>) {
        let at = match self.items.iter().position(|item| item.path == path) {
            Some(at) => {
                self.items[at].line = line;
                at
            }
            None => {
                self.items.push(Item { path: path.clone(), line, body: Body::Loading, source: None, code: false });
                self.items.len() - 1
            }
        };
        self.active = at;
        self.maximized = false;
        self.load(path, window, cx);
        self.activate(Section::Preview, cx);
    }
}
