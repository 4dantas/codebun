use super::*;
use crate::conversation::agent::excerpts::{mention_draft, mention_text, read_copied_excerpt};

impl Composer {
    pub(super) fn mention_excerpts(&mut self, payload: &Value, window: &mut Window, cx: &mut Context<Self>) {
        let (added, names) = mention_draft(list(payload, "/items"), &self.attachments);
        self.attachments.extend(added);
        let before = payload.get("before").and_then(Value::as_str).unwrap_or_default();
        self.insert_at_caret(&mention_text(before, &names), true, window, cx);
        let written = self.input.read(cx).value().to_string();
        self.reindex(&written);
        self.highlight(cx);
    }

    pub(super) fn paste_excerpt(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(text) = cx.read_from_clipboard().and_then(|item| item.text()) else { return };
        let Some(item) = read_copied_excerpt(cx, &text) else { return };
        cx.stop_propagation();
        let start = self.input.read(cx).selected_range().start;
        self.insert_at_caret(&text, false, window, cx);
        self.input.update(cx, |input, cx| input.set_selected_range(start..start + text.len(), cx));
        self.mention_excerpts(&json!({ "items": [item] }), window, cx);
    }
}
