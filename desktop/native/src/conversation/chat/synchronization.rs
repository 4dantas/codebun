use super::*;

impl ChatView {
    pub(super) fn sync(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let busy = store.busy();
        let locale = store.locale();
        let engine = store.snapshot.pointer("/conversation/engine").and_then(|v| v.as_str()).map(str::to_owned);
        let blocks = blocks::regroup_rows(&self.blocks, &store.rows);
        let props = block_props(&blocks, busy, locale, engine);
        let conversation = store.conversation_id().map(str::to_owned);
        let moved = conversation != self.conversation;
        let relocalized = locale != self.locale;
        if moved {
            self.navigation_target = None;
        }
        self.conversation = conversation;
        self.locale = locale;

        let old_keys: Vec<i64> = self.slots.iter().map(|slot| slot.key).collect();
        let new_keys: Vec<i64> = props.iter().map(|props| props.block.key).collect();
        let changed = self.sync_slots(props, cx);
        self.blocks = blocks;

        let edit = if moved { ListEdit::Reset } else { list_edit(&old_keys, &new_keys) };
        let has_earlier = self.model.read(cx).store.has_earlier_messages;
        let earlier_toggled = has_earlier != self.has_earlier_messages;
        self.has_earlier_messages = has_earlier;
        let redraw = edit != ListEdit::Keep || relocalized || earlier_toggled || self.slots.is_empty();
        let to_latest = !moved && has_newly_sent_message(&old_keys, &self.blocks);
        if to_latest {
            self.navigation_target = None;
        }
        self.scroller.update(cx, |list, cx| {
            let kept = edit.apply(list, new_keys.len(), cx);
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

    fn sync_slots(&mut self, props: Vec<BlockProps>, cx: &mut Context<Self>) -> Vec<usize> {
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
        changed
    }
}

impl ListEdit {
    fn apply(self, list: &mut MessageScrollerState, count: usize, cx: &mut Context<MessageScrollerState>) -> usize {
        match self {
            ListEdit::Keep => count,
            ListEdit::Reset => {
                list.reset(count, cx);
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
        }
    }
}
