use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{Disableable as _, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

pub(crate) use crate::design::art::engine_mark as engine;
pub(crate) use crate::screens::extensions::ui::{icon_button as icon_action, info_hint};

pub(crate) use crate::design::kit::{panel, panel_header, small_button as button};

pub(crate) fn row(label: impl Into<SharedString>, description: Option<SharedString>, theme: &Theme) -> Div {
    div()
        .min_h(theme.control.lg)
        .w_full()
        .px(px(16.))
        .py(px(12.))
        .flex()
        .flex_wrap()
        .items_center()
        .gap_x(px(24.))
        .gap_y(px(12.))
        .border_b_1()
        .border_color(theme.line_subtle)
        .child(
            div()
                .flex_1()
                .min_w(px(160.))
                .child(div().font_weight(FontWeight::MEDIUM).child(label.into()))
                .children(description.map(|description| {
                    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(description)
                })),
        )
}

const BADGE_TINT: f32 = 0.15;
const BADGE_MINIMUM_CONTRAST: f32 = 4.5;
const BADGE_COLOR_STEPS: u8 = 20;

fn relative_luminance(color: Hsla) -> f32 {
    let color = color.to_rgb();
    let linear = |channel: f32| if channel <= 0.04045 { channel / 12.92 } else { ((channel + 0.055) / 1.055).powf(2.4) };
    0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b)
}

fn contrast_ratio(first: Hsla, second: Hsla) -> f32 {
    let (first, second) = (relative_luminance(first), relative_luminance(second));
    (first.max(second) + 0.05) / (first.min(second) + 0.05)
}

fn badge_ink(color: Hsla, background: Hsla, theme: &Theme) -> Hsla {
    let painted_background = theme.surface.blend(background);
    if contrast_ratio(color, painted_background) >= BADGE_MINIMUM_CONTRAST {
        return color;
    }
    (1..=BADGE_COLOR_STEPS)
        .map(|step| color.blend(theme.fg.opacity(f32::from(step) / f32::from(BADGE_COLOR_STEPS))))
        .find(|ink| contrast_ratio(*ink, painted_background) >= BADGE_MINIMUM_CONTRAST)
        .unwrap_or(theme.fg)
}

pub(crate) fn badge(text: impl Into<SharedString>, color: Hsla, theme: &Theme) -> Div {
    let background = if color == theme.muted { theme.raised } else { color.opacity(BADGE_TINT) };
    kit::badge_pill(badge_ink(color, background, theme), background, theme)
        .line_height(theme.text_xs.line)
        .child(text.into())
}

pub(crate) fn mono(text: impl Into<SharedString>, theme: &Theme) -> Div {
    div().font_family(theme.mono.clone()).text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(text.into())
}

pub(crate) fn note(text: impl Into<SharedString>, theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(text.into())
}

pub(crate) fn skeleton(height: f32, theme: &Theme) -> Div {
    div().w_full().h(px(height)).rounded(theme.radius).bg(theme.raised)
}

pub(crate) fn primary(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Button {
    button(id, label).primary()
}

pub(crate) type Pick<V> = std::rc::Rc<dyn Fn(&mut V, SharedString, &mut Window, &mut Context<V>)>;

pub(crate) fn pick_handler<V: 'static>(on_pick: impl Fn(&mut V, SharedString, &mut Window, &mut Context<V>) + 'static) -> Pick<V> {
    std::rc::Rc::new(on_pick)
}

pub(crate) fn segmented<V: 'static>(
    id: &'static str,
    options: Vec<(SharedString, SharedString)>,
    selected_key: &str,
    on_pick: Pick<V>,
    cx: &mut Context<V>,
) -> Div {
    let theme = Theme::global(cx).clone();
    let buttons = options.into_iter().enumerate().map(|(index, (option_key, label))| {
        let is_selected = option_key.as_ref() == selected_key;
        let on_pick = on_pick.clone();
        let hover = theme.hover;
        kit::focusable_choice(div().id((id, index)), label.clone(), is_selected, &theme)
            .px(px(10.))
            .h(theme.control.xs)
            .flex()
            .items_center()
            .rounded_full()
            .text_size(theme.text_sm.size)
            .map(|button| match is_selected {
                true => button.bg(theme.active).text_color(theme.fg),
                false => button.text_color(theme.muted).hover(move |style| style.bg(hover)),
            })
            .on_click(cx.listener(move |view, _, window, cx| on_pick(view, option_key.clone(), window, cx)))
            .child(label)
    });
    kit::segmented_track(theme.raised).children(buttons)
}

pub(crate) fn select<V: 'static>(
    id: &'static str,
    options: Vec<(SharedString, SharedString)>,
    selected_key: &str,
    is_disabled: bool,
    on_pick: Pick<V>,
    cx: &mut Context<V>,
) -> impl IntoElement + use<V> {
    let selected_label = options
        .iter()
        .find(|(option_key, _)| option_key.as_ref() == selected_key)
        .map(|(_, label)| label.clone());
    let selected_key = selected_key.to_owned();
    let weak_view = cx.entity().downgrade();
    Button::new(id)
        .small()
        .label(selected_label.unwrap_or_default())
        .dropdown_caret(true)
        .disabled(is_disabled)
        .dropdown_menu(move |menu: PopupMenu, _, _| {
            options.iter().fold(menu.scrollable(true).max_h(px(360.)), |menu, (option_key, label)| {
                let (weak_view, on_pick, option_key) = (weak_view.clone(), on_pick.clone(), option_key.clone());
                menu.item(
                    PopupMenuItem::new(label.clone())
                        .checked(option_key.as_ref() == selected_key)
                        .on_click(move |_, window, cx| {
                            let _ = weak_view.update(cx, |view, cx| on_pick(view, option_key.clone(), window, cx));
                        }),
                )
            })
        })
}

