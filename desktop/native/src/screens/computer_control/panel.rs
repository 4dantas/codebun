use std::time::{Duration, Instant};

use gpui_kit::component::{Disableable as _, Icon, Sizable as _};
use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::scroll::{Scrollbar, ScrollbarMode};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::shortcuts::{PermissionKeypress, PermissionShortcut, SHORTCUT_EVENT};
use super::state::{ANSWER_ARMING_DELAY, ControlState, PanelAction, PanelSession, PermissionPrompt, Phase, read_clock, read_control_state};
use super::window::{DESIGN_PANEL_WIDTH, PANEL_MAX_HEIGHT, panel_options, panel_width};
use crate::conversation::bars::approval_button;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::screens::permission_mode::{PermissionScope, menu_arrow};
use crate::design::theme::Theme;
use crate::host::model::{Model, ModelEvent};

#[cfg(target_os = "linux")]
mod desktop_shortcuts;
#[cfg(test)]
mod tests;

const HEADLINE_LINES: usize = 2;
const CONTROL_RADIUS: Pixels = px(22.);
const STATUS_MARK: Pixels = px(36.);
const STATUS_DOT: Pixels = px(11.);
const MIN_BUTTON_HEIGHT: Pixels = px(34.);
const COUNTDOWN_REFRESH: Duration = Duration::from_millis(200);

pub fn open_when_controlled(model: Entity<Model>, cx: &mut App) {
    let mut is_open = false;
    let kept_alive_model = model.clone();
    cx.subscribe(&model, move |_, event: &ModelEvent, cx| {
        if is_open || !matches!(event, ModelEvent::Changed(changed) if changed.snapshot) {
            return;
        }
        let store = &kept_alive_model.read(cx).store;
        if read_control_state(&store.snapshot, store.locale()).is_none() {
            return;
        }
        is_open = true;
        let model = kept_alive_model.clone();
        cx.defer(move |cx| open(model, cx));
    })
    .detach();
}

fn open(model: Entity<Model>, cx: &mut App) {
    let width = panel_width(Theme::global(cx).scale_with_text(DESIGN_PANEL_WIDTH));
    let options = panel_options(width, cx);
    if let Err(error) = cx.open_window(options, |window, cx| cx.new(|cx| ControlPanel::new(model, window, cx))) {
        eprintln!("codebun-ui: could not open the computer control panel: {error}");
        cx.quit();
    }
}

struct ControlPanel {
    model: Entity<Model>,
    focus: FocusHandle,
    last_notice: Option<String>,
    session: PanelSession,
    is_countdown_scheduled: bool,
    #[cfg(target_os = "linux")]
    preview: super::preview::PointerPreview,
    #[cfg(target_os = "linux")]
    desktop_shortcuts: Option<desktop_shortcuts::DesktopShortcuts>,
    _model_changes: Subscription,
    _theme_changes: Subscription,
}

impl ControlPanel {
    fn new(model: Entity<Model>, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        let _model_changes = cx.subscribe(&model, |this: &mut Self, _, event: &ModelEvent, cx| {
            match event {
                ModelEvent::Changed(changed) if changed.snapshot => this.follow_snapshot(cx),
                ModelEvent::Other(name, payload) if name == SHORTCUT_EVENT => {
                    if let Ok(keypress) = serde_json::from_value::<PermissionKeypress>(payload.clone()) {
                        this.answer_shortcut(keypress, cx);
                    }
                }
                _ => {}
            }
        });
        let _theme_changes = cx.observe_global::<Theme>(|_, cx| cx.notify());
        let mut panel = Self {
            model,
            focus,
            last_notice: None,
            session: PanelSession::default(),
            is_countdown_scheduled: false,
            #[cfg(target_os = "linux")]
            preview: Default::default(),
            #[cfg(target_os = "linux")]
            desktop_shortcuts: None,
            _model_changes,
            _theme_changes,
        };
        panel.follow_snapshot(cx);
        panel
    }

