mod execution;

use crate::design::glyph::{Glyph, mcp_server_glyph};
use crate::design::art::engine_mark;
use crate::design::kit;
use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::Button;
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use std::borrow::Cow;
use std::cell::Cell;
use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use gpui_kit::component::Icon;
use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;

use crate::design::i18n::pick;
use crate::host::model::Model;
use crate::host::store::Message;
use crate::design::theme::Theme;

use super::blocks::{self, Block, BlockBody, ItemKind, ToolKind, ToolState, TrailItem};
use super::markdown::{MarkdownView, Reparsed};
use super::port;
use super::typed;

#[derive(Clone, Debug)]
pub struct BlockProps {
    pub is_persisted: bool,
    pub block: Block,
    pub head: bool,
    pub current: bool,
    pub writing: bool,
    pub next_at: Option<String>,
    pub gap: f32,
    pub first: bool,
    pub pending_status: Option<&'static str>,
    pub locale: &'static str,
    pub engine: Option<String>,
    pub review: Option<i64>,
}

pub fn same_block(left: &Block, right: &Block) -> bool {
    left.key == right.key
        && left.head == right.head
        && match (&left.body, &right.body) {
            (BlockBody::Row(old_row), BlockBody::Row(new_row)) => Arc::ptr_eq(old_row, new_row),
            (BlockBody::Steps(old), BlockBody::Steps(new))
            | (BlockBody::Retries(old), BlockBody::Retries(new)) => {
                old.len() == new.len() && old.iter().zip(new).all(|(old_row, new_row)| Arc::ptr_eq(old_row, new_row))
            }
            _ => false,
        }
}

impl BlockProps {
    fn same(&self, other: &Self) -> bool {
        same_block(&self.block, &other.block) && self.same_place(other)
    }

    pub(super) fn text_only(&self, other: &Self) -> bool {
        let (BlockBody::Row(a), BlockBody::Row(b)) = (&self.block.body, &other.block.body) else {
            return false;
        };
        self.block.key == other.block.key
            && self.block.head == other.block.head
            && self.same_place(other)
            && a.id == b.id
            && a.conversation_id == b.conversation_id
            && a.actor_id == b.actor_id
            && a.role == b.role
            && a.engine == b.engine
            && a.mentions == b.mentions
            && a.sender == b.sender
            && a.recorded_at == b.recorded_at
    }

    fn same_place(&self, other: &Self) -> bool {
        self.is_persisted == other.is_persisted
            && self.head == other.head
            && self.current == other.current
            && self.writing == other.writing
            && self.next_at == other.next_at
            && self.gap == other.gap
            && self.first == other.first
            && self.pending_status == other.pending_status
            && self.locale == other.locale
            && self.engine == other.engine
            && self.review == other.review
    }
}

pub struct Resized;

pub struct BlockView {
    props: BlockProps,
    model: Entity<Model>,
    markdown: Option<Entity<MarkdownView>>,
    _reparsed: Option<Subscription>,
    items: Vec<TrailItem>,
    open: Option<bool>,
    steps_open: HashMap<i64, bool>,
    is_shown_whole: bool,
    spinner_step: u8,
    ticker: Option<Task<()>>,
    is_search_match: bool,
    pub height: Rc<Cell<Option<Pixels>>>,
}

impl EventEmitter<Resized> for BlockView {}

impl BlockView {
    pub fn new(props: BlockProps, model: Entity<Model>, cx: &mut Context<Self>) -> Self {
        let mut view = Self {
            model,
            markdown: None,
            _reparsed: None,
            items: Vec::new(),
            open: None,
            steps_open: HashMap::new(),
            is_shown_whole: false,
            spinner_step: 0,
            ticker: None,
            is_search_match: false,
            height: Rc::new(Cell::new(None)),
            props,
        };
        view.derive(cx);
        view
    }

    pub fn set(&mut self, props: BlockProps, cx: &mut Context<Self>) -> bool {
        if self.props.same(&props) {
            return false;
        }
        let text_only = self.markdown.is_some() && self.props.text_only(&props);
        let other_trail = self.props.block.key != props.block.key;
        self.props = props;
        if other_trail {
            self.open = None;
            self.steps_open.clear();
            self.is_shown_whole = false;
        }
        self.derive(cx);
        if text_only {
            return false;
        }
        self.height.set(None);
        cx.notify();
        true
    }

    pub fn preferences(&mut self, reasoning_toggled: bool, cx: &mut Context<Self>) {
        if reasoning_toggled {
            self.open = None;
            self.steps_open.clear();
        }
        self.height.set(None);
        cx.notify();
    }

    pub fn set_found(&mut self, found: bool, cx: &mut Context<Self>) {
        if self.is_search_match != found {
            self.is_search_match = found;
            if matches!(self.props.block.body, BlockBody::Retries(_)) {
                if found && self.open == Some(false) {
                    self.open = None;
                }
                self.changed(cx);
            } else {
                cx.notify();
            }
        }
    }

    pub fn animating(&self) -> bool {
        self.ticker.is_some()
    }

    pub fn writing(&self) -> bool {
        self.props.writing
    }

