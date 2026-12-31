use crate::design::WindowScope;
use gpui_kit::base::Button as BaseButton;
use gpui_kit::component::{Disableable as _, Sizable as _};
use gpui_kit::component::button::{Button, ButtonVariant, ButtonVariants as _};
use gpui_kit::component::input::InputState;
use gpui_kit::component::skeleton::Skeleton;
use gpui_kit::component::tooltip::Tooltip;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use crate::design::art::{self, Art};
use crate::design::kit;
use crate::design::theme::Theme;

pub(super) const DETAIL_MARK_SCALE: f32 = 2.;
pub(super) const SKILL_ROW_HEIGHT: Pixels = px(56.);

pub(super) fn labeled_value(label: &'static str, value: impl Into<SharedString>, theme: &Theme) -> Div {
    let value = div().font_family(theme.mono.clone()).text_color(theme.muted).child(value.into());
    labeled(label, value, theme)
}

pub(super) fn labeled(label: &'static str, content: impl IntoElement, theme: &Theme) -> Div {
    div()
        .flex()
        .gap(px(16.))
        .text_size(theme.text_sm.size)
        .child(div().w(px(110.)).flex_shrink_0().text_color(theme.subtle).child(label))
        .child(div().flex_1().min_w_0().child(content))
}

const BADGE_HEIGHT: Pixels = px(18.);

#[derive(Clone, Copy, PartialEq)]
pub enum Variant {
    Primary,
    Secondary,
    Ghost,
    Danger,
}

impl From<Variant> for ButtonVariant {
    fn from(variant: Variant) -> Self {
        match variant {
            Variant::Primary => Self::Primary,
            Variant::Secondary => Self::Secondary,
            Variant::Ghost => Self::Ghost,
            Variant::Danger => Self::Danger,
        }
    }
}

pub(crate) struct ButtonStyle<'a> {
    pub(crate) variant: Variant,
    pub(crate) is_small: bool,
    pub(crate) is_disabled: bool,
    pub(crate) theme: &'a Theme,
}

pub fn button(
    id: impl Into<ElementId>,
    label: impl Into<SharedString>,
    ButtonStyle { variant, is_small, is_disabled, theme }: ButtonStyle<'_>,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Button {
    Button::new(id)
        .with_variant(variant.into())
        .when(is_small, Button::small)
        .h(if is_small { theme.control.xs } else { theme.control.sm })
        .label(label.into())
        .disabled(is_disabled)
        .on_click(on_click)
}

pub(crate) struct IconButtonStyle<'a, Label> {
    pub(crate) glyph: &'a str,
    pub(crate) label: Label,
    pub(crate) variant: Variant,
    pub(crate) is_disabled: bool,
    pub(crate) theme: &'a Theme,
}

pub fn button_icon(
    id: impl Into<ElementId>,
    IconButtonStyle { glyph, label, variant, is_disabled, theme }: IconButtonStyle<'_, impl Into<SharedString>>,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> Button {
    let label: SharedString = label.into();
    let icon_color = match (variant, is_disabled) {
        (_, true) => theme.disabled,
        (Variant::Primary, false) => theme.on_accent,
        (Variant::Secondary, false) => theme.fg,
        (Variant::Ghost, false) => theme.muted,
        (Variant::Danger, false) => theme.error,
    };
    Button::new(id)
        .with_variant(variant.into())
        .small()
        .h(theme.control.xs)
        .accessibility_label(label.clone())
        .disabled(is_disabled)
        .on_click(on_click)
        .child(kit::icon(glyph, theme.icon.md, icon_color))
        .child(label)
}

pub(crate) struct IconButtonLabel<'a, Label> {
    pub(crate) name: &'a str,
    pub(crate) label: Label,
    pub(crate) is_disabled: bool,
    pub(crate) theme: &'a Theme,
}

pub fn icon_button(
    id: impl Into<ElementId>,
    IconButtonLabel { name, label, is_disabled, theme }: IconButtonLabel<'_, impl Into<SharedString>>,
    on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static,
) -> impl IntoElement {
    kit::disabled_icon_button(kit::IconButton::new(id, name, label, theme), is_disabled, on_click)
}

const WRAPPED_TOOLTIP_MAX_WIDTH: Pixels = px(320.);

