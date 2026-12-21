pub mod background;
pub mod blocks;
pub(crate) mod browser;
pub(crate) mod changes;
mod extra;
mod navigation;
mod reply;
mod typed;
pub mod links;
pub mod markdown;
mod port;
pub mod prefs;
mod rows;
pub(crate) use port::step_label;
pub(crate) use rows::{BlockProps, BlockView};

use crate::design::kit;
use gpui_kit::component::message_scroller::{MessageScroller, MessageScrollerState};
use gpui_kit::component::button::{Button, ButtonVariants as _};
use serde_json::{Value, json};
use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;

use crate::conversation::agent::search::{self, SearchBar, SearchEvent};
use crate::design::agents::Agents;
use crate::design::art::{self, Art};
use crate::design::i18n::pick;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

use blocks::{Block, BlockBody};
use rows::Resized;

struct Slot {
    key: i64,
    view: Entity<BlockView>,
    _resized: Subscription,
}

#[derive(Clone, Copy, Default, PartialEq)]
pub struct PreviewState {
    pub open: bool,
    pub maximized: bool,
}

impl Global for PreviewState {}

const MIN_HEIGHT_FOR_EMPTY_ART: Pixels = px(500.);
const MIN_HEIGHT_FOR_EMPTY_LOGO: Pixels = px(320.);
const MIN_HEIGHT_FOR_EMPTY_DESCRIPTION: Pixels = px(160.);

pub struct ChatView {
    model: Entity<Model>,
    scroller: Entity<MessageScrollerState>,
    blocks: Vec<Block>,
    slots: Vec<Slot>,
    width: Pixels,
    empty_height: Pixels,
    scrollbar_gutter: Pixels,
    conversation: Option<String>,
    navigation_target: Option<i64>,
    has_earlier_messages: bool,
    locale: &'static str,
    search: Option<(Entity<SearchBar>, Subscription)>,
    pub call: Entity<crate::conversation::agent::call::CallPanel>,
    pub background: Entity<background::BackgroundWork>,
    extras: extra::Extras,
    _changes: Subscription,
    _prefs: Subscription,
    _keys: Subscription,
}