    fn derive(&mut self, cx: &mut Context<Self>) {
        let props = &self.props;
        match &props.block.body {
            BlockBody::Row(row) => {
                let live = self.live(row);
                match (self.message_text(row), &self.markdown) {
                    (Some(text), Some(markdown)) => markdown.update(cx, |view, cx| {
                        view.set_text(&text, cx);
                        view.set_writing(live, cx);
                    }),
                    (Some(_), None) => {}
                    (None, _) => {
                        self.markdown = None;
                        self._reparsed = None;
                    }
                }
                self.items.clear();
            }
            BlockBody::Steps(rows) => {
                self.items = blocks::trail_items(rows, props.next_at.as_deref(), props.current, props.writing);
                self.markdown = None;
            }
            BlockBody::Retries(_) => {
                self.items.clear();
                self.markdown = None;
                self._reparsed = None;
            }
        }
        let spinning = props.pending_status.is_some() || self.items.iter().any(|item| item.state == ToolState::Running);
        match (spinning, self.ticker.is_some()) {
            (true, false) => {
                self.ticker = Some(cx.spawn(async move |this, cx| {
                    loop {
                        cx.background_executor().timer(Duration::from_millis(100)).await;
                        let alive = this.update(cx, |view, cx| {
                            view.spinner_step = (view.spinner_step + 1) % 12;
                            cx.notify();
                        });
                        if alive.is_err() {
                            break;
                        }
                    }
                }))
            }
            (false, true) => self.ticker = None,
            _ => {}
        }
    }

    fn live(&self, row: &Message) -> bool {
        self.props.writing && is_own_reply(row)
    }

    fn message_text<'a>(&self, row: &'a Message) -> Option<Cow<'a, str>> {
        match message_kind(row) {
            Kind::User => {
                let typed = crate::conversation::agent::context::split_references(&row.text).0;
                Some(typed::literal_markdown(typed).into())
            }
            Kind::Agent if self.live(row) => Some(row.text.trim_start().into()),
            Kind::Agent => Some(row.text.trim().into()),
            Kind::Log => None,
        }
    }

    fn ensure_markdown(&mut self, cx: &mut Context<Self>) {
        let BlockBody::Row(row) = &self.props.block.body else {
            return;
        };
        if self.markdown.is_some() {
            return;
        }
        let Some(text) = self.message_text(row) else {
            return;
        };
        let live = self.live(row);
        let markdown = cx.new(|cx| {
            let mut view = MarkdownView::new(&text, cx).with_model(&self.model);
            view.set_writing(live, cx);
            view
        });
        self._reparsed = Some(cx.subscribe(&markdown, |this, _, _: &Reparsed, cx| this.changed(cx)));
        self.markdown = Some(markdown);
    }

    fn changed(&mut self, cx: &mut Context<Self>) {
        self.height.set(None);
        if !self.props.writing {
            cx.emit(Resized);
        }
        cx.notify();
    }
}

fn mention_badge(index: usize, mention: &crate::host::store::SentMention, theme: &Theme) -> Stateful<Div> {
    let glyph = match mention.machine_kind {
        Some(_) => "Server",
        None if mention.text.starts_with("Terminal output:") => "Terminal",
        None if mention.text.starts_with("Conversation:") => "MessageSquare",
        None if mention.text.starts_with("Working tree changes") || mention.text.starts_with("Branch ") => "GitBranch",
        None => "FileText",
    };
    div().id(("sent-mention", index))
        .tooltip(crate::design::key_badge::plain_tooltip(mention.name.clone()))
        .flex().items_center().min_w_0().max_w_full().gap(px(6.))
        .px(px(8.)).py(px(4.)).rounded(theme.radius_md).bg(theme.hover)
        .text_size(theme.text_sm.size).text_color(theme.fg)
        .child(kit::icon(glyph, theme.icon.xs, theme.info))
        .child(div().min_w_0().truncate().child(mention.name.clone()))
        .when_some(mention.machine_kind.as_ref(), |badge, kind| {
            badge.child(div().flex_none().text_color(theme.muted).text_size(theme.text_xs.size).child(kind.to_uppercase()))
        })
}

fn attached(model: &Entity<Model>, row: &Message, files: &[String], above_text: bool, theme: &Theme) -> Div {
    use crate::conversation::agent::context::{basename, is_image};
    let id = row.id;
    let items = files.iter().enumerate().map(|(index, path)| {
        let open = {
            let (model, path) = (model.clone(), path.clone());
            move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                let payload = serde_json::json!({ "path": path, "line": null });
                crate::conversation::agent::signal(&model, "file", payload, cx);
            }
        };
        let item = div().id(SharedString::from(format!("sent-{id}-{index}"))).cursor_pointer().on_click(open);
        let attachment = if is_image(path) {
            item.flex()
                .w(px(240.))
                .max_w_full()
                .h(px(180.))
                .items_center()
                .justify_center()
                .rounded(theme.radius_md)
                .overflow_hidden()
                .border_1()
                .border_color(theme.line_subtle)
                .child(img(std::path::PathBuf::from(path)).size_full().object_fit(ObjectFit::ScaleDown))
        } else {
            item.flex()
                .min_w_0()
                .max_w_full()
                .items_center()
                .gap(px(6.))
                .px(px(8.))
                .py(px(4.))
                .rounded(theme.radius_md)
                .bg(theme.hover)
                .text_size(theme.text_sm.size)
                .text_color(theme.muted)
                .child(kit::icon("File", theme.icon.xs, theme.muted))
                .child(div().min_w_0().truncate().child(basename(path).to_owned()))
        };
        crate::conversation::media::Media::new(model, path).with_menu(attachment)
    });
    div().flex().flex_wrap().items_start().gap(px(6.)).when(above_text, |this| this.mb(px(8.)))
        .children(row.mentions.iter().enumerate().map(|(index, mention)| mention_badge(index, mention, theme)))
        .children(items)
}