pub(crate) type Change<V> = std::rc::Rc<dyn Fn(&mut V, f64, &mut Window, &mut Context<V>)>;

pub(crate) fn stepper<V: 'static>(
    id: &'static str,
    current_value: f64,
    (minimum, maximum, step): (f64, f64, f64),
    locale: &str,
    on_change: Change<V>,
    cx: &mut Context<V>,
) -> Div {
    let theme = Theme::global(cx).clone();
    let step_button = |index: usize, icon_name: &'static str, next_value: f64, is_disabled: bool| {
        let on_change = on_change.clone();
        let hover = theme.hover;
        let color = if is_disabled { theme.disabled } else { theme.muted };
        div()
            .id((id, index))
            .size(theme.control.xs)
            .flex()
            .items_center()
            .justify_center()
            .rounded_full()
            .child(kit::icon(icon_name, theme.icon.xs, color))
            .when(!is_disabled, |button| {
                button
                    .tab_index(0)
                    .focus_visible(|style| style.bg(theme.raised).shadow(kit::focus_ring(&theme)))
                    .hover(move |style| style.bg(hover))
                    .on_click(cx.listener(move |view, _, window, cx| on_change(view, next_value, window, cx)))
            })
    };
    let decrease = step_button(
        0, "Minus", step_within_range(current_value, -step, minimum, maximum), current_value <= minimum,
    );
    let increase = step_button(
        1, "Plus", step_within_range(current_value, step, minimum, maximum), current_value >= maximum,
    );
    div()
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(2.))
        .rounded_full()
        .border_1()
        .border_color(theme.line)
        .px(px(2.))
        .child(decrease)
        .child(div().min_w(theme.control.lg).flex().justify_center().font_family(theme.mono.clone()).child(format_stepper_value(current_value, locale)))
        .child(increase)
}

pub(crate) fn step_within_range(current_value: f64, delta: f64, minimum: f64, maximum: f64) -> f64 {
    (((current_value + delta) * 100.).round() / 100.).clamp(minimum, maximum)
}

fn format_stepper_value(number: f64, locale: &str) -> String {
    crate::design::format::number(number, locale, 0, 2)
}

pub(crate) use crate::shell::toast_error;

pub(crate) fn request<V: 'static>(
    model: &Entity<Model>,
    command: &str,
    input: Value,
    window: &mut Window,
    cx: &mut Context<V>,
    on_complete: impl FnOnce(&mut V, Result<Value, String>, &mut Window, &mut Context<V>) + 'static,
) {
    let pending_response = model.read(cx).call(command, input, cx);
    cx.spawn_in(window, async move |weak_view, cx| {
        let response = pending_response.await;
        let _ = weak_view.update_in(cx, |view, window, cx| {
            on_complete(view, response, window, cx);
            cx.notify();
        });
    })
    .detach();
}

pub(crate) fn run<V: 'static>(model: &Entity<Model>, command: &str, input: Value, window: &mut Window, cx: &mut Context<V>) {
    request(model, command, input, window, cx, |_, response, window, cx| {
        if let Err(error) = response {
            toast_error(error, window, cx);
        }
    });
}

pub(crate) fn redraw<V: 'static>(model: &Entity<Model>, cx: &mut Context<V>) -> Subscription {
    cx.subscribe(model, |_, _, event: &ModelEvent, cx| {
        if let ModelEvent::Changed(changes) = event
            && (changes.snapshot || changes.ui)
        {
            cx.notify();
        }
    })
}

#[cfg(test)]
mod tests {
    use super::{format_stepper_value, step_within_range};

    #[test]
    fn stepper_clamps_and_does_not_drift() {
        assert_eq!(step_within_range(1.0, 0.05, 0.5, 2.0), 1.05);
        assert_eq!(step_within_range(0.3, -0.1, 0.3, 5.0), 0.3);
        assert_eq!(step_within_range(0.7, 0.1, 0.3, 5.0), 0.8);
        assert_eq!(format_stepper_value(13.0, "pt"), "13");
        assert_eq!(format_stepper_value(1.05, "en"), "1.05");
        assert_eq!(format_stepper_value(1.05, "pt"), "1,05");
        assert_eq!(format_stepper_value(0.8, "pt"), "0,8");
    }
}

#[cfg(test)]
mod badge_tests {
    use super::{BADGE_MINIMUM_CONTRAST, BADGE_TINT, Theme, badge_ink, contrast_ratio};
    use gpui_kit::{Hsla, black, rgb, white};

    #[test]
    fn pale_badge_ink_reaches_the_minimum_contrast_on_its_tinted_surface() {
        let theme = Theme { surface: white(), fg: black(), ..Theme::default() };
        for color in [Hsla::from(rgb(0xd2630c)), Hsla::from(rgb(0x2d8a22))] {
            let background = color.opacity(BADGE_TINT);
            let surface = theme.surface.blend(background);
            assert!(contrast_ratio(color, surface) < BADGE_MINIMUM_CONTRAST);
            assert!(contrast_ratio(badge_ink(color, background, &theme), surface) >= BADGE_MINIMUM_CONTRAST);
        }
    }
}
