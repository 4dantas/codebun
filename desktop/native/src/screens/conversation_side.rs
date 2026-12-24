mod annotation;
mod file_recovery;
mod resources;
mod snippets;

use crate::design::kit;
use crate::conversation::media::{ImageViewer, Media};
use std::time::Duration;

use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use crate::conversation::chat::PreviewState;
use crate::conversation::composer::{AttachmentAnnotationEvent, Composer};
use crate::conversation::chat::browser::BrowserView;
use crate::conversation::chat::changes::{ChangesEvent, SessionChanges};
use crate::conversation::chat::links::FileLink;
use crate::conversation::chat::markdown::source_view;
use crate::conversation::agent::context::{basename, field, is_image};
use crate::conversation::bars::BtwPanel;
use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::design::kit::file_icon;
use crate::screens::files::{DocumentRef, FileTab, Files, open_document, shared_files, toggle_icon_button};
use crate::screens::previews;
use crate::screens::whiteboard::{self, board::Board};
use crate::design::theme::Theme;

enum Body {
    Loading,
    Markdown,
    Document(AnyView),
    Image(Entity<ImageViewer>),
    Text(SharedString),
    Note(SharedString),
}

struct Item {
    path: String,
    line: Option<u32>,
    body: Body,
    source: Option<SharedString>,
    code: bool,
}

const MIN_CHAT_WIDTH: Pixels = px(360.);
const COMPACT_PREVIEW_WIDTH: Pixels = px(440.);
const STACKED_PANEL_HEIGHT_FRACTION: f32 = 0.44;

fn has_source_view(path: &str) -> bool {
    is_markdown(path)
        || matches!(
            previews::kind(std::path::Path::new(path)),
            Some(previews::Kind::Html | previews::Kind::Mermaid | previews::Kind::Table(_))
        )
}

fn folder(path: &str, roots: &[&str]) -> String {
    let parent = path.rsplit_once('/').map_or("", |(parent, _)| parent);
    roots
        .iter()
        .filter_map(|root| {
            let rest = parent.strip_prefix(root.trim_end_matches('/'))?;
            let name = root.trim_end_matches('/').rsplit('/').next().unwrap_or(root);
            Some(format!("{name}{rest}"))
        })
        .min_by_key(String::len)
        .unwrap_or_else(|| parent.to_owned())
}

fn previewable(path: &str) -> bool {
    previews::kind(std::path::Path::new(path)).is_some() || is_image(path) || is_markdown(path)
}

fn has_binary_preview(path: &str) -> bool {
    matches!(previews::kind(std::path::Path::new(path)), Some(previews::Kind::Pdf | previews::Kind::Media(_)))
}

fn is_markdown(path: &str) -> bool {
    path.rsplit_once('.').is_some_and(|(_, ext)| ["md", "mdx", "markdown"].iter().any(|k| ext.eq_ignore_ascii_case(k)))
}

fn fenced(path: &str, text: &str) -> String {
    let longest = text.split(|c| c != '`').map(str::len).max().unwrap_or(0);
    let fence = "`".repeat(longest.max(2) + 1);
    let lang = basename(path).rsplit_once('.').map_or("", |(_, ext)| ext);
    format!("{fence}{lang}\n{text}\n{fence}")
}

#[derive(Clone, Copy, PartialEq)]
enum Section {
    Resources,
    Snippet,
    Changes,
    Browser,
    Preview,
    Whiteboard,
    Annotation(EntityId),
}

pub struct ChatSide {
    model: Entity<Model>,
    conversation: String,
    project_id: String,
    scope_revision: u64,
    changes: Entity<SessionChanges>,
    browser: Entity<BrowserView>,
    section: Option<Section>,
    snippet: Option<snippets::Snippet>,
    resources: resources::ResourceLibrary,
    composer: Entity<Composer>,
    annotations: Vec<annotation::ImageAnnotation>,
    has_changes_tab: bool,
    has_browser_tab: bool,
    items: Vec<Item>,
    files: Option<Entity<Files>>,
    active_markdown: Option<(EntityId, Subscription)>,
    active: usize,
    open: bool,
    maximized: bool,
    tabs_scroll: ScrollHandle,
    pub width: f32,
    copied: bool,
    _subscriptions: Vec<Subscription>,
}

