use crate::design::WindowScope;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};
use gpui_kit::component::{Disableable as _, Icon};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::Value;

use crate::design::kit;
use crate::host::model::{Model, ModelEvent};
use crate::design::theme::Theme;

pub(crate) use crate::design::art::engine_mark as engine;
pub(crate) use crate::screens::extensions::ui::{icon_button as icon_action, info_hint, wrapped_tooltip};

pub(crate) use crate::design::kit::{badge, icon_badge, panel, panel_header, small_button as button};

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

pub(crate) fn mono(text: impl Into<SharedString>, theme: &Theme) -> Div {
    div().font_family(theme.mono.clone()).text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(text.into())
}

const NOTE_ICON_SPACING: Pixels = px(6.);
const NOTE_ICON_BASELINE_OFFSET: Pixels = px(2.);

pub(crate) fn note(text: impl Into<SharedString>, theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(text.into())
}

pub(crate) fn note_with_icon(icon_name: &str, text: impl Into<SharedString>, color: Hsla, theme: &Theme) -> Div {
    div()
        .flex()
        .items_start()
        .gap(NOTE_ICON_SPACING)
        .child(kit::icon(icon_name, theme.icon.sm, color).mt(NOTE_ICON_BASELINE_OFFSET))
        .child(note(text, theme).flex_1().min_w_0().text_color(color))
}

pub(crate) fn skeleton(height: f32, theme: &Theme) -> Div {
    div().w_full().h(px(height)).rounded(theme.radius).bg(theme.raised)
}

pub(crate) fn primary(id: impl Into<ElementId>, label: impl Into<SharedString>) -> Button {
    button(id, label).primary()
}

pub(crate) fn button_with_icon(id: impl Into<ElementId>, icon_name: &str, label: impl Into<SharedString>) -> Button {
    button(id, label).icon(Icon::default().path(kit::icon_path(icon_name)))
}

pub(crate) type Pick<V> = std::rc::Rc<dyn Fn(&mut V, SharedString, &mut Window, &mut Context<V>)>;

pub(crate) fn pick_handler<V: 'static>(on_pick: impl Fn(&mut V, SharedString, &mut Window, &mut Context<V>) + 'static) -> Pick<V> {
    std::rc::Rc::new(on_pick)
}

pub(crate) struct SegmentSelection<'a> {
    pub(crate) id: &'static str,
    pub(crate) options: Vec<(SharedString, SharedString)>,
    pub(crate) selected_key: &'a str,
}

pub(crate) fn segmented<V: 'static>(
    SegmentSelection { id, options, selected_key }: SegmentSelection<'_>,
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
            .rounded(theme.radius_pill)
            .text_size(theme.text_sm.size)
            .map(|button| match is_selected {
                true => button.bg(theme.active).text_color(theme.fg),
                false => button.text_color(theme.muted).hover(move |style| style.bg(hover)),
            })
            .on_click(cx.listener(move |view, _, window, cx| on_pick(view, option_key.clone(), window, cx)))
            .child(label)
    });
    kit::segmented_track(theme.raised, &theme).children(buttons)
}

pub(crate) fn language_picker<V: 'static>(model: &Entity<Model>, locale: &str, cx: &mut Context<V>) -> impl IntoElement + use<V> {
    let model = model.clone();
    let languages = crate::design::i18n::LANGUAGES.into_iter()
        .map(|(code, name)| (code.into(), name.into()))
        .collect();
    let on_pick = pick_handler(move |_, language, window, cx| {
        run(&model, "setLocale", serde_json::json!({"locale": language.as_ref()}), WindowScope { window, cx });
    });
    select(SelectOptions { id: "language", options: languages, selected_key: locale, is_disabled: false }, on_pick, cx)
}

pub(crate) struct SelectOptions<'a> {
    pub(crate) id: &'static str,
    pub(crate) options: Vec<(SharedString, SharedString)>,
    pub(crate) selected_key: &'a str,
    pub(crate) is_disabled: bool,
}

pub(crate) fn select<V: 'static>(
    SelectOptions { id, options, selected_key, is_disabled }: SelectOptions<'_>,
    on_pick: Pick<V>,
    cx: &mut Context<V>,
) -> impl IntoElement + use<V> {
    let selected_label = options
        .iter()
        .find(|(option_key, _)| option_key.as_ref() == selected_key)
        .map(|(_, label)| label.clone());
    let selected_key = selected_key.to_owned();
    let weak_view = cx.entity().downgrade();
    kit::small_button(id, selected_label.unwrap_or_default())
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

pub(crate) struct StepperValue {
    pub(crate) id: &'static str,
    pub(crate) current_value: f64,
    pub(crate) range: (f64, f64, f64),
}

pub(crate) fn stepper<V: 'static>(
    StepperValue { id, current_value, range: (minimum, maximum, step) }: StepperValue,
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
            .rounded(theme.radius_pill)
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
        .rounded(theme.radius_pill)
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

pub(crate) struct SettingsRequest<'a> {
    pub(crate) model: &'a Entity<Model>,
    pub(crate) command: &'a str,
    pub(crate) input: Value,
}

pub(crate) fn request<V: 'static>(
    SettingsRequest { model, command, input }: SettingsRequest<'_>,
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

pub(crate) fn run<V: 'static>(
    model: &Entity<Model>,
    command: &str,
    input: Value,
    WindowScope { window, cx }: WindowScope<'_, Context<'_, V>>,
) {
    request(SettingsRequest { model, command, input }, window, cx, |_, response, window, cx| {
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
