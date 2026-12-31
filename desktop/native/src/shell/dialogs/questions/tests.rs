use super::super::tests::{press, question_snapshot, snapshot, with_dialogs};
use super::render::split_prompt;
use super::{Field, QuestionAnswer, Request, answer, option_titles, pending};
use gpui_kit::component::WindowExt as _;
use serde_json::{Value, json};

fn request(questions: Value) -> Request {
    serde_json::from_value(json!({
        "id": "req", "actorId": "actor", "title": "Request", "questions": questions
    }))
    .unwrap()
}

#[test]
fn recommends_one_option_per_question_without_changing_the_response() {
    let titles = option_titles(["Publicar", "Testar"].into_iter(), true, "pt");
    assert_eq!(titles[0].accessible_label(), "Publicar, Recomendada");
    assert_eq!(titles[1].accessible_label(), "Testar");
    let options = ["Board", "List (Recommended)", "Timeline (Recomendada)"];
    let titles = option_titles(options.into_iter(), true, "pt");
    assert_eq!(titles[0].accessible_label(), "Board");
    assert_eq!(titles[1].accessible_label(), "List, Recomendada");
    assert_eq!(titles[2].accessible_label(), "Timeline");
    assert_eq!(titles[1].option, options[1]);
}

#[test]
fn suggestions_do_not_pick_answers_or_recommend_permission_actions() {
    let titles = option_titles(["Allow", "Deny"].into_iter(), false, "en");
    assert_eq!(titles[0].accessible_label(), "Allow");
    assert!(option_titles(std::iter::empty(), true, "pt").is_empty());
    with_dialogs(|dialogs, window, cx| {
        let questions = json!([{"question":"Where?", "options":["Here","There"], "multiple":true}]);
        snapshot(dialogs, question_snapshot(questions), window, cx);
        window.draw(cx).clear(cx);
        let question = dialogs.read(cx).question.as_ref().unwrap();
        assert!(question.answers[0].options.is_empty());
        assert!(answer(&question.request, &question.answers).is_none());
        press("2", window, cx);
        let question = dialogs.read(cx).question.as_ref().unwrap();
        assert_eq!(answer(&question.request, &question.answers).unwrap()["answer"]["answers"]["Where?"], "There");
    });
}

#[test]
fn copies_the_original_detail_without_the_typed_answer() {
    with_dialogs(|dialogs, window, cx| {
        let detail = "Instruções\n\n  exemplo --opção 'duas palavras'\n";
        let mut pending = question_snapshot(json!([{"question": "Continuar?"}]));
        pending["permissions"][0]["detail"] = json!(detail);
        snapshot(dialogs, pending, window, cx);
        dialogs.update(cx, |dialogs, _| {
            let question = dialogs.question.as_mut().unwrap();
            question.answers[0].text = "Resposta privada".into();
            assert_eq!(question.resolve_clipboard_text(), detail);
        });
    });
}