    fn locale(&self, cx: &App) -> &'static str {
        self.model.read(cx).store.locale()
    }

    fn follow_snapshot(&mut self, cx: &mut Context<Self>) {
        let store = &self.model.read(cx).store;
        let state = read_control_state(&store.snapshot, store.locale());
        #[cfg(target_os = "linux")]
        self.preview.follow(&store.snapshot["computerControl"]);
        self.session.follow(state);
        self.refresh_controls(cx);
    }

    fn refresh_controls(&mut self, cx: &mut Context<Self>) {
        #[cfg(target_os = "linux")]
        self.sync_desktop_shortcuts(cx);
        cx.notify();
    }

    fn report_notice_after_frame(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Phase::Announcing(id)) = self.session.state().map(|state| &state.phase) else { return };
        if self.last_notice.as_ref() == Some(id) {
            return;
        }
        let id = id.clone();
        self.last_notice = Some(id.clone());
        cx.on_next_frame(window, move |panel, _, cx| {
            if panel.session.state().is_some_and(|state| state.phase == Phase::Announcing(id.clone())) {
                panel.model.read(cx).call("computerControlNoticeShown", serde_json::json!({ "id": id }), cx).detach();
            }
        });
        window.request_animation_frame();
    }

    fn arm_answers_after_delay(&mut self, cx: &mut Context<Self>) {
        if !self.session.present_decision(Instant::now()) {
            return;
        }
        cx.spawn(async move |panel, cx| {
            cx.background_executor().timer(ANSWER_ARMING_DELAY).await;
            let _ = panel.update(cx, |panel, cx| panel.refresh_controls(cx));
        })
        .detach();
    }

    fn refresh_countdown(&mut self, cx: &mut Context<Self>) {
        let is_counting = self.session.state().is_some_and(|state| state.continues_at.is_some());
        if !is_counting || self.is_countdown_scheduled {
            return;
        }
        self.is_countdown_scheduled = true;
        cx.spawn(async move |panel, cx| {
            cx.background_executor().timer(COUNTDOWN_REFRESH).await;
            let _ = panel.update(cx, |panel, cx| {
                panel.is_countdown_scheduled = false;
                cx.notify();
            });
        })
        .detach();
    }

    fn answer_shortcut(&mut self, keypress: PermissionKeypress, cx: &mut Context<Self>) {
        if let Some(action) = self.session.state().and_then(|state| keypress.action(state)) {
            self.send(action, cx);
        }
    }

    fn panel_key_down(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(shortcut) = PermissionShortcut::from_key(&event.keystroke) else { return };
        let Some(Phase::Asking(prompt)) = self.session.state().map(|state| &state.phase) else { return };
        window.prevent_default();
        cx.stop_propagation();
        if !event.is_held {
            self.answer_shortcut(PermissionKeypress { permission_id: prompt.id.clone(), shortcut }, cx);
        }
    }

    fn send(&mut self, action: PanelAction, cx: &mut Context<Self>) {
        let Some((command, input)) = self.session.send(action, Instant::now()) else { return };
        #[cfg(target_os = "linux")]
        self.desktop_shortcuts.take();
        let reply = self.model.read(cx).call(command, input, cx);
        cx.spawn(async move |panel, cx| {
            if let Err(error) = reply.await {
                eprintln!("codebun-ui: {command} failed: {error}");
            }
            let _ = panel.update(cx, |panel, cx| {
                panel.session.receive_reply();
                panel.refresh_controls(cx);
            });
        })
        .detach();
        cx.notify();
    }

    fn shortcut_label(&self, action: PanelAction, _cx: &App) -> Option<&str> {
        let shortcut = action.shortcut()?;
        #[cfg(target_os = "linux")]
        if self.model.read(_cx).store.snapshot["mainWindowActive"] == false {
            return self.desktop_shortcuts.as_ref()?.label(shortcut);
        }
        Some(shortcut.label())
    }

    fn button(&self, action: PanelAction, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let separate_stop = action == PanelAction::Stop && self.session.state().is_some_and(|state| matches!(state.phase, Phase::Asking(_)));
        let icon = match action {
            PanelAction::Stop => Some("Square"),
            PanelAction::Pause | PanelAction::KeepPaused => Some("Pause"),
            PanelAction::Resume => Some("Play"),
            PanelAction::Allow => Some("Check"),
            PanelAction::Deny | PanelAction::AllowOnce | PanelAction::AllowAlways | PanelAction::Enable(_) | PanelAction::Manual => None,
        };
        let primary = matches!(action, PanelAction::Allow | PanelAction::AllowAlways | PanelAction::Resume);
        let label = if separate_stop { "" } else { action.label(locale) };
        approval_button(SharedString::from(format!("computer-control-{action:?}")), label, primary, theme)
            .h(theme.control.sm.max(MIN_BUTTON_HEIGHT))
            .flex_shrink_0()
            .when(self.session.state().is_some_and(ControlState::is_asking_for_access), |button| button.px(px(8.)))
            .when_some(self.shortcut_label(action, cx), |button, shortcut| {
                let ink = if primary { theme.on_accent } else { theme.fg };
                let hint = crate::design::key_badge::keys(shortcut, theme)
                    .px(px(4.)).text_color(ink).bg(ink.opacity(0.09)).border_color(ink.opacity(0.2));
                button.accessibility_label(format!("{} ({shortcut})", action.label(locale))).child(hint)
            })
            .when_some(icon, |button, name| button.icon(Icon::default().path(kit::icon_path(name)).with_size(theme.icon.sm)))
            .when(action == PanelAction::Stop, |button| button.danger())
            .when(separate_stop, |button| button.mr_auto().tooltip(action.label(locale)).accessibility_label(action.label(locale)))
            .tab_stop(false)
            .disabled(!self.session.is_enabled(action, Instant::now()))
            .on_click(cx.listener(move |panel, _, _, cx| panel.send(action, cx)))
    }
}

