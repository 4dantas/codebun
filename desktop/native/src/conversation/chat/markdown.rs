mod caret;
mod document;
mod file_reach;
mod frames;
mod formula;
mod images;
mod scan;
mod style;
#[cfg(test)]
mod tests;

use std::cell::Cell;
use std::rc::Rc;
use std::sync::{Arc, OnceLock};

use gpui_kit::base::text::{
    InlineElement, InlineRenderContext, MarkdownExtensions, MarkdownNode, MarkdownParseContext,
    MarkdownPlugin, RenderedText, TextView, TextViewState, markdown_ast::Node,
};
use gpui_kit::component::{WindowExt as _, notification::Notification};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::conversation::chat::links::{link_code_paths, parse_file_link};
pub(crate) use file_reach::reachable_sources;
pub(crate) use document::MarkdownDocument;
use crate::design::measured::Measured;
use crate::host::model::Model;
use crate::design::theme::Theme;


pub struct MarkdownView {
    body: Entity<TextViewState>,
    model: Option<WeakEntity<Model>>,
    scan: scan::Scan,
    padded: bool,
    stale: bool,
    extensions: MarkdownExtensions,
    writing: bool,
    parsed: RenderedText,
    _parsed: Subscription,
    head: Option<Head>,
    merging: bool,
    are_file_links_asked: bool,
}

const HEAD_FREEZE_STEP_BYTES: usize = 1536;

struct Head {
    view: Entity<Frozen>,
    panel: Measured,
    state: Entity<TextViewState>,
    asked: usize,
    asked_lengths: Vec<(usize, usize)>,
    shown: usize,
    drawn: Rc<Cell<bool>>,
    _parsed: Subscription,
}

struct Frozen {
    state: Entity<TextViewState>,
    model: Option<WeakEntity<Model>>,
    extensions: MarkdownExtensions,
    ordered: bool,
    drawn: Rc<Cell<bool>>,
}

impl Render for Frozen {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.drawn.set(true);
        let view = text_view(&self.state, self.model.clone(), &self.extensions, self.ordered, window, cx);
        div().w_full().child(view)
    }
}

impl Head {
    fn element(&self) -> AnyElement {
        div()
            .w_full()
            .when(self.shown > 0, |this| this.mb(px(style::BLOCK_GAP)))
            .child(self.panel.element())
            .into_any_element()
    }
}

pub struct Reparsed;

impl EventEmitter<Reparsed> for MarkdownView {}

impl MarkdownView {
    pub fn new(text: &str, cx: &mut Context<Self>) -> Self {
        let body = cx.new(|cx| TextViewState::markdown(&link_code_paths(text), cx));
        let host = frames::Host {
            view: body.entity_id(),
            model: None,
            document: None,
        };
        let parsed = body.read(cx).rendered_text();
        let _parsed = cx.observe(&body, |this: &mut Self, body, cx| {
            let text = body.read(cx).rendered_text();
            if text != this.parsed {
                this.parsed = text;
                this.merged(cx);
                cx.emit(Reparsed);
            }
        });
        Self {
            body,
            model: None,
            scan: scan::Scan::new(text),
            padded: false,
            stale: false,
            extensions: framed_extensions(host),
            writing: false,
            parsed,
            _parsed,
            head: None,
            merging: false,
            are_file_links_asked: false,
        }
    }

    pub fn with_model(mut self, model: &Entity<Model>) -> Self {
        self.model = Some(model.downgrade());
        self.extensions = framed_extensions(frames::Host {
            view: self.body.entity_id(),
            model: self.model.clone(),
            document: None,
        });
        self
    }

    pub fn selected_text(&self, cx: &App) -> String {
        self.body.read(cx).selected_text()
    }

    pub fn set_writing(&mut self, writing: bool, cx: &mut Context<Self>) {
        if self.writing != writing {
            self.writing = writing;
            if !writing {
                self.unfreeze();
            }
            if !writing && self.stale {
                self.parse_whole(cx);
            } else {
                self.send(cx);
            }
        }
    }

    pub fn set_text(&mut self, text: &str, cx: &mut Context<Self>) {
        if self.scan.text == text {
            return;
        }
        self.are_file_links_asked = false;
        let change = self.scan.update(text);
        if change == scan::Change::Replaced || self.scan.definition {
            self.unfreeze();
        }
        match change {
            scan::Change::Appended { line: true } if self.scan.definition => self.parse_whole(cx),
            change => {
                self.stale = self.scan.definition && change != scan::Change::Replaced;
                self.freeze(cx);
                self.send(cx);
            }
        }
    }

