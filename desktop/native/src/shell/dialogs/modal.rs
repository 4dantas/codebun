use crate::design::WindowScope;
use std::cell::Cell;

use gpui_kit::base::{Button, SelectableText};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::Deserialize;
use serde_json::Value;

use super::{Dialogs, activate, badge, busy_indicator};
use crate::design::i18n::pick;
use crate::design::theme::Theme;

const KEYBOARD_SCROLL_STEP: Pixels = px(32.);
const MODAL_BODY_CLEARANCE: Pixels = px(64.);
const MIN_MODAL_BODY_HEIGHT: Pixels = px(32.);

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ModalView {
    pub id: String,
    pub replace_id: Option<String>,
    kind: Option<String>,
    path: Option<String>,
    pub title: String,
    text: Option<String>,
    pub choices: Option<Vec<Choice>>,
    selected_value: Option<String>,
}

#[derive(Deserialize)]
pub(super) struct Choice {
    name: String,
    description: Option<String>,
    pub value: String,
    #[serde(default)]
    busy: bool,
}

impl ModalView {
    pub fn decode(payload: &Value) -> serde_json::Result<Self> {
        Self::deserialize(payload)
    }

    pub fn is_generic(&self) -> bool {
        match self.kind.as_deref() {
            Some("usage" | "work" | "orchestrator") => false,
            Some("file") => self.path.as_ref().is_none_or(String::is_empty),
            _ => true,
        }
    }
}

pub(super) struct Menu {
    pub view: ModalView,
    focus: FocusHandle,
    choices: Vec<FocusHandle>,
    scroll: ScrollHandle,
    focused_choice: Cell<Option<usize>>,
}

pub(crate) struct DialogStyle<'a> {
    pub(crate) locale: &'a str,
    pub(crate) limit: Pixels,
    pub(crate) theme: &'a Theme,
}

impl Menu {
    pub fn new(view: ModalView, cx: &App) -> Self {
        Self {
            choices: view
                .choices
                .iter()
                .flatten()
                .map(|_| cx.focus_handle())
                .collect(),
            focus: cx.focus_handle(),
            scroll: ScrollHandle::new(),
            focused_choice: Cell::new(None),
            view,
        }
    }

    pub fn initial_focus(&self) -> &FocusHandle {
        if let Some(value) = self
            .view
            .selected_value
            .as_deref()
            .filter(|value| !value.is_empty())
        {
            if let Some(index) = self
                .view
                .choices
                .iter()
                .flatten()
                .position(|choice| choice.value == value)
            {
                return &self.choices[index];
            }
        }
        self.choices.first().unwrap_or(&self.focus)
    }

    pub fn body(
        &self,
        presenter: &WeakEntity<Dialogs>,
        DialogStyle { locale, limit, theme }: DialogStyle<'_>,
        window: &Window,
    ) -> impl IntoElement + use<> {
        let choice_focus_handles = self.choices.clone();
        let scroll = self.scroll.clone();
        let text = self.view.text.clone().filter(|text| !text.is_empty());
        let focused = focused_choice_index(&choice_focus_handles, window);
        if self.focused_choice.replace(focused) != focused
            && let Some(index) = focused
        {
            scroll.scroll_to_item(index + usize::from(text.is_some()));
        }
        div()
            .id("codebun-modal-body")
            .track_focus(&self.focus)
            .mt(px(7.))
            .pb(px(3.))
            .max_h((limit - MODAL_BODY_CLEARANCE).max(MIN_MODAL_BODY_HEIGHT))
            .flex()
            .flex_col()
            .overflow_y_scroll()
            .track_scroll(&self.scroll)
            .when(self.view.choices.is_some(), |body| {
                body.role(Role::ListBox).aria_label(self.view.title.clone())
            })
            .on_key_down(move |event, window, cx| {
                navigate_menu(&choice_focus_handles, &scroll, &event.keystroke.key, WindowScope { window, cx });
            })
            .when_some(text, |body, text| {
                body.child(
                    div()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_sm.size)
                        .line_height(theme.text_sm.line)
                        .when(self.view.choices.is_some(), |text| text.mb(px(12.)))
                        .child(SelectableText::new(
                            SharedString::from(format!("codebun-modal-text-{}", self.view.id)),
                            text,
                        )),
                )
            })
            .when_some(self.view.choices.as_ref(), |body, choices| {
                body.children(choices.iter().enumerate().map(|(index, choice)| {
                    self.render_choice(index, choice, focused == Some(index), presenter, locale, theme)
                }))
            })
    }

    fn render_choice(
        &self,
        index: usize,
        choice: &Choice,
        is_focused: bool,
        presenter: &WeakEntity<Dialogs>,
        locale: &str,
        theme: &Theme,
    ) -> Button {
        let focus = &self.choices[index];
        let is_current = self.view.selected_value.as_ref() == Some(&choice.value);
        let presenter = presenter.clone();
        let id = self.view.id.clone();
        let choice_value = choice.value.clone();
        activate(
            Button::new(("codebun-modal-choice", index))
                .role(Role::ListBoxOption)
                .aria_selected(is_current)
                .accessibility_label(choice.name.clone())
                .track_focus(focus)
                .w_full()
                .min_h(theme.control.md)
                .justify_start()
                .gap(px(12.))
                .rounded(theme.radius)
                .px(px(8.))
                .py(px(4.))
                .line_height(theme.text_base.line)
                .when(is_focused, |button| button.bg(theme.chrome))
                .hover(|style| style.bg(theme.hover))
                .child(div().flex_shrink_0().child(choice.name.clone()))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .truncate()
                        .text_color(theme.subtle)
                        .text_size(theme.text_sm.size)
                        .child(choice.description.clone().unwrap_or_default()),
                )
                .when(choice.busy, |button| {
                    button.child(busy_indicator(
                        pick(locale, "Carregando", "Loading"),
                        theme,
                    ))
                })
                .when(is_current, |button| {
                    button.child(badge(pick(locale, "atual", "current"), true, theme))
                }),
            move |_, window, cx| {
                let _ = presenter
                    .update(cx, |this, cx| this.choose(&id, &choice_value, window, cx));
            },
        )
    }
}