fn row() -> Div {
    div().flex().items_center().min_w_0()
}

fn agent_mark(state: &ControlState, theme: &Theme) -> Div {
    let status = match state.phase {
        Phase::Active => theme.success,
        Phase::Paused => theme.warning,
        Phase::Announcing(_) | Phase::Starting | Phase::Asking(_) => theme.info,
    };
    row()
        .relative()
        .flex_shrink_0()
        .justify_center()
        .size(STATUS_MARK)
        .rounded_full()
        .bg(theme.surface)
        .child(crate::design::art::engine_mark(&state.engine, f32::from(theme.icon.lg), theme))
        .child(div().absolute().bottom(px(-1.)).right(px(-1.)).size(STATUS_DOT).rounded_full()
            .bg(status).border_2().border_color(theme.overlay))
}

fn status_badge(icon: &str, label: &'static str, color: Hsla, theme: &Theme) -> Div {
    row()
        .flex_shrink_0()
        .rounded_full()
        .gap(px(4.))
        .px(px(8.))
        .py(px(3.))
        .bg(color.opacity(0.12))
        .text_color(color)
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .font_weight(FontWeight::MEDIUM)
        .child(kit::icon(icon, theme.icon.xs, color))
        .child(label)
}

fn caption(theme: &Theme) -> Div {
    div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted)
}

fn heading(state: &ControlState, locale: &str, theme: &Theme) -> Div {
    let clock = read_clock();
    let summary = state.summary(locale, clock).map(|summary| caption(theme).line_clamp(HEADLINE_LINES).child(summary));
    let title = div().font_weight(FontWeight::SEMIBOLD).line_clamp(HEADLINE_LINES).child(state.headline(locale, clock));
    let is_critical = matches!(state.phase, Phase::Asking(_)) && !state.is_asking_for_access();
    let badge = is_critical.then(|| status_badge("TriangleAlert", pick(locale, "Atenção", "Attention"), theme.warning, theme));
    row()
        .flex_shrink_0()
        .gap(px(10.))
        .child(agent_mark(state, theme))
        .child(div().flex_1().min_w_0().flex().flex_col().gap(px(1.)).child(title).children(summary))
        .children(badge)
}

