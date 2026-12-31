mod tools;
use tools::{trail_speaker, render_live_trail_summary, render_finished_trail_summary, has_live_output};
mod trail_rows;
mod message_rows;
use message_rows::{message_kind, step_icon, kind_icon, spinner, is_own_reply, render_pending_status, chevron};
pub(super) use message_rows::pending_status;

mod execution;

use crate::conversation::agent::actions::MessageBar;
use crate::design::ViewStyle;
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
        let same_block = self.block.key == other.block.key && self.block.head == other.block.head;
        let same_message = a.id == b.id && a.conversation_id == b.conversation_id && a.recorded_at == b.recorded_at;
        let same_author = a.actor_id == b.actor_id && a.role == b.role && a.engine == b.engine && a.sender == b.sender;
        let same_content = same_message && same_author && a.mentions == b.mentions;
        same_block && same_content && self.same_place(other)
    }

    fn same_place(&self, other: &Self) -> bool {
        let same_position =
            self.head == other.head && self.first == other.first && self.gap == other.gap && self.next_at == other.next_at;
        let same_session = self.locale == other.locale && self.engine == other.engine && self.review == other.review;
        let same_status = self.is_persisted == other.is_persisted
            && self.current == other.current
            && self.writing == other.writing
            && self.pending_status == other.pending_status;
        same_position && same_session && same_status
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

struct MessageAttachments<'a> {
    row: &'a Message,
    files: &'a [String],
    above_text: bool,
}

enum Kind {
    User,
    Agent,
    Log,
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

struct StepGroup<'a> {
    items: &'a [TrailItem],
    has_top_border: bool,
}

const MAX_TOOL_OUTPUT_HEIGHT: Pixels = px(160.);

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
