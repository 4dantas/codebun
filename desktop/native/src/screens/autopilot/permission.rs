use gpui_kit::component::Disableable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::view::{ANSWER_ARMING_DELAY, AutopilotView};
use crate::conversation::autopilot_notice::PersonRequest;
use crate::conversation::bars::approval_button;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::screens::permission_mode::{PermissionChoice, PermissionScope, menu_arrow};
use crate::design::theme::Theme;

const DETAIL_MAX_HEIGHT: f32 = 72.;
const CARD_SIDE_MARGIN: f32 = 12.;
const CARD_TOP_MARGIN: f32 = 8.;

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Decision {
    Deny,
    Allow,
    Enable(PermissionChoice),
}

impl AutopilotView {
    pub(super) fn permission_choices(&self) -> &'static [PermissionChoice] {
        let Some(state) = self.state.as_ref() else { return &[] };
        if state.request != Some(PersonRequest::Permission) { return &[]; }
        PermissionChoice::available(state.automatic)
    }

    pub(super) fn request_card(&self, cx: &mut Context<Self>) -> Option<Div> {
        let state = self.state.as_ref()?;
        let is_handover = state.request == Some(PersonRequest::Handover);
        let request = state.permission.clone()?;
        let theme = Theme::global(cx).clone();
        let locale = self.locale(cx);
        let is_answering = self.answering.is_some();
        let is_armed = self.armed_request.as_ref().is_some_and(|(_, since)| since.elapsed() >= ANSWER_ARMING_DELAY);
        let (glyph, decline, accept) = if is_handover {
            ("Hand", pick(&locale, "Agora não", "Not now"), pick(&locale, "Assumir controle", "Take control"))
        } else {
            ("ShieldQuestion", pick(&locale, "Negar", "Deny"), pick(&locale, "Permitir", "Allow"))
        };
        let deny = approval_button("autopilot-deny", decline, false, &theme)
            .disabled(is_answering)
            .on_click(cx.listener(|this, _, window, cx| this.answer_request(Decision::Deny, window, cx)));
        let allow = approval_button("autopilot-allow", accept, true, &theme)
            .disabled(is_answering || !is_armed)
            .on_click(cx.listener(|this, _, window, cx| this.answer_request(Decision::Allow, window, cx)));
        let choices = self.permission_choices();
        let arrow = (!choices.is_empty()).then(|| {
            menu_arrow(self.permission_menu_open, &locale, &theme)
                .disabled(is_answering || !is_armed)
                .on_click(cx.listener(|this, _, _, cx| {
                    this.permission_menu_open = !this.permission_menu_open;
                    cx.notify();
                }))
        });
        let destination = (!request.destination.is_empty()).then(|| {
            div()
                .flex()
                .gap(px(6.))
                .text_size(theme.text_xs.size)
                .line_height(theme.text_xs.line)
                .child(div().flex_shrink_0().text_color(theme.subtle).child(pick(&locale, "Destino", "Destination")))
                .child(div().flex_1().min_w_0().truncate().font_family(theme.mono.clone()).child(request.destination.clone()))
        });
        let card = div()
            .flex_shrink_0()
            .mx(px(CARD_SIDE_MARGIN))
            .mt(px(CARD_TOP_MARGIN))
            .flex()
            .flex_col()
            .gap(px(4.))
            .px(px(12.))
            .py(px(10.))
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(theme.warning.opacity(0.4))
            .bg(theme.overlay)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(kit::icon(glyph, theme.icon.sm, theme.warning))
                    .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(request.title.clone())),
            )
            .when(!request.detail.is_empty(), |card| {
                card.child(
                    div()
                        .id("autopilot-permission-detail")
                        .max_h(theme.scale_with_text(px(DETAIL_MAX_HEIGHT)))
                        .overflow_y_scroll()
                        .text_color(if is_handover { theme.fg } else { theme.muted })
                        .child(request.detail.clone())
                        .when(!request.typed_text.is_empty(), |detail| {
                            detail.child(div().font_family(theme.mono.clone()).text_color(theme.fg).child(request.typed_text.clone()))
                        }),
                )
            })
            .children(destination)
            .when(self.permission_menu_open, |card| card.children(choices.iter().map(|&choice| {
                choice.option(PermissionScope::Screen, &locale, &theme)
                    .on_click(cx.listener(move |this, _, window, cx| this.answer_request(Decision::Enable(choice), window, cx)))
            })))
            .child(div().flex().flex_wrap().justify_end().gap(px(8.)).child(deny)
                .child(div().flex().items_center().gap(px(2.)).child(allow).children(arrow)));
        Some(card)
    }
}

#[cfg(test)]
mod tests {
    use super::{ANSWER_ARMING_DELAY, AutopilotView, Decision, PermissionChoice, Theme};
    use crate::conversation::autopilot_notice::show_screen;
    use crate::host::{bridge::Bridge, model::Model};
    use gpui_kit::{AppContext as _, Bounds, WindowBounds, WindowOptions, platform, point, px, size};
    use crate::screens::permission_mode::click_at;
    use gpui_kit::Pixels;
    use serde_json::json;
    use std::time::Instant;

    #[test]
    fn only_the_armed_permission_menu_can_enable_automatic_clicks() {
        check_permission_menu(PermissionChoice::Automatic, "automatic", px(104.));
    }

    #[test]
    fn only_the_armed_permission_menu_can_enable_bypass() {
        check_permission_menu(PermissionChoice::Bypass, "bypass", px(20.));
    }

    fn check_permission_menu(choice: PermissionChoice, field: &'static str, distance_above_controls: Pixels) {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge.clone(), inbound, cx));
            model.update(cx, |model, _| {
                model.store.snapshot = json!({"locale":"pt", "conversation":{"id":"chat"}, "autopilotScreens":[{
                    "id":"screen", "conversationId":"chat", "agent":"Ana", "engine":"codex",
                    "phase":"asking", "waitsFor":"permission", "permission":{"id":"request", "title":"Salvar?", "detail":"Salvar rascunho"}
                }]});
            });
            show_screen(&model, Some("screen"), cx);
            let options = WindowOptions {
                window_bounds: Some(WindowBounds::Windowed(Bounds::new(point(px(0.), px(0.)), size(px(360.), px(620.))))),
                ..Default::default()
            };
            let (handle, view) = gpui_kit::open_window(options, cx, |window, cx| {
                cx.new(|cx| AutopilotView::new(model.clone(), window, cx))
            }).unwrap();
            handle.update(cx, |_, window, cx| window.defer(cx, move |window, cx| {
                view.update(cx, |view, cx| {
                    view.armed_request = Some(("request".into(), Instant::now() - ANSWER_ARMING_DELAY));
                    view.answer_request(Decision::Enable(choice), window, cx);
                    assert!(view.answering.is_none());
                    cx.notify();
                });
                window.draw(cx).clear(cx);
                let viewport = window.viewport_size();
                let button_height = Theme::global(cx).control.sm;
                let controls_center = viewport.height - button_height * 1.5 - px(27.);
                let arrow = point(viewport.width - px(40.), controls_center);
                click_at(arrow, window, cx);
                assert!(view.read(cx).permission_menu_open);
                assert!(view.read(cx).answering.is_none());
                window.draw(cx).clear(cx);
                let option = point(viewport.width / 2., controls_center - button_height / 2. - distance_above_controls);
                click_at(option, window, cx);
                let answer = bridge.reply_to_test_request(&requests, "autopilotAnswer", json!({"result":null}));
                assert_eq!(answer, json!({"id":"request", "allow":true, (field):true}));
            })).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }
}
