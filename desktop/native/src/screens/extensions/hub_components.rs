use crate::design::WindowScope;
use gpui_kit::component::input::{InputState, TextareaState};
use gpui_kit::*;
use serde_json::Value;


pub(super) fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_owned()
}

pub(super) fn items(value: Value) -> Vec<Value> {
    match value {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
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
    WindowScope { window, cx }: WindowScope<'_, Context<'_, T>>,
) -> Entity<TextareaState> {
    let initial_text = initial_text.to_owned();
    cx.new(|cx| {
        let mut textarea_state = TextareaState::new(window, cx).auto_grow(rows, rows).placeholder(placeholder);
        textarea_state.set_value(initial_text, window, cx);
        textarea_state
    })
}