impl ChatView {
    pub fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let _changes = cx.subscribe_in(&model, window, |this, _, event: &ModelEvent, window, cx| match event {
            ModelEvent::Changed(changed) if changed.transcript || changed.snapshot => this.sync(cx),
            ModelEvent::Other(name, _) if name == "agent:search" => this.open_search(window, cx),
            ModelEvent::Other(name, payload) if name == "agent:reveal" => {
                if let Some(id) = payload["id"].as_i64() {
                    this.reveal(id, cx);
                }
            }
            _ => {}
        });
        let call = cx.new(|cx| crate::conversation::agent::call::CallPanel::new(model.clone(), cx));
        let background = cx.new(|cx| background::BackgroundWork::new(model.clone(), cx));
        prefs::init(cx);
        let mut reasoning = prefs::reasoning(cx);
        let _prefs = cx.observe_global::<prefs::Prefs>(move |this: &mut Self, cx| {
            let now = prefs::reasoning(cx);
            let toggled = now != reasoning;
            reasoning = now;
            for slot in &this.slots {
                slot.view.update(cx, |view, cx| view.preferences(toggled, cx));
            }
            this.scroller.update(cx, |list, cx| list.remeasure(cx));
            cx.notify();
        });
        let window_id = window.window_handle().window_id();
        let _keys = cx.observe_keystrokes(move |this: &mut Self, event, window, cx| {
            use gpui_kit::component::WindowExt as _;
            if window.window_handle().window_id() != window_id
                || window.has_active_dialog(cx)
                || this.model.read(cx).store.ui.view != "agent"
            {
                return;
            }
            let modifiers = event.keystroke.modifiers;
            let command = (modifiers.control || modifiers.platform) && !modifiers.alt;
            let key = event.keystroke.key.as_str();
            if modifiers.alt && !modifiers.control && !modifiers.platform && !modifiers.shift && matches!(key, "pageup" | "pagedown") {
                this.navigate_message(key == "pagedown", cx);
            } else if command && !modifiers.shift && key == "f" {
                this.open_search(window, cx);
            } else if this.search.is_some() && key == "escape" && !modifiers.modified() {
                this.close_search(cx);
            } else if let Some((bar, _)) = &this.search
                && (key == "f3" || command && key == "g")
            {
                bar.update(cx, |bar, cx| bar.go(if modifiers.shift { -1 } else { 1 }, cx));
            }
        });
        let scroller = cx.new(|cx| MessageScrollerState::new(0, cx));
        let mut view = Self {
            model,
            scroller,
            blocks: Vec::new(),
            slots: Vec::new(),
            width: px(0.),
            empty_height: px(0.),
            scrollbar_gutter: px(0.),
            conversation: None,
            navigation_target: None,
            has_earlier_messages: false,
            locale: "en",
            search: None,
            call,
            background,
            extras: extra::Extras::default(),
            _changes,
            _prefs,
            _keys,
        };
        view.sync(cx);
        view
    }

    fn sync(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let busy = store.busy();
        let locale = store.locale();
        let engine = store.snapshot.pointer("/conversation/engine").and_then(|v| v.as_str()).map(str::to_owned);
        let blocks = blocks::regroup_rows(&self.blocks, &store.rows);
        let props = block_props(&blocks, busy, locale, engine);
        let conversation = store.conversation_id().map(str::to_owned);
        let moved = conversation != self.conversation;
        let relocalized = locale != self.locale;
        if moved { self.navigation_target = None; }
        self.conversation = conversation;
        self.locale = locale;

        let old_keys: Vec<i64> = self.slots.iter().map(|slot| slot.key).collect();
        let new_keys: Vec<i64> = props.iter().map(|props| props.block.key).collect();
        let mut old = std::mem::take(&mut self.slots).into_iter().peekable();
        let mut slots = Vec::with_capacity(props.len());
        let mut changed = Vec::new();
        for (index, props) in props.into_iter().enumerate() {
            while old.next_if(|slot| slot.key < props.block.key).is_some() {}
            match old.next_if(|slot| slot.key == props.block.key) {
                Some(slot) => {
                    if slot.view.update(cx, |view, cx| view.set(props, cx)) {
                        changed.push(index);
                    }
                    slots.push(slot);
                }
                None => {
                    let key = props.block.key;
                    let view = cx.new(|cx| BlockView::new(props, self.model.clone(), cx));
                    let _resized = cx.subscribe(&view, move |this, _, _: &Resized, cx| {
                        if let Some(index) = this.slots.iter().position(|slot| slot.key == key) {
                            this.scroller.update(cx, |list, cx| list.remeasure_items(index..index + 1, cx));
                        }
                    });
                    slots.push(Slot { key, view, _resized });
                }
            }
        }
        self.slots = slots;
        self.blocks = blocks;

        let edit = if moved { ListEdit::Reset } else { list_edit(&old_keys, &new_keys) };
        let has_earlier = self.model.read(cx).store.has_earlier_messages;
        let earlier_toggled = has_earlier != self.has_earlier_messages;
        self.has_earlier_messages = has_earlier;
        let redraw = edit != ListEdit::Keep || relocalized || earlier_toggled || self.slots.is_empty();
        let to_latest = !moved && has_newly_sent_message(&old_keys, &self.blocks);
        if to_latest { self.navigation_target = None; }
        self.scroller.update(cx, |list, cx| {
            let kept = match edit {
                ListEdit::Keep => new_keys.len(),
                ListEdit::Reset => {
                    list.reset(new_keys.len(), cx);
                    0
                }
                ListEdit::Splice { front, prepended, at, removed, added } => {
                    if front > 0 {
                        list.splice(0..front, 0, cx);
                    }
                    if prepended > 0 {
                        list.splice(0..0, prepended, cx);
                    }
                    list.splice(at..at + removed, added, cx);
                    at
                }
            };
            for index in changed.into_iter().filter(|index| *index < kept) {
                list.remeasure_items(index..index + 1, cx);
            }
            if earlier_toggled && !new_keys.is_empty() {
                list.remeasure_items(0..1, cx);
            }
            if to_latest {
                list.scroll_to_end(cx);
            }
        });
        if redraw {
            cx.notify();
        }
        self.run_search(cx);
        self.sync_changed(cx);
    }

    fn open_search(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some((bar, _)) = &self.search {
            let input = bar.read(cx).input.clone();
            input.update(cx, |input, cx| input.focus(window, cx));
            return;
        }
        let bar = cx.new(|cx| SearchBar::new(self.locale, window, cx));
        let events = cx.subscribe(&bar, |this: &mut Self, _, event: &SearchEvent, cx| match event {
            SearchEvent::Query => this.run_search(cx),
            SearchEvent::Go(id) => this.reveal(*id, cx),
            SearchEvent::Close => this.close_search(cx),
        });
        self.search = Some((bar, events));
        cx.set_global(search::Open(true));
        cx.notify();
    }

    fn close_search(&mut self, cx: &mut Context<Self>) {
        self.search = None;
        cx.set_global(search::Open(false));
        self.mark(None, cx);
        cx.notify();
    }

    fn run_search(&mut self, cx: &mut Context<Self>) {
        let Some((bar, _)) = &self.search else { return };
        let query = bar.read(cx).input.read(cx).value();
        let store = &self.model.read(cx).store;
        let matches = search::search(&store.rows, &query, store.conversation_id().unwrap_or_default());
        bar.clone().update(cx, |bar, cx| {
            if bar.matches != matches {
                if !matches.iter().any(|found| Some(found.id) == bar.selected) {
                    bar.selected = None;
                }
                bar.matches = matches;
                cx.notify();
            }
        });
    }

    fn reveal(&mut self, id: i64, cx: &mut Context<Self>) {
        let at = self.blocks.iter().position(|block| block.rows().iter().any(|row| row.id == id));
        if let Some(at) = at {
            self.scroller.update(cx, |list, cx| list.scroll_to_item(at, cx));
            self.navigation_target = Some(id);
            self.mark(Some(at), cx);
            cx.notify();
        }
    }

    fn mark(&self, found: Option<usize>, cx: &mut Context<Self>) {
        for (index, slot) in self.slots.iter().enumerate() {
            slot.view.update(cx, |view, cx| view.set_found(found == Some(index), cx));
        }
    }

    fn empty(&self, theme: &Theme, cx: &Context<Self>) -> Stateful<Div> {
        let store = &self.model.read(cx).store;
        let locale = store.locale();
        let connected = store
            .snapshot
            .get("plugins")
            .and_then(|plugins| plugins.as_array())
            .is_some_and(|plugins| plugins.iter().any(|plugin| plugin.get("connected").and_then(Value::as_bool) == Some(true)));
        let (title, text) = empty_chat_copy(locale, connected, &store.agents);
        let compact = self.empty_height < MIN_HEIGHT_FOR_EMPTY_DESCRIPTION;
        let measure = crate::shell::preview_controls::measure(cx.entity().downgrade(), Self::measure_empty_chat);
        div().id("empty-chat").size_full().overflow_y_scroll().child(measure).child(
            div()
                .w_full()
                .mx_auto()
                .max_w(theme.read_width)
                .min_h(relative(1.))
                .flex()
                .flex_col()
                .justify_center()
                .px(px(24.))
                .py(if compact { px(8.) } else { px(24.) })
                .when(self.empty_height >= MIN_HEIGHT_FOR_EMPTY_ART, |this| {
                    let art = if connected { Art::Conversation } else { Art::ConnectAgents };
                    this.child(div().mb(px(16.)).child(art::spot(art, false, theme)))
                })
                .when(self.empty_height >= MIN_HEIGHT_FOR_EMPTY_LOGO, |body| body.child(
                    svg()
                        .path("brand/codebun-logo.svg")
                        .h(px(EMPTY_CHAT_LOGO_HEIGHT))
                        .w(px(EMPTY_CHAT_LOGO_WIDTH))
                        .mb(px(20.))
                        .text_color(theme.accent),
                ))
                .child(
                    div()
                        .text_size(theme.text_xl.size)
                        .line_height(theme.text_xl.line)
                        .font_weight(FontWeight::MEDIUM)
                        .text_color(theme.fg)
                        .child(title),
                )
                .when(!compact, |body| body.child(div().mt(px(4.)).text_color(theme.muted).child(text)))
                .when(!connected, |body| body.child(self.render_connect_button(locale)))
                .child(self.render_example_prompts(locale, theme)),
        )
    }

    fn measure_empty_chat(&mut self, bounds: Bounds<Pixels>, cx: &mut Context<Self>) {
        if self.empty_height != bounds.size.height {
            self.empty_height = bounds.size.height;
            cx.notify();
        }
    }

    fn render_connect_button(&self, locale: &str) -> Div {
        div().mt(px(12.)).flex().child(
            Button::new("connect")
                .label(pick(locale, "Conectar agentes", "Connect agents"))
                .on_click({
                    let model = self.model.clone();
                    move |_, _, cx| crate::conversation::agent::navigate(&model, "plugins", cx)
                })
                .primary(),
        )
    }

    fn render_example_prompts(&self, locale: &str, theme: &Theme) -> Div {
        let examples = [
            ("Compass", pick(locale, "Explicar o projeto", "Explain the project"), pick(locale, "Explique como este projeto está organizado e por onde começar.", "Explain how this project is organized and where to start.")),
            ("Bug", pick(locale, "Corrigir o teste que falha", "Fix the failing test"), pick(locale, "Encontre e corrija o teste que está falhando.", "Find and fix the failing test.")),
            ("GitCompareArrows", pick(locale, "Revisar as alterações", "Review the changes"), pick(locale, "Revise as alterações ainda não commitadas e aponte os riscos.", "Review the uncommitted changes and point out the risks.")),
            ("ListChecks", pick(locale, "Planejar uma funcionalidade", "Plan a feature"), pick(locale, "Planeje a próxima funcionalidade antes de escrever código.", "Plan the next feature before writing any code.")),
        ];
        div().mt(px(20.)).flex().flex_col().gap(px(8.)).children(examples.chunks_exact(2).map(|pair| {
            div().flex().gap(px(8.)).children(pair.iter().map(|&(icon_name, label, prompt)| {
                self.render_example_prompt(icon_name, label, prompt, theme).flex_1().w_0()
            }))
        }))
    }

    fn render_example_prompt(&self, name: &'static str, label: &'static str, prompt: &'static str, theme: &Theme) -> Stateful<Div> {
        let model = self.model.clone();
        div()
            .id(name)
            .flex()
            .items_center()
            .gap(px(8.))
            .min_w_0()
            .rounded(theme.radius)
            .border_1()
            .border_color(theme.line)
            .bg(theme.surface)
            .px(px(12.))
            .py(px(10.))
            .cursor_pointer()
            .hover(|style| style.border_color(theme.line_strong).bg(theme.hover))
            .tooltip(crate::design::key_badge::plain_tooltip(prompt))
            .on_click(move |_, _, cx| {
                model.update(cx, |_, cx| cx.emit(ModelEvent::Other("restoreDraft".into(), json!({ "text": prompt }))));
            })
            .child(
                kit::icon(name, theme.icon.md, theme.muted),
            )
            .child(
                div()
                    .min_w_0()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .font_weight(FontWeight::MEDIUM)
                    .text_color(theme.fg)
                    .child(label),
            )
    }

}

