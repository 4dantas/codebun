use gpui_kit::component::skeleton::Skeleton;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::input::{KeyAction, PointerPress, ScreenMapping, fit_screen, is_leave_screen_key, key_action, release_input, scroll_input, text_inputs};
use super::view::AutopilotView;
use crate::conversation::chat::browser::WHEEL_LINE_HEIGHT;
use crate::design::i18n::pick;
use crate::design::key_badge::tooltip;
use crate::design::theme::Theme;

pub(crate) const SCREEN_CONTEXT: &str = "AutopilotScreen";
const STAGE_PADDING: f32 = 12.;
const CONTROL_BORDER: f32 = 2.;
const SMALLEST_SCREEN_HEIGHT: f32 = 96.;

impl AutopilotView {
    pub(super) fn stage(&self, cx: &mut Context<Self>) -> Div {
        let this = cx.entity().downgrade();
        let area = container_query(move |bounds, _, cx| {
            this.update(cx, |this, cx| this.framed_screen(bounds, cx)).unwrap_or_else(|_| div())
        });
        div().flex_1().min_h_0().px(px(STAGE_PADDING)).child(area)
    }

    fn framed_screen(&mut self, available: Size<Pixels>, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let fitted = fit_screen(available, self.screen);
        let column = div().size_full().flex().flex_col().items_center().justify_center();
        if fitted.height < theme.scale_with_text(px(SMALLEST_SCREEN_HEIGHT)) {
            return column;
        }
        column.child(div().w(fitted.width).h(fitted.height).child(self.screen_surface(&theme, cx)))
    }

    fn mapping_probe(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity().downgrade();
        let screen = self.screen;
        canvas(
            move |bounds, _, cx| {
                let _ = this.update(cx, |this, _| this.mapping = Some(ScreenMapping { bounds, screen }));
            },
            |_, _, _, _| {},
        )
        .absolute()
        .top_0()
        .left_0()
        .size_full()
    }

    fn screen_surface(&self, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let is_controlling = self.is_person_in_control();
        let border = if is_controlling { CONTROL_BORDER } else { 1. };
        let inner_radius = (theme.radius_xl - px(border)).max(px(0.));
        let picture = match self.image.clone() {
            Some(frame) => img(frame).size_full().object_fit(ObjectFit::Fill).rounded(inner_radius).into_any_element(),
            None => Skeleton::new().size_full().rounded(inner_radius).into_any_element(),
        };
        let surface = div()
            .id("autopilot-screen")
            .size_full()
            .rounded(theme.radius_xl)
            .bg(theme.raised)
            .border_color(if is_controlling { theme.accent } else { theme.line })
            .map(|surface| if is_controlling { surface.border_2() } else { surface.border_1() })
            .child(picture)
            .child(self.mapping_probe(cx));
        if is_controlling {
            return self.listen_to_person(surface, cx);
        }
        let offer = pick(&self.locale(cx), "Assumir o controle para usar a tela", "Take control to use the screen");
        surface.tooltip(tooltip(offer))
    }

    fn listen_to_person(&self, surface: Stateful<Div>, cx: &mut Context<Self>) -> Stateful<Div> {
        let buttons = [MouseButton::Left, MouseButton::Right, MouseButton::Middle];
        let surface = surface
            .key_context(SCREEN_CONTEXT)
            .track_focus(&self.focus)
            .on_any_mouse_down(cx.listener(|this, event: &MouseDownEvent, window, cx| {
                window.focus(&this.focus, cx);
                this.press = Some(PointerPress { position: event.position, button: event.button });
                cx.stop_propagation();
            }))
            .on_scroll(cx.listener(Self::scrolled))
            .on_key_down(cx.listener(Self::typed));
        buttons.into_iter().fold(surface, |surface, button| {
            surface
                .on_mouse_up(button, cx.listener(Self::released))
                .on_mouse_up_out(button, cx.listener(Self::released))
        })
    }

    fn released(&mut self, event: &MouseUpEvent, window: &mut Window, cx: &mut Context<Self>) {
        let Some(press) = self.press.take_if(|press| press.button == event.button) else { return };
        if let Some(input) = self.mapping.and_then(|mapping| release_input(press, event.position, mapping)) {
            self.send_input(input, window, cx);
        }
    }

    fn scrolled(&mut self, event: &ScrollEvent, window: &mut Window, cx: &mut Context<Self>) {
        let delta = event.delta.pixel_delta(px(WHEEL_LINE_HEIGHT));
        if let Some(input) = self.mapping.and_then(|mapping| scroll_input(event.position, delta, mapping)) {
            self.send_input(input, window, cx);
        }
        cx.stop_propagation();
    }

    fn typed(&mut self, event: &KeyDownEvent, window: &mut Window, cx: &mut Context<Self>) {
        cx.stop_propagation();
        if is_leave_screen_key(&event.keystroke) {
            return window.blur(cx);
        }
        match key_action(&event.keystroke) {
            Some(KeyAction::Send(input)) => self.send_input(input, window, cx),
            Some(KeyAction::Paste) => {
                let pasted = cx.read_from_clipboard().and_then(|clipboard| clipboard.text()).unwrap_or_default();
                text_inputs(&pasted).into_iter().for_each(|input| self.send_input(input, window, cx));
            }
            None => {}
        }
    }
}
