mod events;
mod source_preview;
mod navigation;
mod tabs;

mod annotation;
mod file_recovery;
mod questions;
mod resources;
mod snippets;

use crate::screens::files::IconToggle;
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
const MIN_QUESTION_CHAT_WIDTH: Pixels = px(520.);
const COMPACT_PREVIEW_WIDTH: Pixels = px(440.);
const STACKED_PANEL_HEIGHT_FRACTION: f32 = 0.44;
const STACKED_QUESTION_HEIGHT_FRACTION: f32 = 0.35;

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
    Question,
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
    question_tab: Option<questions::QuestionTab>,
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

struct SectionTab<'a, Label> {
    section: Section,
    glyph: &'a str,
    label: Label,
}

impl ChatSide {
    pub fn new(model: Entity<Model>, composer: Entity<Composer>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let events = cx.subscribe_in(&model, window, Self::on_model_event);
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
        let mut subscriptions = vec![events, previews, annotation_requests, attachment_changes];
        if let Some(dialogs) = crate::shell::dialogs::Dialogs::in_window(window, cx) {
            subscriptions.push(cx.subscribe(&dialogs, Self::on_question_preview));
        }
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
            question_tab: None,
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
            _subscriptions: subscriptions,
        }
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
        self.request_source(path, cx);
    }

    fn request_source(&mut self, path: String, cx: &mut Context<Self>) {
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
                let height = if self.shows_question_preview() { STACKED_QUESTION_HEIGHT_FRACTION } else { STACKED_PANEL_HEIGHT_FRACTION };
                side.flex_shrink_1().min_h(theme.control.lg).h(relative(height)).max_h(px(self.width))
            })
            .when(self.open && self.maximized, |side| side.flex_1())
            .children(preview)
    }
}

#[cfg(test)]
mod tests;