fn sources(model: &Entity<Model>, row: &Message, locale: &str, theme: &Theme, cx: &App) -> Option<Div> {
    let sources = super::markdown::reachable_sources(&row.text, cx);
    if sources.is_empty() {
        return None;
    }
    let label = match (sources.len(), locale) {
        (1, "pt") => "1 fonte".to_owned(),
        (1, "es") => "1 fuente".to_owned(),
        (1, "fr") => "1 source".to_owned(),
        (1, "de") => "1 Quelle".to_owned(),
        (n, "pt") => format!("{n} fontes"),
        (n, "es") => format!("{n} fuentes"),
        (n, "fr") => format!("{n} sources"),
        (count, "de") => format!("{count} Quellen"),
        (1, _) => "1 source".to_owned(),
        (n, _) => format!("{n} sources"),
    };
    let entries: Vec<(SharedString, SharedString)> =
        sources.into_iter().map(|source| (source.label.into(), source.href.into())).collect();
    let model = model.clone();
    let button = Button::new(SharedString::from(format!("sources-{}", row.id)))
        .xsmall()
        .outline()
        .icon(Icon::default().path(kit::icon_path("Files")).text_color(theme.muted))
        .label(entries.len().to_string())
        .tooltip(label)
        .dropdown_menu(move |menu, _, _| {
            entries.iter().fold(menu, |menu, (label, href)| {
                let (model, href) = (model.clone(), href.clone());
                menu.item(PopupMenuItem::new(label.clone()).on_click(move |_, window, cx| {
                    super::markdown::follow(&model, &href, window, cx)
                }))
            })
        });
    Some(div().mt(px(6.)).flex().child(button))
}

enum Kind {
    User,
    Agent,
    Log,
}

fn message_kind(row: &Message) -> Kind {
    if row.role == "user" && row.sender.is_none() {
        Kind::User
    } else if port::is_agent_row(row) {
        Kind::Agent
    } else {
        Kind::Log
    }
}

fn step_icon(step: &blocks::ToolStep) -> &'static str {
    match step.server.as_deref() {
        Some("codebun") | None => kind_icon(step.kind.unwrap_or(ToolKind::Other)),
        Some(server) => mcp_server_glyph(server, false),
    }
}

fn kind_icon(kind: ToolKind) -> &'static str {
    match kind {
        ToolKind::Read => "FileText",
        ToolKind::Search => "Search",
        ToolKind::List => "FolderTree",
        ToolKind::Run => "SquareTerminal",
        ToolKind::Edit => "Pencil",
        ToolKind::Write => "FilePlus",
        ToolKind::Web => "Globe",
        ToolKind::Delegate => "Bot",
        ToolKind::Other => "Wrench",
    }
}

fn spinner(spin: u8, size: Pixels, color: Hsla) -> Glyph {
    kit::icon("loader-circle", size, color)
        .with_transformation(Transformation::rotate(radians(spin as f32 * std::f32::consts::TAU / 12.)))
}

fn is_own_reply(row: &Message) -> bool {
    row.role == "assistant" && port::sender_field(row, "id").is_none_or(|id| id == row.actor_id)
}

pub(super) fn pending_status(block: &Block, is_starting: bool, is_writing: bool, locale: &str) -> Option<&'static str> {
    if is_starting {
        return Some(pick(locale, "Preparando o agente…", "Preparing the agent…"));
    }
    match &block.body {
        BlockBody::Row(row) if is_writing && is_own_reply(row) && row.text.trim().is_empty() => {
            Some(pick(locale, "Preparando a resposta…", "Preparing the response…"))
        }
        _ => None,
    }
}

fn render_pending_status(label: &'static str, spin: u8, theme: &Theme) -> Stateful<Div> {
    div()
        .id("chat-pending")
        .role(Role::Status)
        .aria_label(label)
        .flex()
        .items_center()
        .gap(px(8.))
        .min_h(theme.control.xs)
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.muted)
        .font_weight(FontWeight::MEDIUM)
        .child(spinner(spin, theme.icon.sm, theme.accent))
        .child(label)
}

fn chevron(open: bool, theme: &Theme) -> Glyph {
    kit::icon("ChevronDown", theme.icon.xs, theme.subtle)
        .with_transformation(Transformation::rotate(radians(if open { std::f32::consts::PI } else { 0. })))
}