    fn freeze(&mut self, cx: &mut Context<Self>) {
        let split = self.scan.split;
        if !self.writing || self.merging || self.scan.definition || split < HEAD_FREEZE_STEP_BYTES {
            return;
        }
        if self.head.is_none() {
            self.head = Some(self.new_head(cx));
        }
        let ordered = self.scan.ordered;
        let Some(head) = &mut self.head else { return };
        let rest = self.scan.text.len() - split;
        if head.drawn.get() && split >= head.asked + HEAD_FREEZE_STEP_BYTES && rest <= caret::MAX_BYTES {
            head.asked = split;
            let text = link_code_paths(&self.scan.text[..split]);
            head.asked_lengths.push((text.len(), split));
            head.state.update(cx, |state, cx| state.set_text(&text, cx));
        }
        head.view.update(cx, |frozen, cx| {
            if frozen.ordered != ordered {
                frozen.ordered = ordered;
                cx.notify();
            }
        });
    }

    fn new_head(&self, cx: &mut Context<Self>) -> Head {
        let head_view = cx.new(|cx| TextViewState::markdown("", cx));
        let drawn = Rc::new(Cell::new(false));
        let extensions = framed_extensions(frames::Host {
            view: head_view.entity_id(),
            model: self.model.clone(),
            document: None,
        });
        let view = cx.new(|_| Frozen {
            state: head_view.clone(),
            model: self.model.clone(),
            extensions,
            ordered: self.scan.ordered,
            drawn: drawn.clone(),
        });
        let _parsed = cx.observe(&head_view, |this: &mut Self, head_view, cx| {
            let parsed = head_view.read(cx).rendered_text().source().len();
            this.head_parsed(parsed, cx);
        });
        let panel = Measured::new(view.clone(), cx);
        Head { view, panel, state: head_view, asked: 0, asked_lengths: Vec::new(), shown: 0, drawn, _parsed }
    }

    fn head_parsed(&mut self, parsed: usize, cx: &mut Context<Self>) {
        let Some(head) = &mut self.head else { return };
        let asked = head.asked_lengths.iter().find(|(linked, _)| *linked == parsed);
        let shown = match asked {
            Some(&(_, raw)) => raw,
            None if parsed == 0 => 0,
            None => return,
        };
        if self.merging || shown == head.shown {
            return;
        }
        head.shown = shown;
        head.panel.reset();
        self.send(cx);
        cx.emit(Reparsed);
        cx.notify();
    }

    fn ask_where_file_links_lead(&mut self, cx: &mut Context<Self>) {
        if self.writing || self.are_file_links_asked {
            return;
        }
        let Some(model) = self.model.as_ref().and_then(WeakEntity::upgrade) else { return };
        self.are_file_links_asked = true;
        file_reach::ask_where_file_links_lead(&self.scan.text, &model, cx);
    }

    fn unfreeze(&mut self) {
        match &self.head {
            Some(head) if head.shown > 0 => self.merging = true,
            Some(_) => self.head = None,
            None => {}
        }
    }

    fn parse_whole(&mut self, cx: &mut Context<Self>) {
        self.padded = !self.padded;
        self.stale = false;
        self.send(cx);
    }

    fn send(&mut self, cx: &mut Context<Self>) {
        let start = match &self.head {
            Some(head) if !self.merging => head.shown,
            _ => 0,
        };
        let source = self.source(start);
        self.body.update(cx, |body, cx| body.set_text(&source, cx));
        self.merged(cx);
    }

    fn source(&self, start: usize) -> String {
        let text = link_code_paths(&self.scan.text[start..]);
        let mut source = String::with_capacity(text.len() + 24);
        if start == 0 && self.padded {
            source.push('\n');
        }
        source.push_str(&text);
        if self.writing && source.len() <= caret::MAX_BYTES && self.scan.ends_in_prose() {
            caret::mark(&mut source);
        }
        source
    }

    fn merged(&mut self, cx: &mut Context<Self>) {
        if self.merging && self.body.read(cx).rendered_text().source() == self.source(0) {
            self.merging = false;
            self.head = None;
            cx.notify();
        }
    }
}

impl Render for MarkdownView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.ask_where_file_links_lead(cx);
        let theme = Theme::global(cx);
        let view = text_view(&self.body, self.model.clone(), &self.extensions, self.scan.ordered, window, cx);
        div()
            .w_full()
            .min_w_0()
            .font(theme.prose_font())
            .text_size(theme.text_md.size)
            .line_height(theme.text_md.line)
            .children(self.head.as_ref().map(Head::element))
            .child(view)
    }
}

