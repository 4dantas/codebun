use std::time::Duration;

use gpui_kit::{
    App, AppContext as _, Bounds, Context, Entity, IntoElement, Keystroke, Render, Window, WindowBounds, WindowOptions, div,
    platform, px, size,
};
use serde_json::{Value, json};

use super::Dialogs;
use crate::{
    design::theme::Theme,
    host::{bridge::Bridge, model::Model},
};

struct DialogHost(Entity<Dialogs>);

impl Render for DialogHost {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        use gpui_kit::ParentElement as _;
        div().children(self.0.read(cx).visual_card("req", &self.0.downgrade(), window, cx))
    }
}

#[test]
fn plain_tooltips_build_and_host_errors_add_one_notification() {
    use gpui_kit::component::{WindowExt as _, tooltip::Tooltip};

    with_dialogs(|_, window, cx| {
        let tooltip = crate::design::key_badge::plain_tooltip("Stop (Esc)");
        assert!(tooltip(window, cx).downcast::<Tooltip>().is_ok());
        assert!(tooltip(window, cx).downcast::<Tooltip>().is_ok());
        let notification_count = window.notifications(cx).len();
        crate::shell::toast_error("CodeBun host closed", window, cx);
        assert_eq!(window.notifications(cx).len(), notification_count + 1);
    });
}

pub(super) fn with_dialogs(test: impl FnOnce(&Entity<Dialogs>, &mut Window, &mut App) + 'static) {
    with_dialogs_at_size(size(px(800.), px(600.)), test);
}

pub(super) fn with_dialogs_at_size(
    viewport: gpui_kit::Size<gpui_kit::Pixels>,
    test: impl FnOnce(&Entity<Dialogs>, &mut Window, &mut App) + 'static,
) {
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        crate::design::kit::bind_dialog_control_keys(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
        let (_events, inbound) = futures::channel::mpsc::unbounded();
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let options = WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(Bounds::centered(None, viewport, cx))),
            ..WindowOptions::default()
        };
        let (handle, host) = gpui_kit::open_window(options, cx, |window, cx| {
            let open_empty = |_: &str, _: &Entity<Model>, cx: &mut App| cx.new(|_| gpui_kit::EmptyView).into();
            let documents = super::DocumentViews { model, open_markdown: open_empty, open_html: open_empty };
            let dialogs = cx.new(|cx| Dialogs::new(documents, window, cx));
            cx.new(|_| DialogHost(dialogs))
        })
        .unwrap();
        let dialogs = host.read(cx).0.clone();
        handle.update(cx, |_, window, cx| test(&dialogs, window, cx)).unwrap();
        cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
    });
}

pub(super) fn snapshot(dialogs: &Entity<Dialogs>, snapshot: Value, window: &mut Window, cx: &mut App) {
    let model = dialogs.read(cx).model.clone();
    model.update(cx, |model, _| model.store.snapshot = snapshot);
    dialogs.update(cx, |dialogs, cx| dialogs.snapshot(window, cx));
}

pub(super) fn question_snapshot(questions: Value) -> Value {
    json!({"permissions": [
        {"id": "req", "actorId": "actor", "title": "Request", "questions": questions}
    ]})
}

pub(super) fn press(key: &'static str, window: &mut Window, cx: &mut App) {
    window.dispatch_keystroke(Keystroke::parse(key).unwrap(), cx);
}

fn confirms_with_enter_on_the_first_control(controls: fn() -> gpui_kit::Div) -> bool {
    use gpui_kit::ParentElement as _;
    use gpui_kit::component::WindowExt as _;
    use std::sync::atomic::{AtomicBool, Ordering};

    let was_confirmed = std::sync::Arc::new(AtomicBool::new(false));
    let confirmed = was_confirmed.clone();
    with_dialogs(move |_, window, cx| {
        window.open_dialog(cx, move |dialog, _, _| {
            let confirmed = confirmed.clone();
            let cancel = crate::design::kit::small_button("cancel", "Cancel").on_click(|_, _, _| {});
            dialog.child(controls().child(cancel)).on_ok(move |_, _, _| {
                confirmed.store(true, Ordering::Relaxed);
                false
            })
        });
        window.draw(cx).clear(cx);
        press("tab", window, cx);
        window.draw(cx).clear(cx);
        press("enter", window, cx);
    });
    was_confirmed.load(Ordering::Relaxed)
}