impl Render for BlockView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        self.ensure_markdown(cx);
        let theme = Theme::global(cx).clone();
        let props = self.props.clone();
        let body = match &props.block.body {
            BlockBody::Row(row) => match message_kind(row) {
                Kind::User => self.user_row(row, &props, &theme, cx),
                Kind::Agent => self.agent_row(row, &props, &theme, cx),
                Kind::Log => self.execution_notice(row, &theme, cx).unwrap_or_else(|| log_row(row, &props, &theme)),
            },
            BlockBody::Steps(rows) => self.trail(rows, &props, &theme, cx),
            BlockBody::Retries(notices) => self.retry_group(notices, &theme, cx),
        };
        let (height, moving) = (self.height.clone(), self.animating() || self.writing());
        let measure = move |bounds: Vec<Bounds<Pixels>>, window: &mut Window, _: &mut App| {
            if !moving
                && let Some(bounds) = bounds.first()
                && record_measured_height(&height, bounds.size.height)
            {
                window.request_animation_frame();
            }
        };
        let row = div()
            .group("chat-row")
            .w_full()
            .when(self.is_search_match, |this| this.rounded(theme.radius).bg(theme.accent.opacity(0.08)))
            .pt(px(props.gap + 4.))
            .pb(px(4.))
            .text_size(theme.text_md.size)
            .line_height(theme.text_md.line)
            .child(body)
            .when_some(props.pending_status, |this, label| {
                this.child(render_pending_status(label, self.spinner_step, &theme)
                    .when(!props.writing, |status| status.mt(px(12.)).px(px(4.))))
            });
        div().w_full().child(row).on_children_prepainted(measure)
    }
}

fn record_measured_height(height: &Cell<Option<Pixels>>, now: Pixels) -> bool {
    match height.get() {
        Some(was) if was != now => {
            height.set(Some(now));
            true
        }
        _ => false,
    }
}

