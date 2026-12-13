use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::json;

use super::editor::FileTab;
use super::{Files, symbols, text};
use crate::design::kit;
use crate::design::theme::Theme;

impl Files {
    pub(super) fn file_outline(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let tab = self.active()?;
        let theme = Theme::global(cx).clone();
        let ui_locale = self.ui_locale(cx);
        let header = self.outline_header(tab.clone(), ui_locale, &theme, cx);
        let symbol_list = self.is_outline_open.then(|| outline_symbols(&tab, ui_locale, &theme, cx));
        Some(
            div()
                .flex()
                .flex_col()
                .flex_shrink_0()
                .max_h(relative(0.42))
                .border_t_1()
                .border_color(theme.line_subtle)
                .child(header)
                .children(symbol_list)
                .into_any_element(),
        )
    }

    fn outline_header(&self, tab: Entity<FileTab>, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let is_open = self.is_outline_open;
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .h(theme.control.lg)
            .when(is_open, |header| header.border_b_1().border_color(theme.line_subtle))
            .child(
                div()
                    .id("outline-toggle")
                    .role(Role::Button)
                    .aria_label(text::outline(ui_locale))
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .items_center()
                    .gap(px(6.))
                    .h_full()
                    .px(px(8.))
                    .cursor_pointer()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.muted)
                    .hover(|style| style.bg(theme.hover))
                    .child(kit::icon(if is_open { "ChevronDown" } else { "ChevronRight" }, theme.icon.xs, theme.muted))
                    .child(div().truncate().child(text::outline(ui_locale)))
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.is_outline_open = !this.is_outline_open;
                        this.storage.set_best_effort("codebun.files.outline", &json!(this.is_outline_open));
                        cx.notify();
                    })),
            )
            .child(
                kit::icon_button("outline-search", "Search", text::symbols_jump(ui_locale), theme)
                    .mr(px(4.))
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(move |_, window, cx| symbols::go_to_symbol(tab.clone(), ui_locale, window, cx)),
            )
    }
}

fn outline_symbols(tab: &Entity<FileTab>, ui_locale: &'static str, theme: &Theme, cx: &App) -> Stateful<Div> {
    let found_symbols = tab.read(cx).symbols.clone();
    let mut list = div().id("outline-list").flex().flex_col().min_h_0().overflow_y_scroll().px(px(6.)).pb(px(4.));
    if found_symbols.is_empty() {
        list = list.child(div().px(px(8.)).py(px(4.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(text::symbols_empty(ui_locale)));
    }
    for (index, symbol) in found_symbols.into_iter().enumerate() {
        let tab = tab.clone();
        list = list.child(
            symbols::row(("outline", index), &symbol, ui_locale, theme)
                .pl(px(8. + symbol.depth.min(8) as f32 * 12.))
                .on_click(move |_, window, cx| {
                    tab.update(cx, |tab, cx| {
                        tab.go_to(symbol.line, symbol.column, window, cx);
                        tab.focus(window, cx);
                    });
                }),
        );
    }
    list
}