fn activity(state: &ControlState, locale: &str, theme: &Theme) -> Div {
    let clock = read_clock();
    let is_paused = matches!(state.phase, Phase::Paused);
    let tint = if is_paused { theme.warning } else { theme.info };
    let step = if is_paused { state.headline(locale, clock) } else { state.activity_label(locale) };
    let context = match state.summary(locale, clock) {
        Some(purpose) if !is_paused => format!("{} · {purpose}", state.agent),
        Some(return_notice) => return_notice,
        None => state.agent.clone(),
    };
    let current_step = row()
        .gap(px(6.))
        .child(kit::icon(state.activity_icon(), theme.icon.sm, tint))
        .child(div().truncate().font_weight(FontWeight::SEMIBOLD).child(step));
    row()
        .flex_1()
        .gap(px(9.))
        .child(agent_mark(state, theme))
        .child(div().min_w_0().flex_1().flex().flex_col().child(current_step).child(caption(theme).truncate().child(context)))
}

fn permission_detail(prompt: &PermissionPrompt, state: &ControlState, theme: &Theme) -> Div {
    let body = div().flex().flex_col().flex_shrink_0().gap(px(5.));
    if state.is_asking_for_access() {
        if let Some((notice, purpose)) = prompt.detail.split_once("\n\n") {
            return body
                .child(div().child(notice.to_owned()))
                .child(row().gap(px(6.)).text_color(theme.info)
                    .child(kit::icon("MousePointer2", theme.icon.sm, theme.info))
                    .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(purpose.to_owned())));
        }
    }
    if let Some((details, reason)) = prompt.detail.rsplit_once('\n') {
        return body.child(div().child(details.to_owned())).child(div().text_color(theme.warning).child(reason.to_owned()));
    }
    body.child(prompt.detail.clone())
}

fn permission_body(prompt: &PermissionPrompt, state: &ControlState, window: &mut Window, cx: &mut App) -> impl IntoElement + use<> {
    let theme = Theme::global(cx).clone();
    let color = if state.is_asking_for_access() { theme.info } else { theme.warning };
    let detail_id = ElementId::Name(format!("computer-control-detail-{}", prompt.id).into());
    let scroll = window.use_keyed_state(detail_id.clone(), cx, |_, _| ScrollHandle::default()).read(cx).clone();
    let operation = prompt.operation.iter().map(|(label, content)| {
        div()
            .flex()
            .flex_shrink_0()
            .gap(px(8.))
            .child(div().flex_shrink_0().text_size(theme.text_xs.size).text_color(color).child(*label))
            .child(div().flex_1().min_w_0().font_family(theme.mono.clone()).child(content.clone()))
    });
    let viewport = div()
        .id(detail_id)
        .track_scroll(&scroll)
        .overflow_y_scroll()
        .min_h_0()
        .flex()
        .flex_col()
        .gap(px(4.))
        .pl(px(10.))
        .pr(px(12.))
        .py(px(5.))
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .children(operation)
        .when(!prompt.detail.is_empty(), |body| body.child(permission_detail(prompt, state, &theme)));
    div()
        .relative()
        .flex()
        .flex_col()
        .flex_1()
        .min_h_0()
        .rounded(theme.radius)
        .bg(theme.surface.blend(color.opacity(0.045)))
        .child(viewport)
        .child(Scrollbar::vertical(&scroll).mode(ScrollbarMode::Always))
}