impl BlockView {
    fn user_row(&mut self, row: &Message, props: &BlockProps, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let (text, files) = crate::conversation::agent::context::split_references(&row.text);
        let long = port::is_long(text);
        let folded = long && !self.is_shown_whole;
        let mut bubble = div()
            .max_w(relative(0.9))
            .min_w_0()
            .rounded(theme.radius_xl)
            .rounded_br(theme.radius_sm)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.surface)
            .px(px(16.))
            .py(px(10.))
            .when(!files.is_empty() || !row.mentions.is_empty(), |this| {
                this.child(attached(&self.model, row, &files, !text.is_empty(), theme))
            })
            .when(!text.is_empty(), |this| {
                this.child(
                    div()
                        .when(folded, |this| this.max_h(theme.text_md.line * 6.).overflow_hidden())
                        .children(self.markdown.clone()),
                )
            });
        if long {
            bubble = bubble.child(self.show_more(props.locale, theme, cx));
        }
        div()
            .flex()
            .flex_col()
            .items_end()
            .gap(px(2.))
            .child(bubble)
            .child(div().flex().items_center().gap(px(8.))
                .when(props.is_persisted, |bar| {
                    bar.child(crate::conversation::agent::actions::bar(&self.model, row, props.locale, None, self.markdown.as_ref(), cx))
                })
                .child(time(&row.recorded_at, props.locale, theme)))
            .into_any_element()
    }

    fn show_more(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
        let label = if self.is_shown_whole {
            pick(locale, "Mostrar menos", "Show less")
        } else {
            pick(locale, "Mostrar mais", "Show more")
        };
        div()
            .id("more")
            .mt(px(4.))
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(theme.info)
            .cursor_pointer()
            .hover(|style| style.underline())
            .child(label)
            .on_click(cx.listener(|this, _, _, cx| {
                this.is_shown_whole = !this.is_shown_whole;
                this.changed(cx);
            }))
    }

    fn agent_row(&self, row: &Message, props: &BlockProps, theme: &Theme, cx: &App) -> AnyElement {
        let live = self.live(row);
        let some = !row.text.trim().is_empty();
        div()
            .when(props.head, |this| this.child(speaker(row, props, theme)))
            .when(some, |this| this.children(self.markdown.clone()))
            .when(some && !live && props.is_persisted, |this| {
                this.children(sources(&self.model, row, props.locale, theme, cx)).child(
                    div()
                        .flex()
                        .flex_wrap()
                        .items_center()
                        .gap(px(8.))
                        .mt(px(2.))
                        .mb(px(-4.))
                        .min_h(theme.control.xs)
                        .child(crate::conversation::agent::actions::bar(&self.model, row, props.locale, props.review, self.markdown.as_ref(), cx))
                        .children(super::reply::metrics(row, props.locale, theme)),
                )
            })
            .into_any_element()
    }

    fn trail(&mut self, rows: &[Arc<Message>], props: &BlockProps, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let head = trail_speaker(rows, props, theme);
        let items = self.items.clone();
        if !items.is_empty() && items.iter().all(|item| item.kind == ItemKind::Reasoning) {
            return div().children(head).child(self.reasoning(&items, props, theme, cx)).into_any_element();
        }

        let is_open = self.open.unwrap_or_else(|| self.is_search_match || blocks::trail_open(&items, super::prefs::reasoning(cx)));
        let pinned: Vec<_> = items.iter().filter(|item| is_pinned(item)).cloned().collect();
        let summary = if props.writing && !is_open {
            Some(render_live_trail_summary(&items, props.locale, theme))
        } else if pinned.len() < items.len() || is_open {
            Some(render_finished_trail_summary(&items, props.locale, theme))
        } else {
            None
        };
        let has_summary = summary.is_some();
        let mut trail = div()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .children(summary.map(|summary| self.render_trail_toggle(summary, is_open, theme, cx)));
        if !has_summary || is_open {
            trail = trail.child(self.steps(&items, has_summary, props, theme, cx));
        } else if !pinned.is_empty() && (!props.writing || pinned.iter().any(|item| item.state == ToolState::Failed)) {
            trail = trail.child(self.steps(&pinned, true, props, theme, cx));
        } else if self.open.is_none() {
            let live: Vec<_> = pinned.into_iter().filter(has_live_output).collect();
            if !live.is_empty() {
                trail = trail.child(self.steps(&live, true, props, theme, cx));
            }
        }
        div().children(head).child(trail).into_any_element()
    }

    fn retry_group(&self, notices: &[Arc<Message>], theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let latest = notices.last().unwrap();
        let props = &self.props;
        let is_open = self.open.unwrap_or(self.is_search_match);
        let summary = blocks::retry_summary(latest, props.writing, props.locale);
        let toggle = kit::focusable_choice(div().id("retries"), summary.clone(), is_open, theme)
            .flex()
            .items_center()
            .gap(px(6.))
            .h(theme.control.xs)
            .text_size(theme.text_sm.size)
            .text_color(theme.subtle)
            .cursor_pointer()
            .hover(|style| style.text_color(theme.fg))
            .child(kit::icon("RefreshCw", theme.icon.xs, theme.subtle))
            .child(div().min_w_0().truncate().child(summary))
            .child(chevron(is_open, theme))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open = Some(!is_open);
                this.changed(cx);
            }));
        div()
            .child(toggle)
            .when(is_open, |group| group.children(notices.iter().map(|row| log_row(row, props, theme))))
            .into_any_element()
    }

    fn render_trail_toggle(&self, summary: Div, is_open: bool, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let label = pick(self.props.locale, "Detalhes da atividade", "Activity details");
        kit::focusable_choice(div().id("summary"), label, is_open, theme)
            .h(theme.control.sm)
            .w_full()
            .px(px(8.))
            .rounded(theme.radius)
            .flex()
            .items_center()
            .gap(px(6.))
            .text_color(theme.muted)
            .cursor_pointer()
            .hover(|style| style.text_color(theme.fg))
            .child(summary)
            .child(chevron(is_open, theme))
            .on_click(cx.listener(move |this, _, _, cx| {
                this.open = Some(!is_open);
                this.changed(cx);
            }))
    }

    fn steps(
        &self,
        items: &[TrailItem],
        has_top_border: bool,
        props: &BlockProps,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let count = items.len();
        div()
            .px(px(8.))
            .py(px(2.))
            .when(has_top_border, |this| this.border_t_1().border_color(theme.line_subtle))
            .children(items.iter().enumerate().map(|(index, item)| {
                div()
                    .relative()
                    .when(index + 1 < count, |this| {
                        this.child(
                            div()
                                .absolute()
                                .left(theme.icon.sm / 2. - px(0.5))
                                .top(theme.control.xs - px(5.))
                                .bottom(px(-5.))
                                .w(px(1.))
                                .bg(theme.line),
                        )
                    })
                    .child(self.step(item, props, theme, cx))
            }))
    }

    fn delegate(&self, row: &Message, cx: &App) -> Option<String> {
        let sender = port::sender_field(row, "id")?;
        self.model.read(cx).store.snapshot["tasks"]
            .as_array()?
            .iter()
            .any(|task| task["id"] == sender)
            .then(|| sender.to_owned())
    }

    fn step(&self, item: &TrailItem, props: &BlockProps, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let state = item.state;
        let duration = match &item.step {
            Some(step) => super::reply::measured_duration(step, state, props.locale),
            None => (state != ToolState::Running && item.seconds > 0).then(|| port::duration(item.seconds)),
        };
        let id = item.row.id;
        let (line, body, toggles) = match (&item.kind, &item.step) {
            (ItemKind::SubagentMessage, _) => {
                let line = self.render_subagent_step(&item.row, duration, props.locale, theme, cx);
                let can_expand = item.step.is_none() && !item.row.text.trim().is_empty();
                (line, None, can_expand)
            }
            (ItemKind::Reasoning, _) | (_, None) => self.render_thought_step(item, duration, props.locale, theme),
            (ItemKind::Tool(_), Some(step)) => self.render_tool_step(item, step, duration, props.locale, theme),
        };
        let mark = self.render_step_status(state, theme);
        let mark = crate::conversation::motion::reveal(div().child(mark), SharedString::from(format!("step-{id}-{state:?}")), cx);
        let open_now = body.is_some();
        let line = if toggles {
            let label = pick(props.locale, "Mostrar ou ocultar detalhes", "Show or hide details");
            kit::focusable_choice(line, label, open_now, theme).cursor_pointer().on_click(cx.listener(move |this, _, _, cx| {
                this.steps_open.insert(id, !open_now);
                this.changed(cx);
            }))
        } else {
            line
        };
        div()
            .flex()
            .gap(px(6.))
            .child(div().w(theme.icon.sm).h(theme.control.xs).flex_shrink_0().flex().items_center().justify_center().child(mark))
            .child(div().flex_1().min_w_0().child(line).children(body))
    }

    fn render_step_status(&self, state: ToolState, theme: &Theme) -> AnyElement {
        match state {
            ToolState::Running => spinner(self.spinner_step, theme.icon.xs, theme.accent).into_any_element(),
            ToolState::Done => kit::icon("Check", theme.icon.xs, theme.success).into_any_element(),
            ToolState::Failed => kit::icon("X", theme.icon.xs, theme.error).into_any_element(),
            ToolState::Cancelled => kit::icon("Minus", theme.icon.xs, theme.subtle).into_any_element(),
            ToolState::Stale => kit::icon("Dot", theme.icon.xs, theme.subtle).into_any_element(),
        }
    }

    fn render_subagent_step(
        &self,
        row: &Message,
        duration: Option<String>,
        locale: &str,
        theme: &Theme,
        cx: &App,
    ) -> Stateful<Div> {
        let id = row.id;
        let name = port::sender_field(row, "name")
            .or_else(|| port::sender_field(row, "id"))
            .unwrap_or_default()
            .to_owned();
        let preview = row.text.lines().map(str::trim).find(|line| !line.is_empty()).unwrap_or_default().to_owned();
        step_line(id, theme)
            .child(avatar(&name, theme.icon.sm.into(), theme))
            .child(div().flex_shrink_0().font_weight(FontWeight::MEDIUM).text_color(theme.fg).child(name))
            .when_some(port::sender_field(row, "model").map(str::to_owned), |this, model| {
                this.child(render_step_metadata(model, theme))
            })
            .when(!preview.is_empty(), |this| {
                this.child(div().flex_1().min_w_0().truncate().text_color(theme.muted).child(format!("· {preview}")))
            })
            .when_some(duration, |this, duration| this.child(render_step_metadata(duration, theme)))
            .when_some(self.delegate(row, cx), |this, task| {
                let model = self.model.clone();
                this.child(
                    kit::icon_button(("open-agent", id as u64), "Network", pick(locale, "Abrir o agente", "Open the agent"), theme)
                        .on_click(move |_, _, cx| crate::shell::open_agent(&model, Some(task.clone()), cx)),
                )
            })
    }

    fn render_thought_step(
        &self,
        item: &TrailItem,
        duration: Option<String>,
        locale: &str,
        theme: &Theme,
    ) -> (Stateful<Div>, Option<AnyElement>, bool) {
        let id = item.row.id;
        let state = item.state;
        let text = item.row.text.trim().to_owned();
        let running = state == ToolState::Running;
        let open = !text.is_empty() && self.steps_open.get(&id).copied().unwrap_or(false);
        let line = step_line(id, theme)
            .text_color(theme.muted)
            .child(if running {
                spinner(self.spinner_step, theme.icon.xs, theme.reasoning)
            } else {
                kit::icon("Brain", theme.icon.sm, theme.reasoning)
            })
            .child(div().font_weight(FontWeight::MEDIUM).truncate().child(if running {
                pick(locale, "Pensando…", "Thinking…")
            } else {
                pick(locale, "Pensou", "Thought")
            }))
            .when_some(duration, |this, duration| this.child(render_step_metadata(duration, theme)))
            .when(!text.is_empty(), |this| this.child(chevron(open, theme)));
        let can_expand = !text.is_empty();
        let body = open.then(|| reasoning_text(text, true, theme).into_any_element());
        (line, body, can_expand)
    }

    fn render_tool_step(
        &self,
        item: &TrailItem,
        step: &blocks::ToolStep,
        duration: Option<String>,
        locale: &str,
        theme: &Theme,
    ) -> (Stateful<Div>, Option<AnyElement>, bool) {
        let id = item.row.id;
        let state = item.state;
        let failed = state == ToolState::Failed;
        let detail = step.detail.clone().filter(|detail| !detail.is_empty());
        let open = detail.is_some() && self.steps_open.get(&id).copied().unwrap_or(failed || state == ToolState::Running);
        let line = step_line(id, theme).w_full()
            .font_family(theme.mono.clone())
            .child(kit::icon(step_icon(step), theme.icon.sm, theme.subtle))
            .child(render_tool_step_label(step, state, locale, theme))
            .children(super::reply::tool_action(&self.model, &item.row, step, locale, theme))
            .when_some(duration, |this, duration| this.child(render_step_metadata(duration, theme)))
            .when(detail.is_some(), |this| this.child(chevron(open, theme)));
        let can_expand = detail.is_some();
        let output = detail.filter(|_| open).map(|detail| {
            div()
                .id(("output", id as u64))
                .mt(px(2.))
                .mb(px(4.))
                .ml(px(20.))
                .max_h(MAX_TOOL_OUTPUT_HEIGHT)
                .overflow_y_scroll()
                .rounded(theme.radius_md)
                .bg(theme.raised)
                .px(px(8.))
                .py(px(4.))
                .font_family(theme.mono.clone())
                .text_color(if failed { theme.error } else { theme.muted })
                .child(detail)
                .into_any_element()
        });
        (line, output, can_expand)
    }

    fn reasoning(&self, items: &[TrailItem], props: &BlockProps, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let writing = props.writing;
        let seconds: u64 = items.iter().map(|item| item.seconds).sum();
        let text = items.iter().map(|item| item.row.text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n");
        let has_reasoning = !text.is_empty();
        let open = has_reasoning && self.open.unwrap_or_else(|| super::prefs::reasoning(cx));
        div()
            .child(
                div()
                    .id("reasoning")
                    .flex()
                    .items_center()
                    .gap(px(6.))
                    .px(px(8.))
                    .h(theme.control.xs)
                    .rounded(theme.radius_md)
                    .text_color(theme.muted)
                    .when(has_reasoning, |this| {
                        this.cursor_pointer()
                            .hover(|style| style.bg(theme.hover).text_color(theme.fg))
                            .on_click(cx.listener(move |this, _, _, cx| {
                                this.open = Some(!open);
                                this.changed(cx);
                            }))
                    })
                    .child(if writing { spinner(self.spinner_step, theme.icon.xs, theme.reasoning) } else { kit::icon("Brain", theme.icon.sm, theme.reasoning) })
                    .child(div().font_weight(FontWeight::MEDIUM).child(if writing {
                        pick(props.locale, "Pensando…", "Thinking…")
                    } else {
                        pick(props.locale, "Pensou", "Thought")
                    }))
                    .when(!writing && seconds > 0, |this| {
                        this.child(
                            div()
                                .font_family(theme.mono.clone())
                                .text_size(theme.text_xs.size)
                                .text_color(theme.subtle)
                                .child(port::duration(seconds)),
                        )
                    })
                    .when(has_reasoning, |this| this.child(chevron(open, theme))),
            )
            .when(open, |this| this.child(reasoning_text(text, false, theme)))
    }
}

