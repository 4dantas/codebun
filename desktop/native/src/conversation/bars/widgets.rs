use crate::design::glyph::Glyph;
use gpui_kit::*;
use crate::design::kit;
use gpui_kit::component::button::{Button, ButtonRounded, ButtonVariants as _};
use gpui_kit::component::{Icon, Sizable as _};
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;
use gpui_kit::prelude::FluentBuilder as _;

const PILL_PADDING_X: f32 = 12.;
const PILL_ICON_GAP: f32 = 6.;

pub(super) fn status_mark(id: &'static str, mark: Glyph, label: &'static str) -> Stateful<Div> {
    div()
        .id(id)
        .flex_shrink_0()
        .role(Role::Image)
        .aria_label(label)
        .tooltip(tooltip(label))
        .child(mark)
}
pub(super) fn row() -> Div {
    div().flex().items_center().min_w_0()
}
pub(super) fn footer() -> Div {
    row().flex_wrap().justify_end().gap(px(6.))
}
pub(super) fn card(theme: &Theme) -> Div {
    div()
        .flex_shrink_0()
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(theme.line)
        .bg(theme.surface)
}
pub(super) fn approval(mark: &str, title: impl Into<SharedString>, detail: &str, theme: &Theme) -> Div {
    card(theme)
        .border_color(theme.warning.opacity(0.4))
        .p(px(12.))
        .flex()
        .flex_col()
        .gap(px(8.))
        .child(
            row()
                .gap(px(8.))
                .child(if mark.starts_with("providers/") {
                    svg()
                        .path(mark.to_owned())
                        .size(theme.icon.sm)
                        .flex_shrink_0()
                        .text_color(theme.fg)
                        .into_any_element()
                } else {
                    kit::icon(mark, theme.icon.sm, theme.warning).into_any_element()
                })
                .child(div().flex_1().min_w_0().child(title.into())),
        )
        .when(!detail.is_empty(), |el| {
            el.child(
                div()
                    .id("card-detail")
                    .max_h(px(96.))
                    .overflow_y_scroll()
                    .text_color(theme.muted)
                    .when(mark == "ShieldQuestion", |el| {
                        el.font_family(theme.mono.clone())
                            .text_size(theme.text_code.size)
                            .line_height(theme.text_code.line)
                            .rounded(theme.radius_md)
                            .bg(theme.raised)
                            .px(px(8.))
                            .py(px(6.))
                    })
                    .child(detail.to_owned()),
            )
        })
}
pub(super) fn button(id: impl Into<ElementId>, label: impl Into<SharedString>, is_primary: bool, theme: &Theme) -> Button {
    let pill = kit::small_button(id, label)
        .rounded(ButtonRounded::Size(theme.control.sm))
        .h(theme.control.sm)
        .px(px(PILL_PADDING_X))
        .gap(px(PILL_ICON_GAP))
        .font_weight(FontWeight::MEDIUM);
    if is_primary { pill.primary() } else { pill.secondary() }
}
pub(super) fn button_icon(name: &str, theme: &Theme) -> Icon {
    Icon::default().path(kit::icon_path(name)).with_size(theme.icon.sm)
}
pub(super) fn chevron(open: bool, theme: &Theme) -> Glyph {
    kit::icon("ChevronDown", theme.icon.xs, theme.subtle).when(open, |el| {
        el.with_transformation(Transformation::rotate(radians(std::f32::consts::PI)))
    })
}