#[test]
fn copies_the_current_question_when_there_is_no_detail() {
    with_dialogs(|dialogs, window, cx| {
        let pending = question_snapshot(json!([
            {"question": "First?"},
            {"question": "Second?"}
        ]));
        snapshot(dialogs, pending, window, cx);
        dialogs.update(cx, |dialogs, cx| {
            let question = dialogs.question.as_mut().unwrap();
            assert_eq!(question.resolve_clipboard_text(), "First?");
            question.go(1, window, cx);
            assert_eq!(question.resolve_clipboard_text(), "Second?");
        });
    });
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
            ..QuestionAnswer::default()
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
fn sends_the_secret_only_in_the_private_answer_field() {
    let request: Request = serde_json::from_value(json!({
        "id": "req", "actorId": "actor", "title": "Secret", "kind": "secret",
        "questions": [{"question": "Token"}]
    }))
    .unwrap();
    let secret = QuestionAnswer { text: "  private value  ".into(), ..Default::default() };
    assert_eq!(answer(&request, &[secret]), Some(json!({
        "id": "req", "answer": {"allow": true, "secret": "  private value  "}
    })));
}

#[test]
fn uses_a_password_field_and_cancels_on_escape() {
    with_dialogs(|dialogs, window, cx| {
        let mut pending = question_snapshot(json!([{"question": "Token"}]));
        pending["permissions"][0]["kind"] = json!("secret");
        snapshot(dialogs, pending, window, cx);
        window.draw(cx).clear(cx);
        let question = dialogs.read(cx).question.as_ref().unwrap();
        let Field::Secret(input) = &question.controls[0].field else {
            panic!("Secret request must use the masked input");
        };
        assert!(input.read(cx).context_menu_capabilities().is_masked());
        press("escape", window, cx);
        assert!(dialogs.read(cx).question.is_none());
        assert!(dialogs.read(cx).sending.contains("req"));
    });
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

#[test]
fn deferred_question_restores_choices_and_text_after_switching_sessions() {
    with_dialogs(|dialogs, window, cx| {
        let mut original = question_snapshot(json!([
            {"question":"Pick", "options":["a","b"], "multiple":true},
            {"question":"Explain"}
        ]));
        original["conversation"] = json!({"id":"one"});
        snapshot(dialogs, original.clone(), window, cx);
        dialogs.update(cx, |dialogs, cx| {
            let question = dialogs.question.as_mut().unwrap();
            question.select(1, window, cx);
            question.go(1, window, cx);
            let Field::Free(input) = &question.controls[1].field else {
                panic!("Expected the free answer field");
            };
            input.update(cx, |input, cx| input.set_value("Some text", window, cx));
            question.answers[1].text = "Some text".into();
            dialogs.dismiss(false, window, cx);
        });

        snapshot(dialogs, json!({"conversation":{"id":"two"},"permissions":[]}), window, cx);
        snapshot(dialogs, original.clone(), window, cx);
        assert!(dialogs.read(cx).question.is_none());
        super::reopen("req", window, cx);

        let question = dialogs.read(cx).question.as_ref().unwrap();
        assert_eq!(question.step, 1);
        assert_eq!(question.answer().unwrap()["answer"]["answers"], json!({"Pick":"b","Explain":"Some text"}));
        let Field::Free(input) = &question.controls[1].field else {
            panic!("Expected the restored free answer field");
        };
        assert_eq!(input.read(cx).value().as_str(), "Some text");

        dialogs.update(cx, |dialogs, cx| dialogs.dismiss(false, window, cx));
        snapshot(dialogs, json!({"conversation":{"id":"one"},"permissions":[]}), window, cx);
        snapshot(dialogs, original, window, cx);
        assert!(dialogs.read(cx).question.as_ref().unwrap().answer().is_none());
    });
}

#[test]
fn private_operation_defaults_to_once_and_never_resends_input_when_reusing() {
    with_dialogs(|dialogs, window, cx| {
        let mut pending = question_snapshot(json!([{"question": "Token"}]));
        let permission = &mut pending["permissions"][0];
        permission["kind"] = json!("secret");
        permission["privateUse"] = json!({
            "kind":"https", "destination":"https://example.invalid/",
            "operation":"GET", "hasSessionSecret":true
        });
        snapshot(dialogs, pending, window, cx);
        window.draw(cx).clear(cx);
        dialogs.update(cx, |dialogs, _| {
            let question = dialogs.question.as_mut().unwrap();
            assert!(question.answer().is_none());
            question.answers[0].text = "test-marker".into();
            assert_eq!(question.answer().unwrap()["answer"], json!({
                "allow":true, "secret":"test-marker", "secretMode":"once"
            }));
            question.secret_mode = super::SecretMode::ReuseConversation;
            assert_eq!(question.answer().unwrap()["answer"], json!({
                "allow":true, "secretMode":"reuseConversation"
            }));
        });
    });
}

#[test]
fn a_saved_secret_with_the_requested_name_is_chosen_and_saving_sends_a_valid_name_and_scope() {
    with_dialogs(|dialogs, window, cx| {
        let mut pending = question_snapshot(json!([{"question": "Token"}]));
        let permission = &mut pending["permissions"][0];
        permission["kind"] = json!("secret");
        permission["privateUse"] = json!({
            "kind":"command", "destination":"SSH · root@example.invalid · ssh-0000",
            "operation":"[\"/usr/bin/tool\",\"--stdin\"] · stdin", "hasSessionSecret":false,
            "suggestedName":"DEPLOY_KEY",
            "scopes":[{"scope":"project","label":"shop"},{"scope":"space","label":"Geral"},{"scope":"global","label":""}],
            "savedSecrets":[{"name":"OTHER","scope":"global"},{"name":"DEPLOY_KEY","scope":"space"}]
        });
        snapshot(dialogs, pending, window, cx);
        window.draw(cx).clear(cx);
        dialogs.update(cx, |dialogs, _| {
            let question = dialogs.question.as_mut().unwrap();
            assert_eq!(question.answer().unwrap()["answer"], json!({
                "allow":true, "secretMode":"saved", "secretName":"DEPLOY_KEY", "secretScope":"space"
            }));
            question.toggle_saved_secret(super::SecretMode::Saved, 1);
            assert!(question.answer().is_none());
            question.answers[0].text = "test-marker".into();
            question.secret_mode = super::SecretMode::Device;
            question.secret_storage.scope_index = 2;
            question.secret_storage.name = "deploy key 2".into();
            assert_eq!(question.answer().unwrap()["answer"], json!({
                "allow":true, "secret":"test-marker", "secretMode":"device",
                "secretName":"DEPLOY_KEY_2", "secretScope":"global"
            }));
            question.secret_storage.name = "2fa".into();
            assert!(!question.complete());
        });
    });
}

#[test]
fn mcp_reference_confirmation_only_returns_the_duration() {
    with_dialogs(|dialogs, window, cx| {
        let mut pending = question_snapshot(json!([{"question": "API_KEY"}]));
        pending["permissions"][0]["kind"] = json!("secret");
        pending["permissions"][0]["privateUse"] = json!({
            "kind":"mcp", "destination":"example-server",
            "operation":"env", "hasSessionSecret":false, "hasReference":true
        });
        snapshot(dialogs, pending, window, cx);
        window.draw(cx).clear(cx);
        dialogs.update(cx, |dialogs, _| {
            let question = dialogs.question.as_mut().unwrap();
            assert!(question.complete());
            question.secret_mode = super::SecretMode::Device;
            assert_eq!(question.answer().unwrap()["answer"], json!({
                "allow":true, "secretMode":"device"
            }));
        });
    });
}

fn visual_question() -> Value {
    json!({
        "question": "Which layout?", "options": ["Board", "List"],
        "previews": [{"kind":"board"}, {"kind":"list"}],
        "previewItems": [
            {"title":"Test", "stage":"To do", "assignee":"Ana", "due":"2026-05-16"},
            {"title":"Ship", "stage":"Done"}
        ]
    })
}

#[test]
fn choosing_an_option_waits_for_enter_before_the_next_question_and_the_answer() {
    with_dialogs(|dialogs, window, cx| {
        let questions = json!([{"question":"First", "options":["a","b"]}, {"question":"Second", "options":["c"]}]);
        snapshot(dialogs, question_snapshot(questions), window, cx);
        window.draw(cx).clear(cx);
        press("2", window, cx);
        assert_eq!(dialogs.read(cx).question.as_ref().unwrap().step, 0);
        window.draw(cx).clear(cx);
        press("enter", window, cx);
        assert_eq!(dialogs.read(cx).question.as_ref().unwrap().step, 1);
        window.draw(cx).clear(cx);
        press("1", window, cx);
        assert!(dialogs.read(cx).sending.is_empty());
        window.draw(cx).clear(cx);
        press("enter", window, cx);
        assert!(dialogs.read(cx).sending.contains("req"));
    });
}

#[test]
fn arrows_move_the_choice_between_options() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(dialogs, question_snapshot(json!([{"question":"Pick", "options":["a","b","c"]}])), window, cx);
        for (key, chosen) in [("down", "b"), ("down", "c"), ("down", "a"), ("up", "c")] {
            window.draw(cx).clear(cx);
            press(key, window, cx);
            assert_eq!(dialogs.read(cx).question.as_ref().unwrap().answers[0].options, [chosen]);
        }
    });
}

