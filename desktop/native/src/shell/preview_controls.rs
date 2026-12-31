use crate::shell::{ButtonLabel, IconColors};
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

pub(crate) struct ToolbarTool<'a> {
    pub(crate) id: &'static str,
    pub(crate) name: &'a str,
    pub(crate) label: &'static str,
    pub(crate) is_active: bool,
    pub(crate) is_enabled: bool,
}

pub(crate) fn tool(ToolbarTool { id, name, label, is_active, is_enabled }: ToolbarTool<'_>, theme: &Theme) -> Stateful<Div> {
    let (color, hover) = icon_colors(is_active, theme);
    ghost_button(id, f32::from(theme.control.xs), ButtonLabel { active: is_active, label }, theme)
        .role(Role::Button)
        .aria_label(label)
        .child(icon(name, is_active, f32::from(theme.icon.sm), IconColors { color, hover }))
        .map(|button| match is_enabled {
            true => button.tab_index(0).cursor_pointer().focus_visible(|style| {
                let style = if is_active { style } else { style.bg(theme.raised) };
                style.shadow(kit::focus_ring(theme))
            }),
            false => button.opacity(DISABLED_TOOL_OPACITY),
        })
}