const EMPTY_CHAT_LOGO_HEIGHT: f32 = 26.;
const EMPTY_CHAT_LOGO_WIDTH: f32 = EMPTY_CHAT_LOGO_HEIGHT * 685. / 128.6;

fn empty_chat_copy(locale: &str, is_connected: bool, agents: &Agents) -> (&'static str, String) {
    if is_connected {
        (
            pick(locale, "O que vamos construir?", "What are we building?"),
            pick(
                locale,
                "O principal lê o projeto, planeja e delega o que for preciso.",
                "The principal reads the project, plans and delegates what is needed.",
            )
            .to_owned(),
        )
    } else {
        (
            pick(locale, "Conecte um agente para começar", "Connect an agent to get started"),
            pick(locale, "{agents}, com as contas que você já tem.", "{agents}, with the accounts you already have.")
                .replace("{agents}", &agents.product_list(locale)),
        )
    }
}

impl Render for ChatView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let transcript = self.transcript(window, cx);
        let search = self.search.as_ref().map(|(bar, _)| bar.clone());
        let pinned = self.pinned(&theme, cx);
        div()
            .size_full()
            .flex()
            .flex_col()
            .children(search)
            .children(pinned)
            .child(div().flex_1().min_h_0().w_full().child(transcript))
    }
}

