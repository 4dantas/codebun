mod welcome;

mod transcript;
pub(crate) use transcript::{reading_margin, block_props};
#[cfg(test)]
use transcript::review_targets;
mod synchronization;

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

#[derive(Clone, Default, PartialEq)]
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
    fn observe_shortcuts(window: &Window, cx: &mut Context<Self>) -> Subscription {
        let window_id = window.window_handle().window_id();
        cx.observe_keystrokes(move |this: &mut Self, event, window, cx| {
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
            let is_alt_only = modifiers.alt && !modifiers.control && !modifiers.platform && !modifiers.shift;
            if is_alt_only && matches!(key, "pageup" | "pagedown") {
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
        })
    }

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
        let _keys = Self::observe_shortcuts(window, cx);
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

}

const EMPTY_CHAT_LOGO_HEIGHT: f32 = 26.;
const EMPTY_CHAT_LOGO_WIDTH: f32 = EMPTY_CHAT_LOGO_HEIGHT * 685. / 128.6;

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
mod tests;