#[test]
fn a_note_belongs_to_the_previewed_option_and_goes_with_the_answer() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(dialogs, question_snapshot(json!([visual_question()])), window, cx);
        window.draw(cx).clear(cx);
        dialogs.update(cx, |dialogs, cx| {
            let question = dialogs.question.as_mut().unwrap();
            question.select(0, window, cx);
            assert_eq!(question.answers[0].options, ["Board"]);
            question.answers[0].notes.insert("Board".into(), " Fewer columns ".into());
            assert_eq!(
                question.answer().unwrap()["answer"],
                json!({"allow":true, "answers":{"Which layout?":"Board"}, "notes":{"Which layout?":"Fewer columns"}})
            );
            question.select(1, window, cx);
            assert_eq!(question.answer().unwrap()["answer"], json!({"allow":true, "answers":{"Which layout?":"List"}}));
            assert_eq!(question.previews[0].as_ref().unwrap().note.read(cx).value().as_str(), "");
            question.select(0, window, cx);
            assert_eq!(question.previews[0].as_ref().unwrap().note.read(cx).value().as_str(), " Fewer columns ");
        });
    });
}

impl super::Dialogs {
    pub(crate) fn check_list_selection_without_submission(
        select: impl FnOnce(gpui_kit::Entity<crate::host::model::Model>, &mut gpui_kit::Window, &mut gpui_kit::App) + 'static,
    ) {
        with_dialogs(move |dialogs, window, cx| {
            snapshot(dialogs, question_snapshot(json!([visual_question()])), window, cx);
            window.draw(cx).clear(cx);
            select(dialogs.read(cx).model.clone(), window, cx);
            assert_eq!(dialogs.read(cx).question.as_ref().unwrap().answers[0].options, ["List"]);
            assert!(dialogs.read(cx).sending.is_empty());
        });
    }
}

