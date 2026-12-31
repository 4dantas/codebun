use super::*;

impl ChatView {
    pub(super) fn transcript(&mut self, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx).clone();
        if self.slots.is_empty() {
            return self.empty(&theme, cx).into_any_element();
        }
        let frame = gpui_kit::component::window_paddings(window);
        let workspace_width = window.viewport_size().width - frame.left - frame.right - theme.sidebar_width - px(1.);
        let pad = if workspace_width >= px(520.) { px(24.) } else { px(12.) };
        let read_width = crate::design::theme::Theme::read_width_for(theme.read_width, self.width);
        let locale = self.model.read(cx).store.locale();
        let this = cx.entity();
        let margin = reading_margin(self.width - self.scrollbar_gutter, read_width, window);
        let list = MessageScroller::new("transcript", self.scroller.clone(), move |index, _, cx| {
            let Some(slot) = this.read(cx).slots.get(index) else {
                return div().into_any_element();
            };
            let content = slot.render_content(cx);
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

    pub(super) fn load_earlier_button(&self, cx: &App) -> Div {
        let model = self.model.clone();
        let theme = Theme::global(cx);
        let label = pick(self.locale, "Carregar mensagens anteriores", "Load earlier messages");
        div().flex().justify_center().pb(px(12.)).child(
            kit::small_button("load-earlier-messages", label).text_color(theme.muted).on_click(move |_, _, cx| {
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
    let turn = blocks.iter().rposition(|block| row(block).is_some_and(|row| row.role == "user" && row.sender.is_none()));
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
            let gap = if index == 0 || tight {
                0.
            } else if turn_edge {
                24.
            } else {
                12.
            };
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

pub(super) fn review_targets(blocks: &[Block]) -> std::collections::HashMap<i64, i64> {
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

impl Slot {
    fn render_content(&self, cx: &App) -> AnyElement {
        let block = self.view.read(cx);
        let (height, moving) = (block.height.clone(), block.animating() || block.writing());
        let view = self.view.clone();
        let cached = height.get().filter(|_| !moving);
        match cached {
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
        }
    }
}