#[test]
fn enter_on_a_dialog_control_does_not_confirm_the_dialog() {
    assert!(!confirms_with_enter_on_the_first_control(crate::design::kit::dialog_controls));
}

#[test]
fn enter_on_a_plain_dialog_button_confirms_the_dialog() {
    assert!(confirms_with_enter_on_the_first_control(gpui_kit::div));
}

#[test]
fn escape_on_one_question_shows_the_next() {
    with_dialogs(|dialogs, window, cx| {
        use gpui_kit::component::WindowExt as _;
        let questions = json!([{"question": "Pick", "options": ["a"]}]);
        let both = json!({"permissions": [
            {"id": "one", "actorId": "actor", "title": "One", "questions": questions},
            {"id": "two", "actorId": "actor", "title": "Two", "questions": questions},
        ]});
        snapshot(dialogs, both, window, cx);
        window.draw(cx).clear(cx);
        press("escape", window, cx);
        let dialogs = dialogs.clone();
        window.defer(cx, move |window, cx| {
            assert_eq!(dialogs.read(cx).question.as_ref().unwrap().request.id, "two");
            assert!(window.has_active_dialog(cx));
        });
    });
}

#[test]
fn what_was_picked_before_answering_later_reaches_the_card() {
    with_dialogs(|dialogs, window, cx| {
        let questions = json!([{"question":"Pick", "options":["a","b"]}, {"question":"Why?", "options":["c"]}]);
        snapshot(dialogs, question_snapshot(questions), window, cx);
        window.draw(cx).clear(cx);
        press("2", window, cx);
        dialogs.update(cx, |dialogs, cx| dialogs.defer_question(window, cx));
        let mut draft = super::questions::saved("req", cx).unwrap().clone();
        assert_eq!(draft.advance(false), super::questions::Advance::Moved);
        assert_eq!(draft.advance(true), super::questions::Advance::Finished(json!({"allow":true, "answers":{"Pick":"b"}})));
    });
}

#[test]
fn deferred_secret_survives_snapshot_updates_until_its_id_disappears() {
    with_dialogs(|dialogs, window, cx| {
        let mut original = question_snapshot(json!([{"question":"Token"}]));
        original["permissions"][0]["kind"] = json!("secret");
        snapshot(dialogs, original.clone(), window, cx);
        dialogs.update(cx, |dialogs, cx| dialogs.defer_question(window, cx));
        original["permissions"][0]["questions"][0]["question"] = json!("Token updated");
        snapshot(dialogs, original.clone(), window, cx);
        assert!(super::questions::saved("req", cx).is_none());
        assert!(dialogs.read(cx).question.is_none());
        assert!(!dialogs.read(cx).sending.contains("req"));

        super::questions::reopen("req", window, cx);
        assert!(dialogs.read(cx).question.as_ref().unwrap().answer().is_none());
        dialogs.update(cx, |dialogs, cx| dialogs.defer_question(window, cx));
        snapshot(dialogs, json!({"permissions":[]}), window, cx);
        assert!(!dialogs.read(cx).later.contains_key("req"));
        snapshot(dialogs, original, window, cx);
        assert!(dialogs.read(cx).question.is_some());
    });
}

#[test]
fn deferred_question_stays_closed_when_its_conversation_returns() {
    with_dialogs(|dialogs, window, cx| {
        let mut original = question_snapshot(json!([{"question":"Pick", "options":["a"]}]));
        original["conversation"] = json!({"id":"first"});
        snapshot(dialogs, original.clone(), window, cx);
        assert!(dialogs.read(cx).question.is_some());
        dialogs.update(cx, |dialogs, cx| dialogs.dismiss(false, window, cx));

        snapshot(dialogs, json!({"conversation":{"id":"second"}, "permissions": []}), window, cx);
        snapshot(dialogs, original, window, cx);
        assert!(dialogs.read(cx).question.is_none());

        super::questions::reopen("req", window, cx);
        assert!(dialogs.read(cx).question.is_some());
    });
}