const MAX_TOOL_OUTPUT_HEIGHT: Pixels = px(160.);

fn trail_speaker(rows: &[Arc<Message>], props: &BlockProps, theme: &Theme) -> Option<AnyElement> {
    props.head.then(|| {
        let host = rows.iter().find(|row| !port::is_subagent_to_principal(row));
        match host {
            Some(host) => speaker(host, props, theme),
            None => {
                let mut first = (*rows[0]).clone();
                first.sender = None;
                first.engine = props.engine.clone().or(first.engine);
                speaker(&first, props, theme)
            }
        }
    })
}

fn render_live_trail_summary(items: &[TrailItem], locale: &str, theme: &Theme) -> Div {
    let live = blocks::live_item(items);
    let (name, color, label) = match live {
        None => ("Wrench", theme.subtle, pick(locale, "Aguardando resposta…", "Waiting for reply…").to_owned()),
        Some(TrailItem { step: Some(step), .. }) => (
            step_icon(step),
            theme.subtle,
            port::step_label(step, ToolState::Running, locale),
        ),
        Some(_) => ("Brain", theme.reasoning, pick(locale, "Pensando…", "Thinking…").to_owned()),
    };
    div()
        .flex()
        .flex_1()
        .min_w_0()
        .items_center()
        .gap(px(6.))
        .child(kit::icon(name, theme.icon.xs, color))
        .child(div().flex_1().min_w_0().truncate().child(label))
}

