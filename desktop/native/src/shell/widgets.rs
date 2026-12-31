use crate::design::glyph::Glyph;
use gpui_kit::*;
use gpui_kit::prelude::FluentBuilder as _;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::design::key_badge::tooltip;

const COUNT_TEXT_TO_BADGE_RATIO: f32 = 0.75;

pub(crate) struct IconColors {
    pub(crate) color: Hsla,
    pub(crate) hover: Hsla,
}

pub(crate) fn icon(name: &str, active: bool, size: impl Into<Pixels>, IconColors { color, hover }: IconColors) -> Glyph {
    let active_glyph = active.then(|| format!("{name}.active"));
    kit::icon(active_glyph.as_deref().unwrap_or(name), size.into(), color).group_hover("button", move |style| style.text_color(hover))
}

pub(crate) struct ButtonLabel<Label> {
    pub(crate) active: bool,
    pub(crate) label: Label,
}

pub(crate) fn ghost_button(
    id: &'static str,
    size: impl Into<Pixels>,
    ButtonLabel { active, label }: ButtonLabel<impl Into<SharedString>>,
    theme: &Theme,
) -> Stateful<Div> {
    square_button(id, size.into(), active, theme).tooltip(tooltip(label.into()))
}

pub(super) fn square_button(id: &'static str, size: Pixels, active: bool, theme: &Theme) -> Stateful<Div> {
    let (hover, pressed) = (theme.hover, theme.active);
    div()
        .id(id)
        .role(Role::Button)
        .group("button")
        .relative()
        .size(size)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .rounded(theme.radius_md)
        .map(|this| match active {
            true => this.bg(theme.chrome),
            false => this.hover(move |style| style.bg(hover)).active(move |style| style.bg(pressed)),
        })
        .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
}

pub(crate) fn focus_control(control: Stateful<Div>, theme: &Theme) -> Stateful<Div> {
    let ring = kit::focus_ring(theme);
    control.tab_index(0).focus_visible(move |style| style.shadow(ring.clone()))
}

pub(super) fn menu_trigger(
    control: Stateful<Div>,
    is_open: bool,
    label: impl Into<SharedString>,
    toggle: impl Fn(&mut Window, &mut App) + Clone + 'static,
) -> Stateful<Div> {
    let label = label.into();
    let keyboard_toggle = toggle.clone();
    control
        .aria_label(label.clone())
        .when(!is_open, |control| control.tooltip(tooltip(label)))
        .on_mouse_down(MouseButton::Left, move |_, window, cx| {
            cx.stop_propagation();
            window.prevent_default();
            toggle(window, cx);
        })
        .on_click(move |event, window, cx| {
            if event.is_keyboard() {
                keyboard_toggle(window, cx);
            }
        })
}

pub(crate) fn icon_colors(active: bool, theme: &Theme) -> (Hsla, Hsla) {
    if active { (theme.accent, theme.accent) } else { (theme.muted, theme.fg) }
}

pub(crate) fn badged(icon: Glyph, count: usize, (right, top): (f32, f32), theme: &Theme) -> Div {
    let text = if count > 99 { "99+".to_owned() } else { count.to_string() };
    div().relative().flex().child(icon).when(count > 0, |this| {
        this.child(
            div()
                .absolute()
                .right(px(-right))
                .top(px(-top))
                .min_w(theme.icon.xs)
                .h(theme.icon.xs)
                .px(px(2.))
                .flex()
                .items_center()
                .justify_center()
                .rounded(theme.radius_pill)
                .bg(theme.accent)
                .text_color(theme.on_accent)
                .font_family(theme.mono.clone())
                .text_size(theme.icon.xs * COUNT_TEXT_TO_BADGE_RATIO)
                .line_height(theme.icon.xs * COUNT_TEXT_TO_BADGE_RATIO)
                .child(text),
        )
    })
}
