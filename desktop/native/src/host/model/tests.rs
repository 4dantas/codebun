use super::{Bridge, Inbound, Model, ModelEvent};
use crate::design::theme::Theme;
use gpui_kit::component::highlighter::{HighlightTheme, SyntaxHighlighter};
use gpui_kit::component::input::Rope;
use gpui_kit::component::{Theme as ComponentTheme, ThemeMode};
use gpui_kit::{App, AppContext as _, Hsla, platform, rgb};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::Duration;

const TYPESCRIPT_SOURCE: &str = "class Basket {} function count() { const total = 1; return total; }";

fn assert_editor_colors(highlighter: &SyntaxHighlighter, theme: &HighlightTheme, colors: [u32; 3]) {
    let styles = highlighter.styles(&(0..TYPESCRIPT_SOURCE.len()), theme);
    for (identifier, color) in ["Basket", "count", "total"].into_iter().zip(colors) {
        let start = TYPESCRIPT_SOURCE.find(identifier).unwrap();
        let end = start + identifier.len();
        let style = styles.iter().find(|(range, _)| range.start <= start && range.end >= end);
        assert_eq!(style.and_then(|(_, style)| style.color), Some(rgb(color).into()), "{identifier}");
    }
}

fn assert_theme_at_checkpoint(
    checkpoint: &str,
    highlighter: &SyntaxHighlighter,
    light_highlight: &mut Option<Arc<HighlightTheme>>,
    cx: &App,
) {
    let theme = Theme::global(cx);
    let component = ComponentTheme::global(cx);
    assert_eq!(theme.app, component.background);
    assert_eq!(theme.mode, component.mode);
    assert_eq!(theme.mode, component.highlight_theme.appearance);
    match checkpoint {
        "dark" => {
            assert_editor_colors(highlighter, &component.highlight_theme, [0xff9248, 0x7db8f7, 0xf2f5f0]);
            assert_eq!(theme.mode, ThemeMode::Dark);
            assert_eq!(theme.app, Hsla::from(rgb(0x222222)));
        }
        "light" => {
            assert_eq!(theme.mode, ThemeMode::Light);
            assert_eq!(theme.app, Hsla::from(rgb(0xeeeeee)));
            assert_eq!(
                component.highlight_theme.style("keyword").unwrap().color,
                Some(Hsla::from(rgb(0xff0000))),
            );
            assert_editor_colors(highlighter, &component.highlight_theme, [0x176556, 0x2368ad, 0x342338]);
            *light_highlight = Some(component.highlight_theme.clone());
        }
        "unchanged" => {
            assert!(Arc::ptr_eq(light_highlight.as_ref().unwrap(), &component.highlight_theme));
        }
        "fallback" => {
            assert_eq!(theme.mode, ThemeMode::Dark);
            assert_eq!(theme.app, Theme::default().app);
        }
        step => panic!("unknown checkpoint: {step}"),
    }
}

fn queued_inbound(messages: impl IntoIterator<Item = Inbound>) -> (
    futures::channel::mpsc::UnboundedSender<Inbound>,
    futures::channel::mpsc::UnboundedReceiver<Inbound>,
) {
    let (sender, inbound) = futures::channel::mpsc::unbounded();
    for message in messages {
        sender.unbounded_send(message).unwrap();
    }
    (sender, inbound)
}

fn theme_change_messages() -> [Inbound; 10] {
    [
        Inbound::Event("themes".into(), json!([
            {"id": "test-dark", "scheme": "dark", "colors": {"app": "#222222"}},
            {"id": "test-light", "scheme": "light", "colors": {"app": "#eeeeee"},
                "syntax": {"keyword": "#ff0000", "type": "#176556", "definition": "#2368ad", "variable": "#342338"}},
        ])),
        Inbound::Ready(Ok(json!({"snapshot": {"themes": {"active": "test-dark"}}}))),
        Inbound::Event("check".into(), json!("dark")),
        Inbound::Event("snapshot".into(), json!({"themes": {"active": "test-light"}})),
        Inbound::Event("check".into(), json!("light")),
        Inbound::Event("snapshot".into(), json!({"notice": "unrelated delta"})),
        Inbound::Event("check".into(), json!("unchanged")),
        Inbound::Event("snapshot".into(), json!({"themes": {"active": "unknown"}})),
        Inbound::Event("check".into(), json!("fallback")),
        Inbound::Closed,
    ]
}