fn text_view(
    body: &Entity<TextViewState>,
    model: Option<WeakEntity<Model>>,
    extensions: &MarkdownExtensions,
    ordered: bool,
    window: &Window,
    cx: &App,
) -> TextView {
    with_link_handling(TextView::new(body), model, None)
        .style(style::prose(Theme::global(cx), window.rem_size(), ordered))
        .markdown_extensions(extensions.clone())
}

fn with_link_handling(view: TextView, model: Option<WeakEntity<Model>>, document: Option<document::Navigation>) -> TextView {
    let folder = document.as_ref().map(|target| target.folder.clone());
    view.selectable(true)
        .image_source(|_| ImageSource::Custom(Arc::new(|_, _| None)))
        .link(move |link, cx| match &folder {
            Some(folder) => document::link_target(folder, &link.url).map(|target| link.clone().url(target)),
            None => (allowed(&link.url) && !file_reach::leads_nowhere(&link.url, cx)).then(|| link.clone()),
        })
        .on_link_click(move |url, event, window, cx| {
            let Some(model) = model.as_ref().and_then(WeakEntity::upgrade) else { return };
            if let Some(document) = &document && let Some(anchor) = url.strip_prefix('#') {
                document.reveal_anchor(anchor, cx);
            } else if matches!(event, ClickEvent::Mouse(click) if click.up.button == MouseButton::Right)
                && let Some(file) = parse_file_link(url)
            {
                crate::shell::screen_requests::ScreenRequest::FileMenu(file).emit(&model, cx);
            } else {
                follow(&model, url, window, cx);
            }
        })
}

pub(crate) fn source_view(id: SharedString, text: SharedString, model: &Entity<Model>) -> TextView {
    with_link_handling(TextView::markdown(id, text), Some(model.downgrade()), None).markdown_extensions(plain_extensions().clone())
}

fn allowed(url: &str) -> bool {
    external_url(url) || parse_file_link(url).is_some()
}

pub(crate) fn follow(model: &Entity<Model>, url: &str, window: &mut Window, cx: &mut App) {
    let is_chat_shown = model.read(cx).store.ui.view == "agent";
    if external_url(url) && is_chat_shown {
        crate::conversation::agent::signal(model, "browse", serde_json::json!({ "url": url }), cx);
    } else if external_url(url) {
        let call = model.read(cx).call("openExternal", serde_json::json!({ "url": url }), cx);
        window
            .spawn(cx, async move |cx| {
                if let Err(error) = call.await {
                    let _ = cx.update(|window, cx| {
                        window.push_notification(Notification::error(error), cx);
                    });
                }
            })
            .detach();
    } else if let Some(file) = parse_file_link(url) {
        let payload = serde_json::json!({ "path": file.path, "line": file.line });
        crate::conversation::agent::signal(model, "file", payload, cx);
    }
}

fn external_url(url: &str) -> bool {
    url.get(..8)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
        || url
            .get(..7)
            .is_some_and(|scheme| scheme.eq_ignore_ascii_case("http://"))
}

fn framed_extensions(host: frames::Host) -> MarkdownExtensions {
    plain_extensions()
        .clone()
        .plugin(images::ImageFrame(host.clone()))
        .plugin(formula::DisplayFormula)
        .plugin(formula::InlineFormula)
        .plugin(frames::CodeFrame(host.clone()))
        .plugin(frames::TableFrame(host))
        .plugin(caret::Caret)
}

fn plain_extensions() -> &'static MarkdownExtensions {
    static EXTENSIONS: OnceLock<MarkdownExtensions> = OnceLock::new();
    EXTENSIONS.get_or_init(|| {
        MarkdownExtensions::default()
            .raw_html(false)
            .plugin(ImageAlt)
    })
}

struct ImageAlt;

impl MarkdownPlugin for ImageAlt {
    fn name(&self) -> &str {
        "image-alt"
    }

    fn parse(&self, node: &Node, cx: &MarkdownParseContext<'_>) -> Option<MarkdownNode> {
        let label = match node {
            Node::Image(image) if image.alt.is_empty() => &image.url,
            Node::Image(image) => &image.alt,
            Node::ImageReference(image) => &image.alt,
            _ => return None,
        };
        Some(
            MarkdownNode::new(self.name(), ())
                .text(label.clone())
                .markdown(cx.node_source(node).unwrap_or_default().to_owned()),
        )
    }

    fn render_inline(
        &self,
        _: &MarkdownNode,
        _: &InlineRenderContext,
        _: &mut Window,
        _: &mut App,
    ) -> Option<InlineElement> {
        None
    }
}