impl ChatSide {
    pub fn new(model: Entity<Model>, composer: Entity<Composer>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let events = cx.subscribe_in(&model, window, |this, model, event: &ModelEvent, window, cx| match event {
            ModelEvent::Changed(changed) => {
                if model.read(cx).store.ui.view != "agent" {
                    this.active_markdown = None;
                }
                if changed.snapshot {
                    this.sync_scope(window, cx);
                }
                if this.open && this.section == Some(Section::Resources) {
                    if changed.transcript {
                        this.refresh_resources(cx);
                    }
                    if changed.snapshot {
                        cx.notify();
                    }
                }
                if this.open && model.read(cx).store.ui.inspector {
                    this.open = false;
                    this.changed(cx);
                }
                this.sync_panel_visibility(cx);
            }
            ModelEvent::Other(name, payload) if name == "agent:snippet" => {
                if field(payload, "conversationId") == this.conversation && model.read(cx).store.ui.view == "agent"
                    && let Some(snippet) = snippets::Snippet::open(payload, &model, window, cx)
                {
                    this.snippet = Some(snippet);
                    this.activate(Section::Snippet, cx);
                }
            }
            ModelEvent::Other(name, payload) if name == "agent:file" => this.follow(payload, false, window, cx),
            ModelEvent::Other(name, payload) if name == "editor:file" => {
                let line = payload["line"].as_u64().map(|line| line as u32);
                this.show(field(payload, "path").to_owned(), line, window, cx);
            }
            ModelEvent::Other(name, payload) if name == "whiteboardRequest" => whiteboard::accept_drawing_request(&this.model, payload, cx),
            ModelEvent::Other(name, payload) if name == "panelShow" => this.show_for_agent(payload, window, cx),
            ModelEvent::Other(name, payload) if name == "agent:whiteboard" => this.toggle_whiteboard(payload["open"] == true, cx),
            ModelEvent::Other(name, payload) if name == "agent:browse" => this.browse(payload["url"].as_str(), window, cx),
            ModelEvent::Other(name, _) if name == "agent:changes" => this.show_changes(cx),
            ModelEvent::Other(name, _) if name == "agent:preview" => {
                if this.open {
                    this.open = false;
                    this.changed(cx);
                } else if let Some(section) = this.section {
                    this.activate(section, cx);
                } else {
                    this.activate(Section::Resources, cx);
                }
            }
            _ => {}
        });
        let changes = cx.new(|cx| SessionChanges::new(model.clone(), previewable, cx));
        let browser = cx.new(|cx| BrowserView::new(model.clone(), window, cx));
        let previews = cx.subscribe_in(&changes, window, |this, _, event: &ChangesEvent, window, cx| match event {
            ChangesEvent::Preview(path) => this.show(path.clone(), None, window, cx),
        });
        let annotation_requests = cx.subscribe_in(&composer, window, |side, _, event, window, cx| match event {
            AttachmentAnnotationEvent::Open(attachment_id) => side.open_annotation(attachment_id, window, cx),
            AttachmentAnnotationEvent::Saved { attachment_id, path } => side.show_saved_annotation(attachment_id, path, window, cx),
        });
        let attachment_changes = cx.observe(&composer, |side, _, cx| side.sync_annotations(cx));
        cx.set_global(PreviewState::default());
        if let Ok(paths) = std::env::var("CODEBUN_UI_PREVIEW") {
            cx.defer_in(window, move |this: &mut Self, window, cx| {
                for path in paths.split(',').filter(|path| !path.is_empty()) {
                    this.show(path.to_owned(), None, window, cx);
                }
            });
        }
        Self {
            conversation: model.read(cx).store.conversation_id().unwrap_or_default().to_owned(),
            project_id: model.read(cx).store.workspace_scope().id().to_owned(),
            scope_revision: 0,
            model,
            changes,
            browser,
            section: None,
            resources: resources::ResourceLibrary::default(),
            composer,
            annotations: Vec::new(),
            has_changes_tab: false,
            has_browser_tab: false,
            snippet: None,
            items: Vec::new(),
            files: None,
            active_markdown: None,
            active: 0,
            open: false,
            maximized: false,
            tabs_scroll: ScrollHandle::new(),
            width: 520.,
            copied: false,
            _subscriptions: vec![events, previews, annotation_requests, attachment_changes],
        }
    }