impl ChatView {
    fn transcript(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx).clone();
        if self.slots.is_empty() {
            return self.empty(&theme, cx).into_any_element();
        }
        let frame = gpui_kit::component::window_paddings(window);
        let workspace_width = window.viewport_size().width - frame.left - frame.right
            - theme.sidebar_width - px(1.);
        let pad = if workspace_width >= px(520.) { px(24.) } else { px(12.) };
        let read_width = crate::design::theme::Theme::read_width_for(theme.read_width, self.width);
        let locale = self.model.read(cx).store.locale();
        let this = cx.entity();
        let margin = reading_margin(self.width - self.scrollbar_gutter, read_width, window);
        let list = MessageScroller::new("transcript", self.scroller.clone(), move |index, _, cx| {
            let Some(slot) = this.read(cx).slots.get(index) else {
                return div().into_any_element();
            };
            let block = slot.view.read(cx);
            let (height, moving) = (block.height.clone(), block.animating() || block.writing());
            let view = slot.view.clone();
            let cached = height.get().filter(|_| !moving);
            let content = match cached {
                Some(height) => view.cached(StyleRefinement::default().w_full().h(height)).into_any_element(),
                None => div()
                    .w_full()
                    .on_children_prepainted(move |bounds, _, _| {
                        if let Some(bounds) = bounds.first() {
                            height.set(Some(bounds.size.height));
                        }
                    })
                    .child(view)
                    .into_any_element(),
            };
            let last = index + 1 == this.read(cx).slots.len();
            let files = last.then(|| this.read(cx).file_summary(&this, cx)).flatten();
            let earlier = (index == 0 && this.read(cx).has_earlier_messages).then(|| this.read(cx).load_earlier_button(cx));
            div()
                .w_full()
                .pl(margin)
                .child(div().w_full().max_w(read_width).px(pad).children(earlier).child(content).children(files))
                .into_any_element()
        })
        .size_full()
        .with_content_style(StyleRefinement::default().pr(self.scrollbar_gutter))
        .with_list_style(StyleRefinement::default().pt(px(20.)).pb(px(24.)).px(px(0.)))
        .with_row_style(StyleRefinement::default().px(px(0.)).pb(px(0.)))
        .with_jump_button_label(pick(locale, "Ir para o fim", "Jump to latest"))
        .with_jump_button_style(StyleRefinement::default().border_color(theme.line).bg(theme.overlay).text_color(theme.fg));