pub fn wrapped_tooltip(text: impl Into<SharedString>, theme: &Theme) -> impl Fn(&mut Window, &mut App) -> AnyView + 'static {
    let text: SharedString = text.into();
    let (bg, fg, line, size) = (theme.overlay, theme.fg, theme.line, theme.text_sm.size);
    move |window, cx| {
        let text = text.clone();
        Tooltip::element(move |_, _| div().max_w(WRAPPED_TOOLTIP_MAX_WIDTH).child(text.clone()))
            .bg(bg)
            .text_color(fg)
            .border_color(line)
            .text_size(size)
            .build(window, cx)
    }
}

pub fn info_hint(id: impl Into<ElementId>, text: impl Into<SharedString>, theme: &Theme) -> Stateful<Div> {
    let (fg, muted) = (theme.fg, theme.subtle);
    div()
        .id(id)
        .group("button")
        .size(theme.control.xs)
        .flex_shrink_0()
        .flex()
        .items_center()
        .justify_center()
        .tooltip(wrapped_tooltip(text, theme))
        .child(kit::icon("Info", theme.icon.xs, muted).group_hover("button", move |style| style.text_color(fg)))
}

#[derive(Clone, Copy, PartialEq)]
pub enum Tone {
    Neutral,
    Info,
    Success,
    Warning,
}

pub fn badge(label: impl Into<SharedString>, tone: Tone, theme: &Theme) -> Div {
    let color = match tone {
        Tone::Neutral => theme.muted,
        Tone::Info => theme.info,
        Tone::Success => theme.success,
        Tone::Warning => theme.warning,
    };
    crate::screens::settings::ui::badge(label, color, theme)
        .h(BADGE_HEIGHT)
        .flex()
        .items_center()
        .font_family(theme.mono.clone())
}

pub(crate) struct SegmentSelection<'a> {
    pub(crate) id: &'static str,
    pub(crate) labels: &'a [&'static str],
    pub(crate) selected: usize,
}

pub fn segmented(
    SegmentSelection { id, labels, selected }: SegmentSelection<'_>,
    theme: &Theme,
    on_pick: impl Fn(usize, &mut Window, &mut App) + Clone + 'static,
) -> Div {
    kit::segmented_track(theme.raised, theme)
        .children(labels.iter().enumerate().map(|(segment_index, label)| {
            let is_selected = segment_index == selected;
            let pick = on_pick.clone();
            let (hover, fg) = (theme.hover, theme.fg);
            BaseButton::new((id, segment_index))
                .h(theme.control.xs)
                .px(px(10.))
                .rounded(theme.radius_pill)
                .text_size(theme.text_sm.size)
                .text_color(if is_selected { theme.fg } else { theme.muted })
                .map(|this| match is_selected {
                    true => this.bg(theme.active),
                    false => this.hover(move |style| style.bg(hover).text_color(fg)),
                })
                .accessibility_label(*label)
                .on_click(move |_, window, cx| pick(segment_index, window, cx))
                .child(*label)
        }))
}

pub fn skeleton(width: Option<f32>, height: f32) -> Skeleton {
    Skeleton::new().h(px(height)).map(|this| match width {
        Some(width) => this.w(px(width)),
        None => this.w_full(),
    })
}

pub fn placeholder(
    placed: &mut &'static str,
    input: &Entity<InputState>,
    text: &'static str,
    WindowScope { window, cx }: WindowScope<'_, App>,
) {
    if std::mem::replace(placed, text) != text {
        input.update(cx, |input, cx| input.set_placeholder(text, window, cx));
    }
}

pub fn line(text: impl Into<SharedString>, color: Hsla, theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(color).child(text.into())
}

pub fn empty(art: Option<Art>, title: &'static str, text: &'static str, theme: &Theme) -> Div {
    div()
        .flex()
        .flex_col()
        .items_center()
        .gap(px(4.))
        .p(px(24.))
        .children(art.map(|art| art::spot(art, true, theme)))
        .child(div().font_weight(FontWeight::MEDIUM).child(title))
        .child(div().text_size(theme.text_sm.size).text_color(theme.muted).child(text))
}

pub(crate) use crate::design::art::engine_mark;

pub fn field(label: &'static str, control: impl IntoElement, theme: &Theme) -> Div {
    div()
        .flex()
        .flex_col()
        .gap(px(4.))
        .min_w_0()
        .child(div().text_size(theme.text_xs.size).font_weight(FontWeight::MEDIUM).text_color(theme.muted).child(label))
        .child(control)
}
