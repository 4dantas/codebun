use super::{ANSWER_ARMING_DELAY, ControlPanel, DESIGN_PANEL_WIDTH, Instant, Model, PANEL_MAX_HEIGHT, Theme};
use super::super::{process::shortcut_message, shortcuts::PermissionShortcut};
use crate::host::bridge::Bridge;
use crate::host::model::ModelEvent;
use crate::screens::permission_mode::click_at;
use gpui_kit::{App, AppContext as _, Bounds, Entity, Keystroke, Window, WindowBounds, WindowOptions, point, px, size};
use serde_json::{Value, json};

enum KeySource {
    Panel,
    MainWindow,
}

fn check_panel_decision(activity: &'static str, keys: &'static str, allow: bool, source: KeySource) {
    let expected = json!({"id":"request", "allow":allow, "always":false});
    check_panel_answer(activity, expected, move |model, window, cx| {
        let stroke = Keystroke::parse(keys).unwrap();
        match source {
            KeySource::Panel => assert!(window.dispatch_keystroke(stroke, cx)),
            KeySource::MainWindow => {
                let shortcut = PermissionShortcut::from_key(&stroke).unwrap();
                let message = shortcut_message(&model.read(cx).store.snapshot, shortcut).unwrap();
                model.update(cx, |_, cx| cx.emit(ModelEvent::Other(
                    message["event"].as_str().unwrap().to_owned(), message["payload"].clone(),
                )));
            }
        }
    });
}

fn check_panel_answer(activity: &'static str, expected: Value, answer: impl FnOnce(&Entity<Model>, &mut Window, &mut App) + 'static) {
    gpui_kit::platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, requests) = Bridge::record_requests();
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge.clone(), inbound, cx));
        model.update(cx, |model, _| {
            model.store.snapshot = json!({"locale":"pt", "computerControl":{
                "phase":"asking", "activity":activity, "agent":"Ana", "engine":"codex",
                "permission":{"id":"request", "title":"Permitir ação?", "detail":"Detalhes da ação\n".repeat(20)}
            }});
        });
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::new(point(px(0.), px(0.)), size(DESIGN_PANEL_WIDTH, PANEL_MAX_HEIGHT)))),
            ..Default::default()
        };
        let handle = cx.open_window(options, |window, cx| cx.new(|cx| {
            let mut panel = ControlPanel::new(model.clone(), window, cx);
            panel.session.present_decision(Instant::now() - ANSWER_ARMING_DELAY);
            panel
        })).unwrap();
        handle.update(cx, |_, window, cx| window.defer(cx, move |window, cx| {
            window.draw(cx).clear(cx);
            window.dispatch_keystroke(Keystroke::parse("enter").unwrap(), cx);
            assert!(requests.try_recv().is_err());
            answer(&model, window, cx);
            cx.defer(move |_| {
                let answer = bridge.reply_to_test_request(&requests, "computerControlAnswer", json!({"result":Value::Null}));
                assert_eq!(answer, expected);
                assert!(requests.try_recv().is_err());
            });
        })).unwrap();
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

#[test]
fn the_panel_arrow_reveals_bypass_even_for_a_long_request() {
    let expected = json!({"id":"request", "allow":true, "bypass":true});
    check_panel_answer("click", expected, |_, window, cx| {
        let arrow = point(DESIGN_PANEL_WIDTH - px(26.), PANEL_MAX_HEIGHT - px(30.));
        click_at(arrow, window, cx);
        window.draw(cx).clear(cx);
        let bypass = point(DESIGN_PANEL_WIDTH / 2., px(158.));
        click_at(bypass, window, cx);
    });
}

#[test]
fn control_enter_on_the_panel_allows_only_this_session() {
    check_panel_decision("activation", "ctrl-enter", true, KeySource::Panel);
}

#[test]
fn control_escape_on_the_panel_denies_the_critical_action() {
    check_panel_decision("click", "ctrl-escape", false, KeySource::Panel);
}

#[test]
fn the_main_window_can_answer_the_floating_panel_without_focusing_it() {
    check_panel_decision("click", "ctrl-enter", true, KeySource::MainWindow);
    check_panel_decision("activation", "ctrl-escape", false, KeySource::MainWindow);
}