        let chat = cx.entity();
        div().size_full().child(list).on_children_prepainted(move |bounds, _, cx| {
            let view = chat.read(cx);
            let list = view.scroller.read(cx);
            let top = list.logical_scroll_top();
            let overflow = top.item_ix > 0 || top.offset_in_item > px(0.) || list.is_scrolled_up();
            let gutter = if overflow { px(10.) } else { px(0.) };
            let width = bounds[0].size.width;
            if view.width != width || view.scrollbar_gutter != gutter {
                let chat = chat.clone();
                cx.defer(move |cx| chat.update(cx, |view, cx| {
                    view.width = width;
                    view.scrollbar_gutter = gutter;
                    for slot in &view.slots {
                        slot.view.read(cx).height.set(None);
                    }
                    view.scroller.update(cx, |list, cx| list.remeasure(cx));
                    cx.notify();
                }));
            }
        }).into_any_element()
    }
}

impl ChatView {
    fn load_earlier_button(&self, cx: &App) -> Div {
        let model = self.model.clone();
        let theme = Theme::global(cx);
        let label = pick(self.locale, "Carregar mensagens anteriores", "Load earlier messages");
        div().flex().justify_center().pb(px(12.)).child(
            kit::small_button("load-earlier-messages", label)
                .text_color(theme.muted)
                .on_click(move |_, _, cx| {
                    model.read(cx).call("loadEarlierMessages", Value::Null, cx).detach();
                }),
        )
    }
}