impl ControlPanel {
    fn permission_controls(&self, state: &ControlState, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let manual = state.automatic.map(|mode| mode.disable_button(locale, theme)
            .on_click(cx.listener(|panel, _, _, cx| panel.send(PanelAction::Manual, cx))));
        let buttons = state.actions().iter().map(|&action| {
            let button = self.button(action, locale, theme, cx);
            if action != PanelAction::Allow || state.permission_choices().is_empty() {
                return button.into_any_element();
            }
            let arrow = menu_arrow(self.session.permission_menu_open, locale, theme)
                .h(theme.control.sm.max(MIN_BUTTON_HEIGHT))
                .disabled(!self.session.is_enabled(action, Instant::now()))
                .on_click(cx.listener(|panel, _, _, cx| {
                    panel.session.permission_menu_open = !panel.session.permission_menu_open;
                    cx.notify();
                }));
            row().flex_shrink_0().gap(px(2.)).child(button).child(arrow).into_any_element()
        });
        row().flex_shrink_0().justify_end().gap(px(7.)).children(manual).children(buttons)
    }

    fn card(&mut self, state: &ControlState, theme: &Theme, window: &mut Window, cx: &mut Context<Self>) -> Div {
        let locale = self.locale(cx);
        let controls = self.permission_controls(state, locale, theme, cx);
        let choices = state.permission_choices();
        let show_choices = self.session.permission_menu_open && !choices.is_empty();
        let surface = div()
            .w_full()
            .flex_shrink_0()
            .max_h(PANEL_MAX_HEIGHT)
            .overflow_hidden()
            .flex()
            .flex_col()
            .gap(px(10.))
            .p(px(12.))
            .when(theme.font_size >= px(16.), |panel| panel.py(px(8.)).gap(px(6.)))
            .rounded(CONTROL_RADIUS)
            .border_1()
            .border_color(theme.line_strong)
            .bg(theme.overlay)
            .text_color(theme.fg)
            .font_family(theme.sans.clone())
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line);
        if matches!(state.phase, Phase::Announcing(_) | Phase::Starting) {
            return surface.flex_row().items_center().gap(px(10.))
                .child(div().flex_1().min_w_0().child(heading(state, locale, theme)))
                .child(controls);
        }
        if matches!(state.phase, Phase::Active | Phase::Paused) && !state.is_guiding() {
            return surface.flex_row().items_center().rounded_full().p(px(9.))
                .child(activity(state, locale, theme))
                .child(controls);
        }
        surface
            .child(heading(state, locale, theme))
            .when(show_choices, |panel| panel.child(
                div().id("permission-menu").flex().flex_col().min_h_0().gap(px(4.)).overflow_y_scroll()
                    .children(choices.iter().map(|&choice| {
                        choice.option(PermissionScope::Control, locale, theme)
                            .on_click(cx.listener(move |panel, _, _, cx| panel.send(PanelAction::Enable(choice), cx)))
                    }))
            ))
            .when(!show_choices, |panel| match &state.phase {
                Phase::Asking(prompt) if !prompt.detail.is_empty() || !prompt.operation.is_empty() =>
                    panel.child(permission_body(prompt, state, window, cx)),
                _ => panel,
            })
            .child(controls.flex_wrap())
    }
}

fn fit_window_to_card(cards: Vec<Bounds<Pixels>>, window: &mut Window, cx: &mut App) {
    let Some(card) = cards.first() else { return };
    let viewport = window.viewport_size();
    let height = card.size.height.ceil();
    if (height - viewport.height).abs() >= px(1.) {
        window.defer(cx, move |window, _| window.resize(size(viewport.width, height)));
    }
}

impl Render for ControlPanel {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        #[cfg(target_os = "linux")]
        self.preview.place_panel(window);
        self.report_notice_after_frame(window, cx);
        self.arm_answers_after_delay(cx);
        self.refresh_countdown(cx);
        let card = self.session.state().cloned().map(|state| self.card(&state, &theme, window, cx));
        div().size_full().flex().flex_col()
            .track_focus(&self.focus)
            .capture_key_down(cx.listener(Self::panel_key_down))
            .on_children_prepainted(fit_window_to_card)
            .children(card)
    }
}