#[test]
fn snapshot_switches_the_app_component_and_highlight_themes() {
    let (_sender, inbound) = queued_inbound(theme_change_messages());
    let (completed, completion) = std::sync::mpsc::channel();
    platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
        gpui_kit::init(cx);
        Theme::default().install(cx);
        let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let mut highlighter = SyntaxHighlighter::new("typescript");
        highlighter.update(None, &Rope::from(TYPESCRIPT_SOURCE), None);
        let mut light_highlight = None;
        cx.subscribe(&model, move |_, event: &ModelEvent, cx| {
            let ModelEvent::Other(name, step) = event else { return; };
            if name != "check" {
                return;
            }
            let checkpoint = step.as_str().unwrap();
            assert_theme_at_checkpoint(checkpoint, &highlighter, &mut light_highlight, cx);
            if checkpoint == "fallback" {
                completed.send(()).unwrap();
            }
        }).detach();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_secs(2)).await;
            cx.update(|cx| {
                drop(model);
                cx.quit();
            });
        }).detach();
    });
    completion.try_recv().expect("did not reach the fallback theme");
}

#[test]
fn pushes_older_than_ready_do_not_overwrite_it() {
    let (_sender, inbound) = queued_inbound([
        Inbound::Event("snapshot".into(), json!({"version": "0", "principal": {"busy": true}})),
        Inbound::Event("toast".into(), json!("kept")),
        Inbound::Ready(Ok(json!({"snapshot": {"version": "1", "principal": {"busy": false}, "conversation": {"id": "A"}}}))),
        Inbound::Event("snapshot".into(), json!({"notice": "after"})),
        Inbound::Event("restoreDraft".into(), json!({"text": "for A"})),
        Inbound::Event("snapshot".into(), json!({"conversation": {"id": "B"}})),
    ]);
    let (completed, completion) = std::sync::mpsc::channel();
    platform::headless().run(move |cx| {
        let (bridge, _) = Bridge::replay(Value::Null, Vec::new(), Duration::ZERO);
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        let observed_events = std::rc::Rc::new(std::cell::RefCell::new(Vec::new()));
        let events_for_subscription = observed_events.clone();
        cx.subscribe(&model, move |model, event: &ModelEvent, cx| {
            if let ModelEvent::Other(name, _) = event {
                let conversation_id = model.read(cx).store.conversation_id().map(str::to_owned);
                events_for_subscription.borrow_mut().push((name.clone(), conversation_id));
            }
        })
        .detach();
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(50)).await;
            cx.update(|cx| {
                let store = &model.read(cx).store;
                let _ = completed.send((store.busy(), store.snapshot.get("notice").cloned(), observed_events.borrow().clone()));
                cx.quit();
            })
        })
        .detach();
    });
    let (is_busy, notice, observed_events) = completion.try_recv().unwrap();
    assert!(!is_busy, "a push sent before ready's answer overwrote it");
    assert_eq!(notice, Some(json!("after")));
    assert_eq!(observed_events, [
        ("toast".to_owned(), None),
        ("$ready".to_owned(), Some("A".to_owned())),
        ("restoreDraft".to_owned(), Some("A".to_owned())),
    ]);
}

#[test]
fn a_transcript_gap_requests_one_reset_over_the_native_bridge() {
    let full_delta = |sequence, text| json!({"conversationId": "c1", "reset": true, "sequence": sequence,
        "rows": [{"id": 1, "conversationId": "c1", "actorId": "main", "role": "assistant",
            "text": text, "recordedAt": "2026-12-02T00:00:00Z"}]});
    let append_delta = |sequence, text| Inbound::Event("transcript".into(),
        json!({"conversationId": "c1", "reset": false, "sequence": sequence, "rows": [],
            "appends": [{"id": 1, "text": text}]}));
    let (_sender, inbound) = queued_inbound([
        Inbound::Ready(Ok(json!({"snapshot": {"conversation": {"id": "c1"}},
            "transcript": full_delta(1, "before")}))),
        append_delta(3, " incomplete"),
        append_delta(4, " also incomplete"),
        Inbound::Event("transcript".into(), full_delta(5, "recovered")),
        append_delta(6, " ✅"),
    ]);
    let (bridge, requests) = Bridge::record_requests();
    let (completed, completion) = std::sync::mpsc::channel();
    platform::headless().run(move |cx| {
        let model = cx.new(|cx| Model::new(bridge, inbound, cx));
        cx.spawn(async move |cx| {
            cx.background_executor().timer(Duration::from_millis(50)).await;
            cx.update(|cx| {
                completed.send(model.read(cx).store.rows[0].text.clone()).unwrap();
                cx.quit();
            })
        }).detach();
    });
    assert_eq!(completion.try_recv().unwrap(), "recovered ✅");
    let request = serde_json::from_str::<Value>(&requests.try_recv().unwrap()).unwrap();
    assert_eq!(request, json!({"id": 1, "command": "$resyncTranscript", "input": null}));
    assert!(requests.try_recv().is_err());
}