pub(crate) fn reading_margin(width: Pixels, read_width: Pixels, window: &Window) -> Pixels {
    let scale = window.scale_factor();
    let free_space = (width - read_width).max(px(0.));
    (free_space * scale / 2.).round() / scale
}

pub(crate) fn block_props(blocks: &[Block], busy: bool, locale: &'static str, engine: Option<String>) -> Vec<BlockProps> {
    let reviews = review_targets(blocks);
    let row = |block: &Block| match &block.body {
        BlockBody::Row(row) => Some(row.clone()),
        BlockBody::Steps(_) | BlockBody::Retries(_) => None,
    };
    let is_user = |block: &Block| row(block).is_some_and(|row| row.role == "user");
    let is_log = |block: Option<&Block>| block.is_some_and(|block| blocks::is_notice(&block.rows()[0]));
    let turn = blocks
        .iter()
        .rposition(|block| row(block).is_some_and(|row| row.role == "user" && row.sender.is_none()));
    let count = blocks.len();
    blocks
        .iter()
        .enumerate()
        .map(|(index, block)| {
            let last = index + 1 == count;
            let current = busy && turn.is_none_or(|turn| index > turn);
            let writing = current && last;
            let is_starting = busy && last && turn == Some(index);
            let previous = index.checked_sub(1).map(|index| &blocks[index]);
            let turn_edge = is_user(block) || previous.is_some_and(is_user);
            let tight = !block.head && !is_user(block) && (!is_log(Some(block)) || is_log(previous));
            let gap = if index == 0 || tight { 0. } else if turn_edge { 24. } else { 12. };
            let next_at = match &block.body {
                BlockBody::Steps(steps) => {
                    let next = blocks.get(index + 1).map(|next| next.rows()[0].as_ref());
                    blocks::trail_end(steps, next).map(str::to_owned)
                }
                BlockBody::Row(_) | BlockBody::Retries(_) => None,
            };
            BlockProps {
                is_persisted: true,
                block: block.clone(),
                head: block.head || index == 0,
                current,
                writing,
                next_at,
                gap,
                first: index == 0,
                pending_status: rows::pending_status(block, is_starting, writing, locale),
                locale,
                engine: engine.clone(),
                review: reviews.get(&block.key).copied(),
            }
        })
        .collect()
}

fn review_targets(blocks: &[Block]) -> std::collections::HashMap<i64, i64> {
    let mut users = std::collections::HashMap::new();
    let mut reviews = std::collections::HashMap::new();
    for block in blocks {
        let BlockBody::Row(row) = &block.body else { continue };
        if !row.actor_id.starts_with("principal:") {
            continue;
        }
        if row.role == "user" && row.sender.is_none() {
            users.insert(row.actor_id.as_str(), row);
        } else if row.role == "assistant"
            && row.sender.as_ref().is_none_or(|s| s["id"].as_str() == Some(&row.actor_id))
            && let Some(user) = users.get(row.actor_id.as_str())
            && user.conversation_id == row.conversation_id
        {
            reviews.insert(block.key, user.id);
        }
    }
    reviews
}

fn has_newly_sent_message(old_keys: &[i64], blocks: &[Block]) -> bool {
    let newest_before = old_keys.last();
    blocks.iter().rev().take_while(|block| newest_before.is_none_or(|key| block.key > *key)).any(|block| {
        matches!(&block.body, BlockBody::Row(row) if row.role == "user" && row.sender.is_none())
    })
}

#[derive(Debug, PartialEq)]
enum ListEdit {
    Keep,
    Reset,
    Splice { front: usize, prepended: usize, at: usize, removed: usize, added: usize },
}