fn render_finished_trail_summary(items: &[TrailItem], locale: &str, theme: &Theme) -> Div {
    let parts = blocks::trail_summary(items, locale);
    let failure = parts.iter().find(|part| part.failed).cloned();
    let mut line = div().flex().flex_1().min_w_0().items_center().gap(px(6.)).overflow_hidden();
    for (index, part) in parts.iter().filter(|part| !part.failed).enumerate() {
        let (name, color) = match part.kind {
            Some(ItemKind::SubagentMessage) => ("Bot", theme.subtle),
            Some(ItemKind::Tool(kind)) => (kind_icon(kind), theme.subtle),
            Some(ItemKind::Reasoning) | None => ("Brain", theme.reasoning),
        };
        if index > 0 {
            line = line.child(div().flex_shrink_0().text_color(theme.subtle).child("·"));
        }
        line = line.child(
            div()
                .id(("trail-summary", index))
                .flex()
                .flex_shrink_0()
                .items_center()
                .gap(px(4.))
                .aria_label(part.text.clone())
                .tooltip(crate::design::key_badge::plain_tooltip(part.text.clone()))
                .child(kit::icon(name, theme.icon.xs, color))
                .child(if parts.len() <= 2 { part.text.clone() } else { part.compact.clone() }),
        );
    }
    div().flex().flex_1().min_w_0().items_center().gap(px(6.)).child(line).when_some(failure, |this, failure| {
        this.child(
            div()
                .flex()
                .flex_shrink_0()
                .items_center()
                .gap(px(6.))
                .whitespace_nowrap()
                .text_color(theme.error)
                .child(div().text_color(theme.subtle).child("·"))
                .child(failure.text),
        )
    })
}

fn step_line(id: i64, theme: &Theme) -> Stateful<Div> {
    div().id(("step", id as u64)).h(theme.control.xs).flex().items_center().gap(px(6.)).min_w_0()
}

fn render_step_metadata(text: String, theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .text_color(theme.subtle)
        .child(text)
}

