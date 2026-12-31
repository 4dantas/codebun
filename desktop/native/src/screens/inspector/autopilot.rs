use super::{Inspector, row, text_sm};
use crate::conversation::autopilot_notice::show_screen;
use crate::design::format::now_in_milliseconds;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;
use crate::screens::autopilot::read_screens;
use gpui_kit::*;
use serde_json::Value;

impl Inspector {
    pub(super) fn screen_rows(&self, snapshot: &Value, locale: &str, theme: &Theme) -> Vec<Stateful<Div>> {
        let screens = read_screens(snapshot, self.conversation.as_deref().unwrap_or_default());
        screens.into_iter().filter(|screen| self.pending_filter.is_none() || screen.request.is_some()).map(|screen| {
            let model = self.model.clone();
            let status = screen.status(now_in_milliseconds()).label(locale);
            let (glyph, tint) = if screen.request.is_some() { ("ShieldQuestion", theme.warning) } else { ("Monitor", theme.accent) };
            let label = format!("Autopiloto · {}", screen.label());
            let id = SharedString::from(format!("agent-screen-{}", screen.id));
            kit::focusable_choice(row().id(id), format!("{label} · {status}"), false, theme)
                .gap(px(8.))
                .px(px(8.))
                .py(px(6.))
                .rounded(theme.radius_md)
                .border_1()
                .border_color(if screen.request.is_some() { theme.warning.opacity(0.4) } else { theme.line_subtle })
                .hover(|style| style.bg(theme.hover))
                .cursor_pointer()
                .child(kit::icon(glyph, theme.icon.sm, tint))
                .child(div().flex_1().min_w_0()
                    .child(text_sm(theme).truncate().child(label))
                    .child(div().truncate().text_size(theme.text_xs.size).text_color(tint).child(status)))
                .child(kit::icon("ChevronRight", theme.icon.sm, theme.muted))
                .on_click(move |_, _, cx| show_screen(&model, Some(&screen.id), cx))
        }).collect()
    }

    pub(super) fn screen_header(&self, maximized: bool, locale: &str, theme: &Theme) -> Div {
        let model = self.model.clone();
        let back = kit::icon_button("agents-back", "ArrowLeft", pick(locale, "Agentes", "Agents"), theme)
            .on_click(move |_, _, cx| crate::shell::open_agent(&model, None, cx));
        let (glyph, label) = if maximized {
            ("Minimize2", pick(locale, "Restaurar tamanho", "Restore size"))
        } else {
            ("Maximize2", pick(locale, "Maximizar", "Maximize"))
        };
        let model = self.model.clone();
        let resize = kit::icon_button("screen-maximize", glyph, label, theme)
            .on_click(move |_, _, cx| model.update(cx, |model, cx| model.set_ui(cx, |ui| {
                if let Some(panel) = &mut ui.autopilot {
                    panel.maximized = !panel.maximized;
                }
            })));
        let model = self.model.clone();
        let close = kit::icon_button("screen-close", "X", pick(locale, "Fechar painel", "Close panel"), theme)
            .on_click(move |_, _, cx| model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.inspector = false)));
        row().flex_shrink_0().h(theme.control.lg).px(px(6.)).gap(px(4.))
            .border_b_1().border_color(theme.line_subtle)
            .child(back)
            .child(text_sm(theme).flex_1().min_w_0().truncate().child(format!("{} / Autopiloto", pick(locale, "Agentes", "Agents"))))
            .child(resize)
            .child(close)
    }
}

#[cfg(test)]
mod tests {
    use super::show_screen;
    use gpui_kit::{AppContext as _, platform};
    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use serde_json::json;

    #[test]
    fn screens_open_in_agents_and_return_to_the_board_when_closed() {
        platform::headless().with_assets(gpui_kit::assets::Assets).run(|cx| {
            let (bridge, _) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| {
                model.store.ui.task_id = Some("other".into());
                model.store.snapshot = json!({"conversation":{"id":"c1"}, "autopilotScreens":[
                    {"conversationId":"c1","id":"idle"},
                    {"conversationId":"c1","id":"waiting","waitsFor":"permission"},
                    {"conversationId":"c2","id":"other"},
                ]});
            });
            show_screen(&model, None, cx);
            let ui = &model.read(cx).store.ui;
            assert!(ui.inspector && ui.task_id.is_none());
            assert_eq!(ui.autopilot.as_ref().unwrap().screen_id, "waiting");
            show_screen(&model, Some("other"), cx);
            assert_eq!(model.read(cx).store.ui.autopilot.as_ref().unwrap().screen_id, "waiting");
            show_screen(&model, Some("idle"), cx);
            model.update(cx, |model, _| {
                assert_eq!(model.store.ui.autopilot.as_ref().unwrap().screen_id, "idle");
                let delta = json!({"autopilotScreens":[]});
                assert!(model.store.apply_snapshot(delta.as_object().unwrap().clone(), false).ui);
                assert!(model.store.ui.inspector && model.store.ui.autopilot.is_none());
            });
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
    }
}