#[test]
fn selecting_an_inline_option_does_not_send_or_open_a_dialog() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(dialogs, question_snapshot(json!([visual_question()])), window, cx);
        assert!(!window.has_active_dialog(cx));
        assert!(dialogs.read(cx).visual_card("req", &dialogs.downgrade(), window, cx).is_some());
        assert!(dialogs.read(cx).question.as_ref().unwrap().answer().is_none());
        let focus = dialogs.read(cx).question.as_ref().unwrap().controls[0].options[1].clone();
        focus.focus(window, cx);
        window.draw(cx).clear(cx);
        press("enter", window, cx);
        window.draw(cx).clear(cx);
        assert_eq!(dialogs.read(cx).question.as_ref().unwrap().answers[0].options, ["List"]);
        assert!(dialogs.read(cx).sending.is_empty());
        press("1", window, cx);
        assert_eq!(dialogs.read(cx).question.as_ref().unwrap().answers[0].options, ["Board"]);
        assert!(dialogs.read(cx).sending.is_empty());
        dialogs.update(cx, |dialogs, cx| dialogs.submit(window, cx));
        assert!(dialogs.read(cx).sending.contains("req"));
    });
}

#[test]
fn a_deferred_visual_question_reopens_in_chat_with_its_choice() {
    with_dialogs(|dialogs, window, cx| {
        snapshot(dialogs, question_snapshot(json!([visual_question()])), window, cx);
        dialogs.update(cx, |dialogs, cx| dialogs.question.as_mut().unwrap().select(1, window, cx));
        window.draw(cx).clear(cx);
        press("escape", window, cx);
        assert!(dialogs.read(cx).question.is_none());
        assert!(dialogs.read(cx).has_visual_request("req"));
        assert!(dialogs.read(cx).visual_card("req", &dialogs.downgrade(), window, cx).is_none());
        super::reopen("req", window, cx);
        assert!(!window.has_active_dialog(cx));
        assert_eq!(dialogs.read(cx).question.as_ref().unwrap().answers[0].options, ["List"]);
        assert!(dialogs.read(cx).sending.is_empty());
    });
}

#[test]
fn moving_to_a_text_step_keeps_the_whole_request_in_chat_and_preserves_notes() {
    with_dialogs(|dialogs, window, cx| {
        let mut visual = visual_question();
        visual["multiple"] = json!(true);
        snapshot(dialogs, question_snapshot(json!([visual, {"question":"Why?"}])), window, cx);
        dialogs.update(cx, |dialogs, cx| {
            let question = dialogs.question.as_mut().unwrap();
            question.select(0, window, cx);
            question.answers[0].notes.insert("Board".into(), "Keep columns".into());
            question.select(1, window, cx);
            question.select(1, window, cx);
            assert_eq!(question.chosen_index(0), Some(0));
            question.go(1, window, cx);
        });
        assert!(dialogs.read(cx).visual_card("req", &dialogs.downgrade(), window, cx).is_some());
        assert!(dialogs.read(cx).question_preview(0, &dialogs.downgrade(), true, cx).is_none());
        dialogs.update(cx, |dialogs, cx| {
            let question = dialogs.question.as_mut().unwrap();
            question.go(0, window, cx);
            assert_eq!(question.answers[0].options, ["Board"]);
            assert_eq!(question.answers[0].notes["Board"], "Keep columns");
        });
    });
}

#[test]
fn only_a_statement_after_the_question_becomes_supporting_text() {
    assert_eq!(split_prompt("Where are the keys? kubectl has no context."), ("Where are the keys?", Some("kubectl has no context.")));
    for whole in ["Which one?", "This one? Or that one?", "Tell me why", "Open /a?b=c now"] {
        assert_eq!(split_prompt(whole), (whole, None));
    }
}