fn render_tool_step_label(step: &blocks::ToolStep, state: ToolState, locale: &str, theme: &Theme) -> Div {
    let failed = state == ToolState::Failed;
    let label = port::step_label(step, state, locale);
    let target = step.target.as_deref().filter(|target| !target.is_empty() && label.ends_with(*target));
    let prefix = &label[..label.len() - target.map_or(0, str::len)];
    div()
        .flex()
        .min_w_0()
        .text_color(if state == ToolState::Running || failed { theme.fg } else { theme.muted })
        .map(|this| match target {
            Some(target) => {
                let (start, end) = port::split_middle(target);
                this.child(div().flex_shrink_0().whitespace_nowrap().child(prefix.to_owned()))
                    .child(div().min_w_0().truncate().child(start.to_owned()))
                    .child(div().flex_shrink_0().whitespace_nowrap().child(end.to_owned()))
            }
            None => this.child(div().truncate().child(label.clone())),
        })
}

fn reasoning_text(text: String, compact: bool, theme: &Theme) -> Div {
    div()
        .mt(px(4.))
        .ml(px(if compact { 8. } else { 10. }))
        .border_l_1()
        .border_color(theme.reasoning.opacity(0.35))
        .pl(px(if compact { 10. } else { 12. }))
        .pt(px(2.))
        .pb(px(4.))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.muted)
        .child(text)
}

fn has_live_output(item: &TrailItem) -> bool {
    item.state == ToolState::Running
        && item.step.as_ref().and_then(|step| step.detail.as_deref()).is_some_and(|text| !text.is_empty())
}

fn is_pinned(item: &TrailItem) -> bool {
    matches!(item.kind, ItemKind::Tool(kind) if matches!(item.state, ToolState::Running | ToolState::Failed) || kind == ToolKind::Delegate)
}

fn time(at: &str, locale: &str, theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.subtle)
        .child(port::clock(at, locale))
}

fn avatar(name: &str, size: f32, theme: &Theme) -> Div {
    let initial: String = name.chars().find(|c| c.is_alphanumeric()).map(|c| c.to_uppercase().collect()).unwrap_or_default();
    div()
        .size(px(size))
        .flex_shrink_0()
        .rounded_full()
        .bg(theme.raised)
        .flex()
        .items_center()
        .justify_center()
        .text_size(px(size * 0.6))
        .line_height(px(size))
        .font_weight(FontWeight::MEDIUM)
        .text_color(theme.fg)
        .child(initial)
}

fn speaker(row: &Message, props: &BlockProps, theme: &Theme) -> AnyElement {
    let engine = port::sender_field(row, "engine").map(str::to_owned).or_else(|| row.engine.clone());
    let seed = port::sender_field(row, "id");
    let name = match row.sender {
        Some(_) => port::sender_field(row, "name").or(seed).unwrap_or_default().to_owned(),
        None => pick(props.locale, "Agente", "Agent").to_owned(),
    };
    let extra: Vec<&str> = ["model", "effort"].iter().filter_map(|key| port::sender_field(row, key)).collect();
    div()
        .mb(px(6.))
        .flex()
        .flex_wrap()
        .min_w_0()
        .items_center()
        .gap_x(px(8.))
        .gap_y(px(4.))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .map(|this| match (seed, engine.as_deref()) {
            (Some(_), engine) => this
                .child(avatar(&name, theme.icon.md.into(), theme))
                .when_some(engine, |this, engine| this.child(engine_mark(engine, theme.icon.xs.into(), theme))),
            (None, Some(engine)) => this.child(
                div()
                    .size(theme.icon.lg)
                    .flex_shrink_0()
                    .rounded_full()
                    .bg(theme.raised)
                    .flex()
                    .items_center()
                    .justify_center()
                    .child(engine_mark(engine, theme.icon.xs.into(), theme)),
            ),
            (None, None) => this,
        })
        .child(
            div()
                .flex()
                .items_baseline()
                .min_w_0()
                .font_weight(FontWeight::MEDIUM)
                .text_color(theme.fg)
                .child(name)
                .when(!extra.is_empty(), |this| {
                    this.child(
                        div()
                            .font_family(theme.mono.clone())
                            .text_size(theme.text_xs.size)
                            .font_weight(FontWeight::NORMAL)
                            .text_color(theme.muted)
                            .child(format!(" · {}", extra.join(" · "))),
                    )
                }),
        )
        .child(time(&row.recorded_at, props.locale, theme))
        .into_any_element()
}

fn log_row(row: &Message, props: &BlockProps, theme: &Theme) -> AnyElement {
    div()
        .flex()
        .items_baseline()
        .gap(px(8.))
        .when(!props.first, |this| this.border_t_1().border_color(theme.line_subtle))
        .pt(px(6.))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.subtle)
        .child(div().flex_1().min_w_0().child(row.text.clone()))
        .child(time(&row.recorded_at, props.locale, theme))
        .into_any_element()
}

#[cfg(test)]
mod tests {
    use super::record_measured_height;
    use gpui_kit::px;
    use std::cell::Cell;

    #[test]
    fn a_cached_block_that_grew_is_measured_again() {
        let height = Cell::new(None);
        assert!(!record_measured_height(&height, px(40.)) && height.get().is_none());
        height.set(Some(px(40.)));
        assert!(!record_measured_height(&height, px(40.)));
        assert!(record_measured_height(&height, px(220.)) && height.get() == Some(px(220.)));
        assert!(!record_measured_height(&height, px(220.)));
    }
}
