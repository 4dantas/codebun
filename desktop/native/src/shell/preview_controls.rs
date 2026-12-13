use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::{kit, theme::Theme};
use super::{ghost_button, icon, icon_colors};

pub(crate) const DISABLED_TOOL_OPACITY: f32 = kit::DISABLED_ICON_BUTTON_OPACITY;

pub(crate) fn measure<V: 'static>(
    view: WeakEntity<V>,
    on_resize: fn(&mut V, Bounds<gpui_kit::Pixels>, &mut Context<V>),
) -> impl IntoElement {
    canvas(
        move |bounds, _, cx| {
            cx.defer(move |cx| {
                let _ = view.update(cx, |view, cx| on_resize(view, bounds, cx));
            })
        },
        |_, _, _, _| {},
    )
    .absolute()
    .size_full()
}

pub(crate) fn bar(theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .flex()
        .flex_wrap()
        .items_center()
        .gap(px(8.))
        .min_h(theme.control.lg)
        .px(px(12.))
        .py(px(4.))
        .border_b_1()
        .border_color(theme.line_subtle)
        .text_size(theme.text_sm.size)
        .text_color(theme.muted)
}

pub(crate) fn tool(id: &'static str, name: &str, label: &'static str, is_active: bool, is_enabled: bool, theme: &Theme) -> Stateful<Div> {
    let (color, hover) = icon_colors(is_active, theme);
    ghost_button(id, f32::from(theme.control.xs), is_active, label, theme)
        .role(Role::Button)
        .aria_label(label)
        .child(icon(name, is_active, f32::from(theme.icon.sm), color, hover))
        .map(|button| match is_enabled {
            true => button.tab_index(0).cursor_pointer().focus_visible(|style| {
                let style = if is_active { style } else { style.bg(theme.raised) };
                style.shadow(kit::focus_ring(theme))
            }),
            false => button.opacity(DISABLED_TOOL_OPACITY),
        })
}