    fn sync_scope(&mut self, window: &mut Window, cx: &mut Context<Self>) {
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

    fn activate(&mut self, section: Section, cx: &mut Context<Self>) {
        self.section = Some(section);
        self.open = true;
        self.model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.inspector = false));
        self.changed(cx);
    }

    fn show_changes(&mut self, cx: &mut Context<Self>) {
        self.has_changes_tab = true;
        self.activate(Section::Changes, cx);
    }

    fn browse(&mut self, url: Option<&str>, window: &mut Window, cx: &mut Context<Self>) {
        self.has_browser_tab = true;
        self.activate(Section::Browser, cx);
        if let Some(url) = url {
            self.browser.update(cx, |browser, cx| browser.open(url, window, cx));
        }
    }

    fn show_for_agent(&mut self, payload: &Value, window: &mut Window, cx: &mut Context<Self>) {
        if field(payload, "conversationId") != self.conversation {
            return;
        }
        match payload["url"].as_str() {
            Some(url) => self.browse(Some(url), window, cx),
            None => self.follow(payload, true, window, cx),
        }
    }

    fn toggle_whiteboard(&mut self, is_open: bool, cx: &mut Context<Self>) {
        if is_open {
            self.maximized = false;
            self.activate(Section::Whiteboard, cx);
        } else {
            self.changed(cx);
        }
    }

    fn sync_panel_visibility(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let is_chat_shown = store.ui.view == "agent";
        let is_shown = self.open && self.section == Some(Section::Browser) && is_chat_shown;
        let keeps_page = self.open && self.has_browser_tab;
        self.browser.update(cx, |browser, cx| browser.set_shown(is_shown, keeps_page, cx));
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.active = self.active.min(self.items.len().saturating_sub(1));
        let available = [
            (Section::Snippet, self.snippet.is_some()),
            (Section::Preview, !self.items.is_empty()),
            (Section::Whiteboard, whiteboard::docked(&self.model, cx).is_some()),
            (Section::Changes, self.has_changes_tab),
            (Section::Browser, self.has_browser_tab),
            (Section::Resources, true),
        ];
        let active_annotation = self.section.is_some_and(|section| self.annotations.iter().any(|annotation| annotation.section() == section));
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
        cx.set_global(PreviewState { open: self.open, maximized: self.maximized });
        self.reveal_active_tab(cx);
        cx.notify();
    }

    fn reveal_active_tab(&self, cx: &App) {
        let annotations = self.annotations.iter().map(|annotation| annotation.section());
        let strip: Vec<Section> = [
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

    fn follow(&mut self, payload: &Value, is_from_agent: bool, window: &mut Window, cx: &mut Context<Self>) {
        let link = FileLink {
            path: field(payload, "path").to_owned(),
            line: payload["line"].as_u64().map(|line| line as u32),
        };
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
                if is_from_agent && folder {
                    return;
                }
                if !is_from_agent && (folder || !chat) {
                    let document = DocumentRef { path, line: link.line, reveal: folder };
                    return open_document(document, &this.model, cx);
                }
                this.show(path, link.line, window, cx);
            });
        })
        .detach();
    }

    fn show(&mut self, path: String, line: Option<u32>, window: &mut Window, cx: &mut Context<Self>) {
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

    fn load(&mut self, path: String, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(item) = self.items.iter_mut().find(|item| item.path == path) {
            item.source = None;
        }
        if is_markdown(&path) {
            let files = self.files.get_or_insert_with(|| shared_files(self.model.clone(), window, cx));
            if let Some(tab) = files.read(cx).panel_tab(&path).cloned() {
                tab.update(cx, |tab, cx| tab.reload_if_disk_changed(window, cx));
            }
            if let Some(item) = self.items.iter_mut().find(|item| item.path == path) {
                item.body = Body::Markdown;
            }
            return;
        }
        let code = self.items.iter().any(|item| item.path == path && item.code);
        if code {
            self.read_source(path.clone(), cx, |_, _, _| {});
        }
        let body = if let Some(view) = previews::document(&path, self.model.clone(), window, cx) {
            if let Ok(board) = view.clone().downcast::<Board>() {
                board.update(cx, |board, cx| board.set_read_only(true, cx));
            }
            Some(Body::Document(view))
        } else if is_image(&path) {
            Some(Body::Image(ImageViewer::for_sidebar(Media::new(&self.model, &path), cx)))
        } else {
            None
        };
        if let Some(body) = body {
            if let Some(item) = self.items.iter_mut().find(|item| item.path == path) {
                item.body = body;
            }
            return;
        }
        let origin = self.scope_revision;
        let answer = self.model.read(cx).call("fileRead", json!({ "path": path }), cx);
        cx.spawn(async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                if this.scope_revision != origin {
                    return;
                }
                let locale = this.model.read(cx).store.locale().to_owned();
                let Some(item) = this.items.iter_mut().find(|item| item.path == path) else { return };
                if let Ok(file) = &answer
                    && file["binary"] != true
                {
                    item.source = Some(field(file, "text").to_owned().into());
                }
                item.body = match answer {
                    Ok(file) if file["binary"] == true => Body::Note(
                        pick(&locale, "Arquivo binário: prévia de texto indisponível.", "Binary file: text preview unavailable.").into(),
                    ),
                    Ok(file) => Body::Text(fenced(&path, field(&file, "text")).into()),
                    Err(error) => Body::Note(error.into()),
                };
                cx.notify();
            });
        })
        .detach();
    }

    fn close(&mut self, at: usize, cx: &mut Context<Self>) {
        let closed = self.items.remove(at);
        self.release_markdown(&closed, cx);
        if self.active > at {
            self.active -= 1;
        }
        self.changed(cx);
    }

    fn release_markdown(&self, item: &Item, cx: &mut App) {
        if matches!(item.body, Body::Markdown) && let Some(files) = &self.files {
            files.update(cx, |files, cx| files.release_panel_tab(&item.path, cx));
        }
    }

    fn current_markdown(&self, cx: &App) -> Option<Entity<FileTab>> {
        let item = self.items.get(self.active)?;
        self.files.as_ref()?.read(cx).panel_tab(&item.path).cloned().filter(|_| matches!(item.body, Body::Markdown))
    }

    fn prepare_markdown(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(item) = self.items.get(self.active).filter(|item| matches!(item.body, Body::Markdown)) else { return };
        let Some(files) = &self.files else { return };
        let tab = files.update(cx, |files, cx| files.tab_for_path(&item.path, window, cx));
        if self.active_markdown.as_ref().is_some_and(|(observed, _)| *observed == tab.entity_id()) {
            return;
        }
        tab.update(cx, |tab, cx| tab.refresh_preview(cx));
        let changes = cx.observe(&tab, |_, _, cx| cx.notify());
        self.active_markdown = Some((tab.entity_id(), changes));
    }

    fn read_source(
        &mut self,
        path: String,
        cx: &mut Context<Self>,
        then: impl FnOnce(&mut Self, SharedString, &mut Context<Self>) + 'static,
    ) {
        if let Some(tab) = self.current_markdown(cx) {
            if let Some(text) = tab.read(cx).text(cx) {
                then(self, text.into(), cx);
            }
            return;
        }
        if let Some(text) = self.items.iter().find(|item| item.path == path).and_then(|item| item.source.clone()) {
            return then(self, text, cx);
        }
        let origin = self.scope_revision;
        let answer = self.model.read(cx).call("fileRead", json!({ "path": path }), cx);
        cx.spawn(async move |this, cx| {
            let Ok(file) = answer.await else { return };
            if file["binary"] == true {
                return;
            }
            let text: SharedString = field(&file, "text").to_owned().into();
            let _ = this.update(cx, |this, cx| {
                if this.scope_revision != origin {
                    return;
                }
                if let Some(item) = this.items.iter_mut().find(|item| item.path == path) {
                    item.source = Some(text.clone());
                }
                then(this, text, cx);
                cx.notify();
            });
        })
        .detach();
    }

    fn set_code(&mut self, code: bool, cx: &mut Context<Self>) {
        let item = &mut self.items[self.active];
        item.code = code;
        let path = item.path.clone();
        if code && !matches!(item.body, Body::Markdown) {
            self.read_source(path, cx, |_, _, _| {});
        }
        cx.notify();
    }

    fn copy(&mut self, cx: &mut Context<Self>) {
        let path = self.items[self.active].path.clone();
        self.read_source(path, cx, |this, text, cx| {
            cx.write_to_clipboard(ClipboardItem::new_string(text.to_string()));
            this.copied = true;
            cx.notify();
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(1500)).await;
                let _ = this.update(cx, |this, cx| {
                    this.copied = false;
                    cx.notify();
                });
            })
            .detach();
        });
    }

    pub(crate) fn panel_width(&self, window: &Window, cx: &App) -> Pixels {
        let sidebar = if self.model.read(cx).store.ui.sidebar { Theme::global(cx).sidebar_width } else { px(0.) };
        let room = window.viewport_size().width - window.client_inset().unwrap_or_default() * 2. - sidebar - MIN_CHAT_WIDTH;
        px(self.width).min(room).max(px(320.))
    }

    fn panel(&self, theme: &Theme, window: &Window, cx: &mut Context<Self>) -> Div {
        let locale = self.model.read(cx).store.locale().to_owned();
        let locale = locale.as_str();
        let tabs = self.panel_tabs(locale, theme, cx);
        let wide = BtwPanel::wide(window, theme);
        let width = self.panel_width(window, cx);
        let is_compact = wide && !self.maximized && width < COMPACT_PREVIEW_WIDTH;
        let section = match (self.section, self.items.get(self.active)) {
            (Some(Section::Resources), _) => self.resource_home(locale, theme, cx).into_any_element(),
            (Some(Section::Preview), Some(_)) => self.preview(is_compact, locale, theme, cx).into_any_element(),
            (Some(Section::Snippet), _) => self.snippet.as_ref().map_or_else(|| Empty.into_any_element(), |snippet| snippet.body.clone().into_any_element()),
            (Some(Section::Browser), _) => self.browser.clone().into_any_element(),
            (Some(Section::Whiteboard), _) => whiteboard::docked(&self.model, cx).map_or_else(|| Empty.into_any_element(), IntoElement::into_any_element),
            (Some(Section::Annotation(board_id)), _) => self.annotation_panel(board_id, locale, theme, cx).into_any_element(),
            (Some(Section::Changes), _) => self.changes.clone().into_any_element(),
            _ => Empty.into_any_element(),
        };
        div()
            .flex_shrink_0()
            .flex()
            .flex_col()
            .bg(theme.surface)
            .map(|panel| match (self.maximized, wide) {
                (true, _) => panel.size_full(),
                (false, true) => panel.h_full().w(width),
                (false, false) => panel.size_full().border_b_1().border_color(theme.line_subtle),
            })
            .child(tabs)
            .child(div().flex_1().min_h_0().flex().flex_col().overflow_hidden().child(section))
    }

    fn preview(&self, is_compact: bool, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let item = &self.items[self.active];
        let title = (!is_compact || !has_source_view(&item.path)).then(|| self.preview_title(item, theme, cx));
        let header = Media::new(&self.model, &item.path).with_menu(self.preview_header(title, locale, theme, cx).id("preview-header"));
        let body = self.preview_body(item, locale, theme, cx);
        div()
            .size_full()
            .flex()
            .flex_col()
            .child(header)
            .child(div().flex_1().min_h_0().overflow_hidden().child(body))
    }

    fn preview_title(&self, item: &Item, theme: &Theme, cx: &App) -> Div {
        let store = &self.model.read(cx).store;
        let roots: Vec<&str> = store
            .snapshot
            .pointer("/conversation/workspace/folders")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(|folder| folder["path"].as_str())
            .collect();
        let name = basename(&item.path);
        div()
            .flex()
            .flex_1()
            .min_w_0()
            .items_center()
            .gap(px(8.))
            .child(file_icon(name, theme.icon.md, theme))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .min_w_0()
                    .child(
                        div()
                            .truncate()
                            .text_size(theme.text_sm.size)
                            .line_height(theme.text_sm.line)
                            .font_weight(FontWeight::MEDIUM)
                            .text_color(theme.fg)
                            .child(name.to_owned()),
                    )
                    .child(
                        div()
                            .truncate()
                            .text_size(theme.text_xs.size)
                            .line_height(theme.text_xs.line)
                            .text_color(theme.subtle)
                            .child(folder(&item.path, &roots)),
                    ),
            )
    }

    fn preview_header(&self, title: Option<Div>, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let item = &self.items[self.active];
        let (path, line) = (item.path.clone(), item.line);
        let button = |id: &'static str, glyph: &str, label: &'static str| kit::icon_button(id, glyph, label, theme);
        let is_compact = title.is_none();
        let switch = has_source_view(&item.path).then(|| {
            let choices = [
                (false, "preview-mode-preview", "Eye", pick(locale, "Prévia", "Preview")),
                (true, "preview-mode-code", "FileCode", pick(locale, "Código", "Code")),
            ];
            div().flex().flex_shrink_0().gap(px(2.)).children(choices.map(|(code, id, glyph, label)| {
                toggle_icon_button(id, glyph, label, item.code == code, theme)
                    .on_click(cx.listener(move |this, _, _, cx| this.set_code(code, cx)))
            }))
        });
        let contents = self.current_markdown(cx).map(|tab| tab.update(cx, |tab, cx| tab.panel_buttons(!item.code, theme, cx)));
        let attachment_path = item.path.clone();
        let attach = button("preview-attach", "Paperclip", pick(locale, "Anexar ao rascunho", "Attach to draft"))
            .on_click(cx.listener(move |this, _, _, cx| {
                crate::conversation::agent::signal(&this.model, "attachFile", json!({
                    "conversationId": this.conversation, "path": attachment_path,
                }), cx);
            }));
        let copy = (!matches!(item.body, Body::Image(_) | Body::Note(_)) && !has_binary_preview(&item.path)).then(|| {
            let (glyph, label) =
                if self.copied { ("Check", pick(locale, "Copiado", "Copied")) } else { ("Copy", pick(locale, "Copiar conteúdo", "Copy contents")) };
            button("preview-copy", glyph, label).on_click(cx.listener(|this, _, _, cx| this.copy(cx)))
        });
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(6.))
            .h(if is_compact { theme.control.lg } else { theme.control.lg + theme.text_xs.line })
            .border_b_1()
            .border_color(theme.line_subtle)
            .pl(px(12.))
            .pr(px(8.))
            .children(title)
            .children(switch)
            .children(contents)
            .when(is_compact, |header| header.child(div().flex_1()))
            .child(div().flex().flex_shrink_0().items_center().gap(px(2.)).child(attach).children(copy)
                .child(button("preview-open", "ExternalLink", pick(locale, "Abrir em Arquivos", "Open in Files")).on_click(
                    cx.listener(move |this, _, _, cx| {
                        let document = DocumentRef { path: path.clone(), line, reveal: false };
                        open_document(document, &this.model, cx);
                    }),
                ))
                .child(button("preview-reload", "RefreshCw", pick(locale, "Recarregar", "Reload")).on_click(cx.listener(
                    |this, _, window, cx| {
                        let path = this.items[this.active].path.clone();
                        this.load(path, window, cx);
                        cx.notify();
                    },
                ))))
    }

    fn panel_tabs(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let snippet = self.snippet.as_ref().map(|snippet| self.section_tab(Section::Snippet, snippet.icon, snippet.title(locale), theme, cx));
        let changes = self.has_changes_tab.then(|| self.section_tab(Section::Changes, "GitCompareArrows", pick(locale, "Alterações", "Changes"), theme, cx));
        let browser = self.has_browser_tab.then(|| self.section_tab(Section::Browser, "Globe", pick(locale, "Navegador", "Browser"), theme, cx));
        let board = whiteboard::docked(&self.model, cx).is_some().then(|| self.section_tab(Section::Whiteboard, "PenTool", pick(locale, "Quadro", "Whiteboard"), theme, cx));
        let files: Vec<AnyElement> = (0..self.items.len()).map(|index| self.file_tab(index, locale, theme, cx)).collect();
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(4.))
            .h(theme.control.lg)
            .px(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(kit::focusable_choice(
                panel_tab("panel-resources".into(), self.section == Some(Section::Resources), theme)
                    .px(px(8.))
                    .child(kit::icon("LayoutGrid", theme.icon.sm, theme.accent))
                    .when(self.section == Some(Section::Resources), |tab| tab.child(pick(locale, "Recursos", "Resources"))),
                pick(locale, "Recursos da conversa", "Conversation resources"), self.section == Some(Section::Resources), theme,
            ).tooltip(crate::design::key_badge::plain_tooltip(pick(locale, "Recursos da conversa", "Conversation resources")))
                .on_click(cx.listener(|this, _, _, cx| this.activate(Section::Resources, cx))))
            .child(
                div()
                    .id("preview-tabs")
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .px(px(8.))
                    .overflow_x_scroll()
                    .track_scroll(&self.tabs_scroll)
                    .children(snippet)
                    .children(changes)
                    .children(browser)
                    .children(board)
                    .children(self.annotations.iter().map(|annotation| self.section_tab(annotation.section(), "PenTool", annotation.name.clone(), theme, cx)))
                    .children(files),
            )
            .child(self.panel_controls(locale, theme, cx))
    }

    fn section_tab(&self, section: Section, glyph: &str, label: impl Into<SharedString>, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let id: SharedString = match section {
            Section::Resources => "panel-resources".into(),
            Section::Snippet => "panel-snippet".into(),
            Section::Changes => "panel-changes".into(),
            Section::Browser => "panel-browser".into(),
            Section::Preview => "panel-preview".into(),
            Section::Whiteboard => "panel-whiteboard".into(),
            Section::Annotation(board_id) => format!("panel-annotation-{board_id}").into(),
        };
        let locale = self.model.read(cx).store.locale();
        let close_label = match section {
            Section::Whiteboard => pick(locale, "Fechar quadro", "Close whiteboard"),
            _ => pick(locale, "Fechar aba", "Close tab"),
        };
        panel_tab(id.clone().into(), self.section == Some(section), theme)
            .pl(px(8.))
            .pr(px(2.))
            .child(kit::icon(glyph, theme.icon.sm, theme.muted))
            .child(label.into())
            .on_click(cx.listener(move |this, _, _, cx| this.activate(section, cx)))
            .child(kit::icon_button(SharedString::from(format!("{id}-close")), "X", close_label, theme).on_click(cx.listener(
                move |this, _, window, cx| {
                    cx.stop_propagation();
                    this.close_section(section, window, cx);
                },
            )))
    }

    fn close_section(&mut self, section: Section, window: &mut Window, cx: &mut Context<Self>) {
        match section {
            Section::Snippet => self.snippet = None,
            Section::Changes => self.has_changes_tab = false,
            Section::Browser => {
                self.has_browser_tab = false;
                self.browser.update(cx, |browser, cx| browser.reset(window, cx));
            }
            Section::Annotation(_) => self.annotations.retain(|annotation| annotation.section() != section),
            Section::Whiteboard => whiteboard::close_dock(&self.model, cx),
            Section::Resources | Section::Preview => return,
        }
        self.changed(cx);
    }

    fn file_tab(&self, index: usize, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let name = basename(&self.items[index].path).to_owned();
        let tab = panel_tab(("preview-tab", index).into(), self.section == Some(Section::Preview) && index == self.active, theme)
            .pl(px(8.))
            .pr(px(2.))
            .child(file_icon(&name, theme.icon.sm, theme))
            .child(name)
            .on_click(cx.listener(move |this, _, _, cx| {
                this.active = index;
                this.activate(Section::Preview, cx);
            }))
            .child(kit::icon_button(("preview-close", index), "X", pick(locale, "Fechar", "Close"), theme).on_click(cx.listener(
                move |this, _, _, cx| {
                    cx.stop_propagation();
                    this.close(index, cx);
                },
            )));
        Media::new(&self.model, &self.items[index].path).with_menu(tab)
    }

    fn panel_controls(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (maximize_glyph, maximize_label) = match self.maximized {
            true => ("Minimize2", pick(locale, "Restaurar tamanho", "Restore size")),
            false => ("Maximize2", pick(locale, "Maximizar", "Maximize")),
        };
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(2.))
            .child(kit::icon_button("preview-max", maximize_glyph, maximize_label, theme).on_click(cx.listener(|this, _, _, cx| {
                this.maximized = !this.maximized;
                this.changed(cx);
            })))
            .child(kit::icon_button("preview-hide", "X", pick(locale, "Fechar painel", "Close panel"), theme).on_click(cx.listener(
                |this, _, _, cx| {
                    this.open = false;
                    this.changed(cx);
                },
            )))
    }

    fn preview_body(&self, item: &Item, locale: &str, theme: &Theme, cx: &App) -> AnyElement {
        let text_view = |text: String| {
            div()
                .size_full()
                .p(px(12.))
                .text_size(theme.text_sm.size)
                .child(source_view(SharedString::from(format!("source:{}", item.path)), text.into(), &self.model).scrollable(true))
                .into_any_element()
        };
        match (&item.body, item.code, &item.source) {
            (Body::Markdown, _, _) => {
                let Some(tab) = self.current_markdown(cx) else { return Empty.into_any_element() };
                if item.code && let Some(text) = tab.read(cx).text(cx) {
                    return text_view(fenced(&item.path, &text));
                }
                tab.into_any_element()
            }
            (_, true, Some(source)) => text_view(fenced(&item.path, source)),
            (_, true, None) | (Body::Loading, _, _) => note(pick(locale, "Carregando…", "Loading…").into(), theme).into_any_element(),
            (Body::Note(text), _, _) => note(text.clone(), theme).into_any_element(),
            (Body::Document(view), _, _) => div().size_full().child(view.clone()).into_any_element(),
            (Body::Image(viewer), _, _) => viewer.clone().into_any_element(),
            (Body::Text(text), _, _) => text_view(text.to_string()),
        }
    }
}