fn focused_choice_index(handles: &[FocusHandle], window: &Window) -> Option<usize> {
    handles.iter().position(|focus| focus.is_focused(window))
}

fn navigate_menu(handles: &[FocusHandle], scroll: &ScrollHandle, key: &str, WindowScope { window, cx }: WindowScope<'_, App>) {
    let focused = focused_choice_index(handles, window);
    let target = match (key, focused) {
        ("down", Some(index)) => handles.get((index + 1) % handles.len()),
        ("up", Some(index)) => handles.get((index + handles.len() - 1) % handles.len()),
        ("home", Some(_)) => handles.first(),
        ("end", Some(_)) => handles.last(),
        _ => None,
    };
    if let Some(target) = target {
        target.focus(window, cx);
        window.prevent_default();
        cx.stop_propagation();
    } else if focused.is_none() && scroll_menu_by_key(scroll, key) {
        window.refresh();
        cx.stop_propagation();
    }
}

fn scroll_menu_by_key(scroll: &ScrollHandle, key: &str) -> bool {
    let offset = scroll.offset();
    let page_height = scroll.bounds().size.height;
    let vertical_offset = match key {
        "up" => offset.y + KEYBOARD_SCROLL_STEP,
        "down" => offset.y - KEYBOARD_SCROLL_STEP,
        "pageup" => offset.y + page_height,
        "pagedown" => offset.y - page_height,
        "home" => px(0.),
        "end" => -scroll.max_offset().y,
        _ => return false,
    };
    scroll.set_offset(point(offset.x, vertical_offset.clamp(-scroll.max_offset().y, px(0.))));
    true
}

#[cfg(test)]
mod tests {
    use gpui_kit::px;
    use serde_json::{Value, json};

    use super::Menu;
    use crate::shell::dialogs::tests::{press, with_dialogs};

    fn payload() -> Value {
        let choices: Vec<_> = (0..60)
            .map(|index| json!({"name": format!("Option {index}"), "value": index.to_string()}))
            .collect();
        json!({"id": "menu", "title": "Menu", "choices": choices})
    }

    fn assert_visible(menu: &Menu, index: usize) {
        let text_rows = usize::from(menu.view.text.as_ref().is_some_and(|text| !text.is_empty()));
        let viewport = menu.scroll.bounds();
        let offset = menu.scroll.offset().y;
        let row = menu.scroll.bounds_for_item(index + text_rows).unwrap();
        assert!(row.top() + offset >= viewport.top());
        assert!(row.bottom() + offset <= viewport.bottom());
    }

    #[test]
    fn selected_choice_is_visible_when_a_long_menu_opens() {
        with_dialogs(|dialogs, window, cx| {
            let mut modal = payload();
            modal["text"] = json!("Choose an option.");
            modal["selectedValue"] = json!("59");
            dialogs.update(cx, |dialogs, cx| dialogs.modal(&modal, window, cx));
            window.draw(cx).clear(cx);

            let menu = dialogs.read(cx).modal.as_ref().unwrap();
            assert!(menu.choices[59].is_focused(window));
            assert!(menu.scroll.offset().y < px(0.));
            assert_visible(menu, 59);
        });
    }

    #[test]
    fn keyboard_navigation_scrolls_a_long_menu_to_the_focused_choice() {
        with_dialogs(|dialogs, window, cx| {
            dialogs.update(cx, |dialogs, cx| dialogs.modal(&payload(), window, cx));
            window.draw(cx).clear(cx);

            for (key, row) in [("end", 59), ("home", 0), ("up", 59), ("down", 0)] {
                press(key, window, cx);
                window.draw(cx).clear(cx);
                let menu = dialogs.read(cx).modal.as_ref().unwrap();
                assert!(menu.choices[row].is_focused(window));
                assert_eq!(menu.scroll.offset().y == px(0.), row == 0);
                assert_visible(menu, row);
            }

            let scroll = dialogs.read(cx).modal.as_ref().unwrap().scroll.clone();
            scroll.scroll_to_bottom();
            window.draw(cx).clear(cx);
            assert!(scroll.offset().y < px(0.));
            press("tab", window, cx);
            window.draw(cx).clear(cx);
            let menu = dialogs.read(cx).modal.as_ref().unwrap();
            assert!(menu.choices[1].is_focused(window));
            assert_visible(menu, 1);
        });
    }
}
