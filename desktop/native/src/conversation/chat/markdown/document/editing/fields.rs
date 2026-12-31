use super::*;

impl MarkdownDocument {
    pub(in super::super) fn empty_field(&self, window: &Window, cx: &Context<Self>) -> AnyElement {
        Field::empty(self.scan.text.len()).render(self, cx.weak_entity(), window, cx)
    }

    pub(super) fn edit_field(
        &mut self,
        mut field: Field,
        (rendered, selection): (&RenderedText, Range<Point<Pixels>>),
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let editor = self.editor.read(cx);
        let expected = editor.value();
        if !editor.is_editable() || !field.rebase(rendered.source(), &expected) {
            return;
        }
        let original_range = field.range.clone();
        let is_single_line = field.is_single_line();
        let input = cx.new(|cx| {
            TextareaState::new(window, cx)
                .auto_grow(1, MAX_FIELD_ROWS)
                .submit_on_enter(is_single_line)
                .default_value(field.source.clone())
        });
        let events = cx.subscribe_in(&input, window, move |this, input, event: &InputEvent, window, cx| {
            if !this.active.as_ref().is_some_and(|active| active.input == *input) {
                return;
            }
            match event {
                InputEvent::Change => this.replace_field(window, cx),
                InputEvent::PressEnter { secondary: false, shift: false } if is_single_line => {
                    this.focus.focus(window, cx);
                    this.finish_edit(cx);
                }
                InputEvent::Blur => this.finish_edit(cx),
                _ => {}
            }
        });
        input.update(cx, |input, cx| input.focus(window, cx));
        self.active = Some(ActiveField { field, original_range, input: input.clone(), expected, _events: events });
        self.body.update(cx, |body, cx| body.invalidate_inline_layout(cx));
        window.on_next_frame(move |window, _| {
            window.on_next_frame(move |_, cx| input.update(cx, |input, cx| {
                let offset_at = |position| match input.hit_test(position)?.area {
                    InputHitArea::Text { offset, .. } => Some(offset),
                    _ => None,
                };
                if let (Some(start), Some(end)) = (offset_at(selection.start), offset_at(selection.end)) {
                    input.set_selected_range_with_direction(start.min(end)..start.max(end), end < start, cx);
                }
            }));
        });
        cx.notify();
    }

    pub(super) fn replace_field(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(active) = self.active.as_mut() else { return };
        let editor = self.editor.read(cx);
        if !editor.is_editable() || editor.value() != active.expected {
            return self.finish_edit(cx);
        }
        let replacement = active.field.replacement(&active.input.read(cx).value());
        let end = active.field.range.start + replacement.len();
        active.expected = self.editor.update(cx, |editor, cx| {
            editor.set_selected_range(active.field.range.clone(), cx);
            editor.replace(replacement, window, cx);
            editor.value()
        });
        active.field.range.end = end;
    }

    pub(in super::super) fn has_pending_edit(&self, text: &str) -> bool {
        self.active.as_ref().is_some_and(|active| active.expected.as_ref() == text)
    }

    pub(super) fn finish_edit(&mut self, cx: &mut Context<Self>) {
        self.active = None;
        let text = self.editor.read(cx).value();
        self.set_text(&text, cx);
        self.body.update(cx, |body, cx| body.invalidate_inline_layout(cx));
        cx.notify();
    }

    pub(in super::super) fn toggle_task(
        &mut self,
        range: Range<usize>,
        checked: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        let editor = self.editor.read(cx);
        if !editor.is_editable() || editor.value().as_ref() != self.body.read(cx).rendered_text().source() {
            return;
        }
        self.editor.update(cx, |editor, cx| {
            editor.set_selected_range(range, cx);
            editor.replace(if checked { "[x]" } else { "[ ]" }, window, cx);
        });
    }
}