fn select_section(current: Option<Section>, available: &[(Section, bool)]) -> Option<Section> {
    current.filter(|section| available.contains(&(*section, true)))
        .or_else(|| available.iter().find_map(|(section, is_open)| is_open.then_some(*section)))
}

fn tab_position(active_section: Option<Section>, strip: &[Section], file_count: usize, active_file: usize) -> Option<usize> {
    match active_section? {
        Section::Preview => (active_file < file_count).then_some(strip.len() + active_file),
        section => strip.iter().position(|shown| *shown == section),
    }
}

fn panel_tab(id: ElementId, is_active: bool, theme: &Theme) -> Stateful<Div> {
    div()
        .id(id)
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(6.))
        .h(theme.control.sm)
        .rounded(theme.radius_md)
        .border_1()
        .border_color(if is_active { theme.line } else { theme.surface })
        .text_size(theme.text_xs.size)
        .text_color(if is_active { theme.fg } else { theme.muted })
        .when(is_active, |tab| tab.bg(theme.app))
        .when(!is_active, |tab| tab.hover(|style| style.bg(theme.hover)))
        .cursor_pointer()
}

fn note(text: SharedString, theme: &Theme) -> Div {
    div().p(px(16.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(text)
}

impl Render for ChatSide {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        if self.open && self.section == Some(Section::Preview) {
            self.prepare_markdown(window, cx);
        }
        let preview = self.open.then(|| self.panel(&theme, window, cx));
        let wide = BtwPanel::wide(window, &theme);
        div()
            .flex()
            .flex_shrink_0()
            .map(|side| if wide { side.h_full() } else { side.w_full().flex_col() })
            .when(self.open && !wide && !self.maximized, |side| {
                side.flex_shrink_1().min_h(theme.control.lg).h(relative(STACKED_PANEL_HEIGHT_FRACTION)).max_h(px(self.width))
            })
            .when(self.open && self.maximized, |side| side.flex_1())
            .children(preview)
    }
}

#[cfg(test)]
mod tests {
    use super::{ChatSide, Composer, Model, ModelEvent, Section, Theme, fenced, folder, has_source_view, previewable, select_section, tab_position};
    use crate::host::bridge::Bridge;
    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::{Value, json};
    use std::time::Duration;

    #[test]
    fn the_tab_strip_reveals_the_active_tab() {
        let strip = [Section::Changes, Section::Browser];
        assert_eq!(tab_position(Some(Section::Browser), &strip, 3, 0), Some(1));
        assert_eq!(tab_position(Some(Section::Preview), &strip, 3, 2), Some(4));
        assert_eq!(tab_position(Some(Section::Preview), &strip, 0, 0), None);
        assert_eq!(tab_position(Some(Section::Resources), &strip, 3, 0), None);
    }

    #[test]
    fn asking_the_agent_from_the_editor_opens_that_file_beside_the_chat() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"conversation": {"id": "first"}}));
            let (_, side) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
                cx.new(|cx| ChatSide::new(model.clone(), composer, window, cx))
            })
            .unwrap();
            model.update(cx, |_, cx| cx.emit(ModelEvent::Other("editor:file".into(), json!({"path": "/outside/a.rs", "line": 7}))));
            cx.spawn(async move |cx| {
                cx.update(|cx| {
                    let side = side.read(cx);
                    assert!(side.open && side.section == Some(Section::Preview));
                    assert_eq!((side.items[side.active].path.as_str(), side.items[side.active].line), ("/outside/a.rs", Some(7)));
                    cx.quit();
                })
            })
            .detach();
        });
    }

    #[test]
    fn changing_projects_closes_the_image_panel_even_with_the_same_conversation_id() {
        use crate::host::store::Changed;

        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            let set_workspace = |model: &mut Model, project, folder| {
                model.store.snapshot = json!({"conversation": {
                    "id": "same", "workspace": {"id": project, "activeRootId": folder}
                }});
            };
            model.update(cx, |model, _| set_workspace(model, "first", "one"));
            let (_, side) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                let composer = cx.new(|cx| Composer::new(model.clone(), window, cx));
                cx.new(|cx| ChatSide::new(model.clone(), composer, window, cx))
            }).unwrap();
            model.update(cx, |_, cx| cx.emit(ModelEvent::Other("editor:file".into(), json!({"path": "/clipboard/image.png"}))));
            cx.spawn(async move |cx| {
                let select_folder = |project, folder, cx: &mut gpui_kit::App| model.update(cx, |model, cx| {
                    set_workspace(model, project, folder);
                    cx.emit(ModelEvent::Changed(Changed { snapshot: true, ..Default::default() }));
                });
                cx.update(|cx| select_folder("first", "two", cx));
                cx.update(|cx| {
                    assert!(side.read(cx).open && side.read(cx).items.len() == 1);
                    select_folder("second", "two", cx);
                });
                cx.update(|cx| {
                    let panel = side.read(cx);
                    assert!(!panel.open && !panel.maximized && panel.items.is_empty());
                    assert!(!cx.global::<super::PreviewState>().open);
                    cx.quit();
                });
            }).detach();
        });
    }

    #[test]
    fn closing_a_tab_selects_an_open_tab_or_leaves_the_panel_empty() {
        let available = [(Section::Preview, true), (Section::Changes, false), (Section::Browser, true)];
        assert!(select_section(Some(Section::Browser), &available) == Some(Section::Browser));
        assert!(select_section(Some(Section::Changes), &available) == Some(Section::Preview));
        assert!(select_section(Some(Section::Preview), &[(Section::Changes, false), (Section::Browser, false)]).is_none());
    }

    #[test]
    fn rich_files_open_beside_the_chat_and_code_is_fenced() {
        assert!(previewable("/p/a.pdf") && previewable("/p/README.md") && previewable("/p/x.PNG"));
        assert!(previewable("/p/voz.wav") && previewable("/p/movie.mp4"));
        assert!(!has_source_view("/p/voz.wav") && !has_source_view("/p/movie.mp4"));
        assert!(!previewable("/p/a.rs"));
        assert_eq!(fenced("/p/a.rs", "x ``` y"), "````rs\nx ``` y\n````");
    }

    #[test]
    fn the_header_names_the_folder_from_its_root_and_offers_code_where_it_differs() {
        assert_eq!(folder("/w/app/docs/a.md", &["/w/app", "/w"]), "app/docs");
        assert_eq!(folder("/w/app/a.md", &["/w/app/"]), "app");
        assert_eq!(folder("/tmp/x/a.md", &["/w/app"]), "/tmp/x");
        assert!(has_source_view("/p/README.md") && has_source_view("/p/a.html") && has_source_view("/p/t.csv"));
        assert!(!has_source_view("/p/a.pdf") && !has_source_view("/p/x.png") && !has_source_view("/p/a.rs"));
    }
}
