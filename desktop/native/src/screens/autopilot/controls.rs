use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::{Disableable as _, Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::state::{Phase, ScreenState, Status};
use super::view::AutopilotView;
use crate::conversation::autopilot_notice::PersonRequest;
use crate::conversation::bars::approval_button;
use crate::design::format::now_in_milliseconds;
use crate::design::i18n::pick;
use crate::design::key_badge::{key_hint, tooltip};
use crate::design::kit;
use crate::design::theme::Theme;
use crate::screens::inspector::avatar::AvatarPalette;

const AVATAR_SIZE: f32 = 32.;
const STEP_MIN_WIDTH: f32 = 180.;
const LABELLED_ACTION_MIN_WIDTH: f32 = 160.;
const CHOICE_MAX_WIDTH: f32 = 200.;
const STATUS_DOT_SIZE: f32 = 8.;

fn status_color(status: Status, theme: &Theme) -> Hsla {
    match status {
        Status::Starting => theme.info,
        Status::AgentInControl => theme.accent,
        Status::PersonInControl => theme.success,
        Status::WaitingForPerson => theme.warning,
        Status::Paused | Status::Stopped { .. } => theme.muted,
    }
}

struct Action {
    id: &'static str,
    glyph: &'static str,
    label: &'static str,
    command: &'static str,
    is_primary: bool,
}

fn actions_for(state: &ScreenState, locale: &str) -> Vec<Action> {
    if matches!(state.phase, Phase::Starting | Phase::FillingSecret) {
        return Vec::new();
    }
    let control = if state.is_person_in_control {
        Action { id: "autopilot-control", glyph: "Undo2", label: pick(locale, "Devolver ao agente", "Return to agent"), command: "returnControl", is_primary: true }
    } else {
        Action { id: "autopilot-control", glyph: "Hand", label: pick(locale, "Assumir controle", "Take control"), command: "takeControl", is_primary: state.request.is_none() }
    };
    if state.is_person_in_control || state.request.is_some() || state.phase == Phase::Idle {
        return vec![control];
    }
    let pause = if state.phase == Phase::Paused {
        Action { id: "autopilot-pause", glyph: "Play", label: pick(locale, "Retomar", "Resume"), command: "resume", is_primary: false }
    } else {
        Action { id: "autopilot-pause", glyph: "Pause", label: pick(locale, "Pausar", "Pause"), command: "pause", is_primary: false }
    };
    vec![control, pause]
}

impl AutopilotView {
    pub(super) fn header(&self, state: &ScreenState, locale: &str, theme: &Theme) -> Div {
        let status = state.status(now_in_milliseconds());
        let mood = if state.phase == Phase::Active && !state.is_person_in_control { "running" } else { "" };
        let seed = if state.avatar_seed.is_empty() { &state.agent } else { &state.avatar_seed };
        let size = f32::from(theme.scale_with_text(px(AVATAR_SIZE)));
        let step = state.step_label(locale);
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(12.))
            .px(px(12.))
            .py(px(8.))
            .child(AvatarPalette::default().avatar(seed, mood).render(size, &state.engine, theme))
            .child(
                div()
                    .flex()
                    .flex_1()
                    .min_w_0()
                    .flex_wrap()
                    .items_center()
                    .gap_x(px(8.))
                    .gap_y(px(4.))
                    .child(
                        div()
                            .id("autopilot-step")
                            .flex_1()
                            .min_w(theme.scale_with_text(px(STEP_MIN_WIDTH)))
                            .truncate()
                            .text_size(theme.text_sm.size)
                            .line_height(theme.text_sm.line)
                            .font_weight(FontWeight::MEDIUM)
                            .tooltip(tooltip(step.clone()))
                            .child(step),
                    )
                    .child(kit::badge(status.label(locale), status_color(status, theme), theme)),
            )
    }

    pub(super) fn screen_switcher(&self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        let chosen = self.chosen_screen();
        let choices = self.screens.iter().map(|screen| {
            let is_chosen = Some(&screen.id) == chosen.as_ref();
            let status = screen.status(now_in_milliseconds());
            let label = screen.label();
            let description = format!("{label} · {}", status.label(locale));
            let mark = match screen.request {
                Some(PersonRequest::Handover) => kit::icon("Hand", theme.icon.sm, theme.warning).into_any_element(),
                Some(_) => kit::icon("ShieldQuestion", theme.icon.sm, theme.warning).into_any_element(),
                None => div().flex_shrink_0().size(px(STATUS_DOT_SIZE)).rounded_full().bg(status_color(status, theme)).into_any_element(),
            };
            let screen_id = screen.id.clone();
            let choice = div().id(SharedString::from(format!("autopilot-screen-{}", screen.id)));
            kit::focusable_choice(choice, description.clone(), is_chosen, theme)
                .flex()
                .items_center()
                .gap(px(6.))
                .h(theme.control.sm)
                .max_w(theme.scale_with_text(px(CHOICE_MAX_WIDTH)))
                .px(px(10.))
                .rounded(theme.radius_pill)
                .text_size(theme.text_xs.size)
                .text_color(if is_chosen { theme.fg } else { theme.muted })
                .bg(if is_chosen { theme.raised } else { theme.surface })
                .when(!is_chosen, |choice| choice.hover(|style| style.bg(theme.hover)))
                .cursor_pointer()
                .tooltip(tooltip(description))
                .child(mark)
                .child(div().min_w_0().truncate().child(label))
                .on_click(cx.listener(move |this, _, _, cx| crate::conversation::autopilot_notice::show_screen(&this.model, Some(&screen_id), cx)))
        });
        (self.screens.len() > 1).then(|| {
            div().flex().flex_shrink_0().flex_wrap().gap(px(4.)).px(px(12.)).pt(px(8.)).children(choices)
        })
    }

    pub(super) fn control_guide(&self, state: &ScreenState, locale: &str, theme: &Theme) -> Div {
        let request = (!state.handover_request.is_empty()).then(|| {
            div()
                .flex()
                .items_start()
                .gap(px(8.))
                .text_size(theme.text_sm.size)
                .line_height(theme.text_sm.line)
                .child(kit::icon("Hand", theme.icon.sm, theme.accent))
                .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(state.handover_request.clone()))
        });
        let visibility = pick(
            locale,
            "O agente não vê a tela agora. Quando você devolver, ele verá o que estiver aberto.",
            "The agent cannot see the screen now. When you return it, the agent sees what is open.",
        );
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .gap(px(4.))
            .px(px(12.))
            .pt(px(8.))
            .children(request)
            .child(
                div()
                    .flex()
                    .flex_wrap()
                    .items_center()
                    .gap_x(px(12.))
                    .gap_y(px(4.))
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.muted)
                    .child(div().min_w_0().child(visibility))
                    .child(key_hint("Ctrl+Esc", pick(locale, "sai da tela", "leaves the screen"), theme)),
            )
    }

    pub(super) fn actions(&self, state: &ScreenState, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let actions = actions_for(state, locale);
        let automatic = state.automatic;
        let locale = locale.to_owned();
        let is_changing = self.is_changing_control;
        let stop_label = pick(&locale, "Encerrar", "Stop");
        let this = cx.entity().downgrade();
        let theme_for_row = theme.clone();
        let row = container_query(move |bounds, _, cx| {
            let theme = &theme_for_row;
            let control_count = actions.len() + usize::from(automatic.is_some());
            let has_labels = bounds.width >= theme.scale_with_text(px(LABELLED_ACTION_MIN_WIDTH)) * control_count;
            this.update(cx, |_, cx| {
                let buttons = actions.iter().map(|action| {
                    let command = action.command;
                    let label = if has_labels { action.label } else { "" };
                    approval_button(action.id, label, action.is_primary, theme)
                        .icon(Icon::default().path(kit::icon_path(action.glyph)).with_size(theme.icon.sm))
                        .when(!has_labels, |button| button.tooltip(action.label))
                        .disabled(is_changing)
                        .on_click(cx.listener(move |this, _, window, cx| this.change_control(command, window, cx)))
                });
                let stop = approval_button("autopilot-stop", "", false, theme)
                    .danger()
                    .icon(Icon::default().path(kit::icon_path("Square")).with_size(theme.icon.sm))
                    .tooltip(stop_label)
                    .on_click(cx.listener(|this, _, window, cx| this.change_control("stop", window, cx)));
                let manual = automatic.map(|mode| mode.disable_button(&locale, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.change_control("manual", window, cx))));
                div().size_full().flex().items_center().gap(px(8.)).children(buttons).child(div().flex_1()).children(manual).child(stop)
            })
            .unwrap_or_else(|_| div())
        });
        div().flex_shrink_0().h(theme.control.sm + px(16.)).px(px(12.)).py(px(8.)).child(row)
    }
}
