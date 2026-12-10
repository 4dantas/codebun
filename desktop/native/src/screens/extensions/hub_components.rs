use gpui_kit::component::input::{InputState, TextareaState};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::theme::Theme;

pub(super) fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_owned()
}

pub(super) fn items(value: Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

pub(super) fn list(rows: Vec<AnyElement>, theme: &Theme) -> Div {
    let line = theme.line_subtle;
    div()
        .flex()
        .flex_col()
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(line)
        .bg(theme.surface)
        .overflow_hidden()
        .children(rows.into_iter().enumerate().map(move |(row_index, row)| div().when(row_index > 0, |row_container| row_container.border_t_1().border_color(line)).child(row)))
}

pub(super) fn row() -> Div {
    div().flex().items_center().gap(px(12.)).px(px(16.)).py(px(12.))
}

pub(super) fn form_input<T: 'static>(
    initial_text: &str,
    placeholder: &'static str,
    window: &mut Window,
    cx: &mut Context<T>,
) -> Entity<InputState> {
    let initial_text = initial_text.to_owned();
    cx.new(|cx| {
        let mut input_state = InputState::new(window, cx).placeholder(placeholder);
        input_state.set_value(initial_text, window, cx);
        input_state
    })
}

pub(super) fn area<T: 'static>(
    initial_text: &str,
    placeholder: &'static str,
    rows: usize,
    window: &mut Window,
    cx: &mut Context<T>,
) -> Entity<TextareaState> {
    let initial_text = initial_text.to_owned();
    cx.new(|cx| {
        let mut textarea_state = TextareaState::new(window, cx).auto_grow(rows, rows).placeholder(placeholder);
        textarea_state.set_value(initial_text, window, cx);
        textarea_state
    })
}