fn list_edit(old: &[i64], new: &[i64]) -> ListEdit {
    if old == new {
        return ListEdit::Keep;
    }
    let front = old.iter().take_while(|key| new.binary_search(key).is_err()).count();
    let rest = &old[front..];
    if new.is_empty() || (rest.is_empty() && !old.is_empty()) {
        return ListEdit::Reset;
    }
    let prepended = rest.first().map_or(0, |first_kept| new.partition_point(|key| key < first_kept));
    let tail = &new[prepended..];
    let common = rest.iter().zip(tail).take_while(|(before, after)| before == after).count();
    ListEdit::Splice { front, prepended, at: prepended + common, removed: rest.len() - common, added: tail.len() - common }
}

#[cfg(test)]
mod tests {
    use super::{ListEdit, block_props, list_edit, review_targets, has_newly_sent_message};
    use crate::conversation::chat::blocks::{Block, BlockBody, group_rows, regroup_rows};
    use crate::conversation::chat::rows::same_block;
    use crate::host::store::{Message, Store};
    use serde_json::json;
    use std::sync::Arc;

    fn message(id: i64, role: &str, text: &str) -> Arc<Message> {
        Arc::new(Message {
            id,
            conversation_id: "c".into(),
            actor_id: "principal:1".into(),
            role: role.into(),
            text: text.into(),
            engine: Some("claude".into()),
            mentions: Vec::new(),
            sender: None,
            recorded_at: "2026-12-02T10:00:00Z".into(),
        })
    }

    fn row(id: i64, role: &str, head: bool) -> Block {
        Block { key: id, head, body: BlockBody::Row(message(id, role, "x")) }
    }

    #[test]
    fn the_list_moves_only_what_changed() {
        assert_eq!(list_edit(&[1, 2, 3], &[1, 2, 3]), ListEdit::Keep);
        assert_eq!(list_edit(&[1, 2], &[1, 2, 5]), ListEdit::Splice { front: 0, prepended: 0, at: 2, removed: 0, added: 1 });
        assert_eq!(list_edit(&[1, 2, 3], &[2, 3, 4]), ListEdit::Splice { front: 1, prepended: 0, at: 2, removed: 0, added: 1 });
        assert_eq!(list_edit(&[], &[7]), ListEdit::Splice { front: 0, prepended: 0, at: 0, removed: 0, added: 1 });
        assert_eq!(list_edit(&[5, 6], &[1, 2]), ListEdit::Reset);
        assert_eq!(list_edit(&[1], &[]), ListEdit::Reset);
        assert_eq!(list_edit(&[5, 6], &[1, 2, 5, 6]), ListEdit::Splice { front: 0, prepended: 2, at: 4, removed: 0, added: 0 });
        assert_eq!(list_edit(&[5, 6], &[1, 4, 6]), ListEdit::Splice { front: 1, prepended: 2, at: 3, removed: 0, added: 0 });
        assert_eq!(list_edit(&[1, 2], &[1, 3, 4]), ListEdit::Splice { front: 0, prepended: 0, at: 1, removed: 1, added: 2 });
    }

    #[test]
    fn a_message_just_sent_brings_the_list_to_its_end() {
        let blocks = [row(1, "user", true), row(2, "assistant", true), row(3, "user", true)];
        assert!(has_newly_sent_message(&[1, 2], &blocks));
        assert!(!has_newly_sent_message(&[1, 2, 3], &blocks));
        assert!(!has_newly_sent_message(&[1], &blocks[..2]));
        let answered = [row(1, "user", true), row(3, "user", true), row(4, "assistant", true)];
        assert!(has_newly_sent_message(&[1], &answered));
        assert!(!has_newly_sent_message(&[4], &answered));
        assert!(!has_newly_sent_message(&[], &[]));
    }

    #[test]
    fn a_reply_reviews_its_request() {
        let blocks = [row(1, "user", true), row(2, "assistant", true), row(3, "assistant", false)];
        let reviews = review_targets(&blocks);
        assert_eq!((reviews.get(&2), reviews.get(&3), reviews.get(&1)), (Some(&1), Some(&1), None));
        assert!(review_targets(&blocks[1..]).is_empty());
    }

