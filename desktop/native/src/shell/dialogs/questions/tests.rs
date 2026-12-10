use super::super::tests::{press, question_snapshot, snapshot, with_dialogs};
use super::{QuestionAnswer, Request, answer, pending};
use serde_json::{Value, json};

fn request(questions: Value) -> Request {
    serde_json::from_value(json!({
        "id": "req", "actorId": "actor", "title": "Request", "questions": questions
    }))
    .unwrap()
}

#[test]
fn sends_single_multi_and_custom_answers_with_original_question_keys() {
    let request = request(json!([
        {"question":"Which?", "options":["a","b"]},
        {"question":"What else?", "options":["x","y"], "multiple":true},
        {"question":"Why?", "options":["default"]}
    ]));
    let answers = [
        QuestionAnswer {
            options: vec!["b".into()],
            ..QuestionAnswer::default()
        },
        QuestionAnswer {
            options: vec!["y".into(), "x".into()],
            ..QuestionAnswer::default()
        },
        QuestionAnswer {
            custom: true,
            options: vec!["default".into()],
            text: "  because\n  ".into(),
        },
    ];
    assert_eq!(
        answer(&request, &answers),
        Some(json!({
            "id":"req", "answer":{"allow":true, "answers":{"Which?":"b","What else?":"y, x","Why?":"because"}}
        }))
    );
}

#[test]
fn includes_legacy_text_only_for_a_single_typed_answer() {
    let free = request(json!([{"question":"Why?", "allowsOtherAnswer":false}]));
    let custom = request(json!([{"question":"Why?", "options":["default"]}]));
    for (request, custom) in [(&free, false), (&custom, true)] {
        let answers = [QuestionAnswer {
            custom,
            text: "  some\ntext ".into(),
            ..QuestionAnswer::default()
        }];
        assert_eq!(
            answer(request, &answers),
            Some(json!({
                "id":"req","answer":{"allow":true,"answers":{"Why?":"some\ntext"},"text":"some\ntext"}
            }))
        );
    }
    let selected = [QuestionAnswer {
        options: vec!["default".into()],
        ..QuestionAnswer::default()
    }];
    assert_eq!(
        answer(&custom, &selected),
        Some(json!({
            "id":"req","answer":{"allow":true,"answers":{"Why?":"default"}}
        }))
    );
}

#[test]
fn requires_an_answer_for_every_question_and_checks_allowed_choices() {
    let request = request(json!([
        {"question":"Pick", "options":["valid"], "allowsOtherAnswer":false, "multiple":true},
        {"question":"Explain"}
    ]));
    let valid = || QuestionAnswer {
        options: vec!["valid".into()],
        ..QuestionAnswer::default()
    };
    let free = || QuestionAnswer {
        text: "ok".into(),
        ..QuestionAnswer::default()
    };
    assert_eq!(answer(&request, &[valid()]), None);
    assert_eq!(
        answer(
            &request,
            &[
                valid(),
                QuestionAnswer {
                    text: " \n ".into(),
                    ..QuestionAnswer::default()
                }
            ]
        ),
        None
    );
    assert_eq!(
        answer(
            &request,
            &[
                QuestionAnswer {
                    options: vec!["invalid".into()],
                    ..QuestionAnswer::default()
                },
                free()
            ]
        ),
        None
    );
    assert_eq!(
        answer(
            &request,
            &[
                QuestionAnswer {
                    custom: true,
                    text: "blocked".into(),
                    ..QuestionAnswer::default()
                },
                free()
            ]
        ),
        None
    );
    assert!(answer(&request, &[valid(), free()]).is_some());
}

#[test]
fn reads_only_questions_from_a_snapshot_and_accepts_null_description_slots() {
    let snapshot = json!({
        "principal": {"engine": "codex"},
        "permissions": [
            {"id":"approval","actorId":"actor","title":"Approve","detail":""},
            {"id":"ask","actorId":"actor","title":"Question","detail":"","questions":[
                {"question":"Pick","options":["a","b"],"descriptions":[null,"second"]}
            ]},
            {"id":"empty","actorId":"actor","title":"Empty","questions":[]}
        ]
    });
    let requests = pending(&snapshot, &Default::default());
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0].id, "ask");
    assert_eq!(
        requests[0].questions[0].descriptions,
        [None, Some("second".into())]
    );
}

#[test]
fn next_and_back_move_focus_when_their_buttons_stop_being_available() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(
            dialogs,
            question_snapshot(json!([
                {"question": "First", "options": ["a"]},
                {"question": "Second", "options": ["b"]}
            ])),
            window,
            cx,
        );
        for step in [1, 0] {
            window.draw(cx).clear(cx);
            let question = dialogs.read(cx).question.as_ref().unwrap();
            question.later.clone().focus(window, cx);
            press("tab", window, cx);
            press("enter", window, cx);

            window.draw(cx).clear(cx);
            let question = dialogs.read(cx).question.as_ref().unwrap();
            assert_eq!(question.step, step);
            assert!(question.controls[step].options[0].is_focused(window));
        }
        press("1", window, cx);
        let question = dialogs.read(cx).question.as_ref().unwrap();
        assert_eq!(question.answers[0].options, ["a"]);
        window.draw(cx).clear(cx);
        press("escape", window, cx);
        assert!(dialogs.read(cx).question.is_none());
    });
}

#[test]
fn non_generic_modal_keeps_focus_on_the_custom_answer() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(
            dialogs,
            question_snapshot(json!([{"question": "Pick", "options": ["a"]}])),
            window,
            cx,
        );
        let question = dialogs.read(cx).question.as_ref().unwrap();
        let focus = question.controls[0].field.focus_handle(cx).unwrap();
        focus.focus(window, cx);
        window.draw(cx).clear(cx);

        dialogs.update(cx, |dialogs, cx| {
            let work = json!({"id": "work", "kind": "work", "title": "Work"});
            dialogs.modal(&work, window, cx);
            assert!(focus.is_focused(window));

            dialogs.modal(&json!({"id": "menu", "title": "Menu"}), window, cx);
            assert!(!focus.is_focused(window));
            dialogs.modal(&work, window, cx);
            assert!(dialogs.modal.is_none());
            assert!(focus.is_focused(window));
        });
    });
}

#[test]
fn ctrl_enter_submits_from_a_chosen_option() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(
            dialogs,
            question_snapshot(json!([{"question": "Pick", "options": ["a", "b"]}])),
            window,
            cx,
        );
        window.draw(cx).clear(cx);
        press("1", window, cx);
        press("ctrl-enter", window, cx);
        assert!(dialogs.read(cx).sending.contains("req"));
    });
}

#[test]
fn ctrl_enter_submits_a_typed_answer_and_shift_enter_does_not() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(
            dialogs,
            question_snapshot(json!([{"question": "Explain"}])),
            window,
            cx,
        );
        window.draw(cx).clear(cx);
        press("a", window, cx);
        press("shift-enter", window, cx);

        let dialogs = dialogs.clone();
        window.defer(cx, move |window, cx| {
            assert!(dialogs.read(cx).question.as_ref().unwrap().complete());
            assert!(dialogs.read(cx).sending.is_empty());
            press("ctrl-enter", window, cx);
            cx.defer(move |cx| assert!(dialogs.read(cx).sending.contains("req")));
        });
    });
}