    #[test]
    fn props_follow_the_turn() {
        let blocks = vec![row(1, "user", true), row(2, "assistant", true), row(3, "user", true)];
        let props = block_props(&blocks, true, "en", None);
        assert_eq!(props.iter().map(|p| p.gap).collect::<Vec<_>>(), [0., 24., 24.]);
        assert!(!props[1].current && !props[1].writing);
        assert_eq!(props[2].pending_status, Some("Preparing the agent…"));
        assert!(props[0].pending_status.is_none());
        let answered = block_props(&blocks[..2], true, "en", None);
        assert!(answered[1].writing && answered.iter().all(|block| block.pending_status.is_none()));
        let idle = block_props(&blocks[..2], false, "en", None);
        assert!(!idle[1].writing && !idle[1].current);
    }

    #[test]
    fn pending_status_clears_on_cancel_or_first_visible_token() {
        let request = row(1, "user", true);
        let request_props = |busy| block_props(std::slice::from_ref(&request), busy, "pt", None).remove(0);
        assert_eq!(request_props(true).pending_status, Some("Preparando o agente…"));
        assert_eq!(request_props(false).pending_status, None);

        let reply_props = |text, busy| {
            let reply = Block { key: 2, head: true, body: BlockBody::Row(message(2, "assistant", text)) };
            block_props(&[request.clone(), reply], busy, "pt", None)
        };
        let waiting = reply_props(" ", true);
        assert_eq!(waiting[0].pending_status, None);
        assert_eq!(waiting[1].pending_status, Some("Preparando a resposta…"));
        assert_eq!(reply_props("", false)[1].pending_status, None);
        let streaming = reply_props("Olá", true);
        assert_eq!(streaming[1].pending_status, None);
        assert!(!waiting[1].text_only(&streaming[1]));
    }

    #[test]
    fn a_streamed_token_changes_one_block() {
        let question = row(1, "assistant", true);
        let same = Block { key: 1, head: true, body: question.body.clone() };
        let grown = row(1, "assistant", true);
        assert!(same_block(&question, &same));
        assert!(!same_block(&question, &grown));
        let props = |block: Block| block_props(&[block], true, "en", None).remove(0);
        let streamed = Block { key: 1, head: true, body: BlockBody::Row(message(1, "assistant", "xy")) };
        assert!(props(question.clone()).text_only(&props(streamed)));
        let mut other = (*message(1, "assistant", "xy")).clone();
        other.actor_id = "agent:2".into();
        let moved = Block { key: 1, head: true, body: BlockBody::Row(Arc::new(other)) };
        assert!(!props(question).text_only(&props(moved)));
    }

    #[test]
    fn reply_metadata_with_unchanged_text_invalidates_the_rendered_block() {
        let mut store = Store::default();
        let mut reply = json!({"id": 1, "conversationId": "c", "actorId": "principal:c",
            "role": "assistant", "text": "Resposta completa 🧑‍💻", "recordedAt": "2026-12-02T00:00:00Z",
            "sender": {"id": "principal:c", "name": "Agent", "engine": "codex"}});
        store.ready(json!({"snapshot": {"conversation": {"id": "c"}},
            "transcript": {"conversationId": "c", "reset": true, "sequence": 1, "rows": [reply]}})).unwrap();
        let before = group_rows(&store.rows);
        reply["sender"]["reply"] = json!({"completed": true});
        let changed = store.event("transcript", json!({"conversationId": "c", "reset": false,
            "sequence": 2, "rows": [reply]})).unwrap();
        assert!(changed.transcript);
        let after = regroup_rows(&before, &store.rows);
        assert!(!same_block(&before[0], &after[0]));
        let (BlockBody::Row(previous_reply), BlockBody::Row(updated_reply)) = (&before[0].body, &after[0].body) else {
            panic!("expected standalone reply blocks");
        };
        assert_eq!(previous_reply.text, updated_reply.text);
        assert_eq!(updated_reply.sender.as_ref().unwrap()["reply"], reply["sender"]["reply"]);
        let before_props = block_props(&before, false, "en", None);
        let after_props = block_props(&after, false, "en", None);
        assert!(!before_props[0].text_only(&after_props[0]));
    }
}
