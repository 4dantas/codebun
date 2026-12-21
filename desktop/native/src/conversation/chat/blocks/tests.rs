use super::*;
use super::trail::gap;
use crate::host::store::Store;
use serde_json::json;
use std::io::{self, Write};

fn row(id: i64, role: &str, engine: &str) -> Message {
    Message {
        id,
        role: role.into(),
        engine: Some(engine.into()),
        text: String::new(),
        recorded_at: String::new(),
        conversation_id: "c".into(),
        actor_id: "a".into(),
        mentions: Vec::new(),
        sender: None,
    }
}

fn principal(id: i64, role: &str) -> Message {
    Message {
        actor_id: "principal:c".into(),
        ..row(id, role, "claude")
    }
}

fn shared<const N: usize>(rows: [Message; N]) -> [Arc<Message>; N] {
    rows.map(Arc::new)
}

fn shape(blocks: &[Block]) -> Vec<(i64, bool, usize)> {
    blocks
        .iter()
        .map(|block| (block.key, block.head, block.rows().len()))
        .collect()
}

fn assert_same_rows(before: &Block, after: &Block) {
    assert_eq!(before.rows().len(), after.rows().len());
    assert!(
        before
            .rows()
            .iter()
            .zip(after.rows())
            .all(|(left, right)| Arc::ptr_eq(left, right))
    );
}

#[test]
fn consecutive_steps_group_and_a_change_of_speaker_starts_a_head() {
    let rows = shared([
        row(1, "user", "claude"),
        row(2, "reasoning", "claude"),
        row(3, "activity", "claude"),
        row(4, "activity", "claude"),
        row(5, "assistant", "claude"),
        row(6, "activity", "codex"),
    ]);
    let blocks = group_rows(&rows);
    assert_eq!(
        shape(&blocks),
        [(1, false, 1), (2, true, 3), (5, false, 1), (6, true, 1)]
    );
    assert!(matches!(blocks[0].body, BlockBody::Row(_)));
    assert!(matches!(blocks[3].body, BlockBody::Steps(_)));
}

#[test]
fn textual_tool_reports_remain_standalone() {
    let rows = shared([
        row(1, "assistant", "codex"),
        row(2, "tool", "claude"),
        row(3, "tool", "claude"),
        row(4, "assistant", "codex"),
    ]);
    let blocks = group_rows(&rows);
    assert_eq!(
        shape(&blocks),
        [(1, true, 1), (2, true, 1), (3, false, 1), (4, true, 1)]
    );
    assert!(
        blocks
            .iter()
            .all(|block| matches!(block.body, BlockBody::Row(_)))
    );
}

#[test]
fn sender_identity_and_destination_break_groups() {
    let bento = json!({"id": "bento", "name": "Bento", "engine": "codex"});
    let sent = |id, role| Message {
        sender: Some(bento.clone()),
        ..row(id, role, "claude")
    };
    let rows = shared([
        sent(1, "tool"),
        sent(2, "tool"),
        Message {
            sender: Some(json!({"id": "nico", "name": "Nico", "engine": "codex"})),
            ..sent(3, "tool")
        },
        Message {
            actor_id: "other-recipient".into(),
            ..sent(4, "tool")
        },
        sent(5, "system"),
        sent(6, "user"),
        row(7, "assistant", "codex"),
    ]);
    assert_eq!(
        shape(&group_rows(&rows)),
        [
            (1, true, 1),
            (2, false, 1),
            (3, true, 1),
            (4, true, 1),
            (5, true, 1),
            (6, false, 1),
            (7, true, 1),
        ]
    );
    assert!(rows[..6].iter().all(|row| is_agent_row(row)));
}

#[test]
fn activity_by_different_senders_stays_in_separate_trails() {
    let bento = json!({"id": "bento", "name": "Bento", "engine": "codex"});
    let rows = shared([
        Message {
            sender: Some(bento.clone()),
            ..row(1, "activity", "claude")
        },
        Message {
            sender: Some(bento),
            ..row(2, "activity", "claude")
        },
        Message {
            sender: Some(json!({"id": "nico", "engine": "codex"})),
            ..row(3, "activity", "claude")
        },
    ]);
    assert_eq!(shape(&group_rows(&rows)), [(1, true, 2), (3, true, 1)]);
}

#[test]
fn legacy_notices_keep_their_full_text_without_inferring_a_sender() {
    for text in [
        "Message from bento: **hello**",
        "Mensagem de bento: hello",
        "CodeBun task a (codex) completed: result",
    ] {
        let notice = Arc::new(Message {
            text: text.into(),
            ..row(1, "system", "claude")
        });
        assert!(!is_agent_row(&notice));
        let block = &group_rows(std::slice::from_ref(&notice))[0];
        assert_eq!(block.key, 1);
        assert!(!block.head);
        assert!(matches!(&block.body, BlockBody::Row(row) if Arc::ptr_eq(row, &notice)));
    }
}

#[test]
fn codex_retries_and_transport_fallback_share_one_expandable_history() {
    let notices = [
        "Codex: falha temporária, tentando de novo. Reconnecting... 5/5",
        "Codex: Falling back from WebSockets to HTTPS transport. Request ID: 1234",
        "Codex: falha temporária, tentando de novo. Reconnecting... 1/5",
    ];
    let rows: Vec<_> = notices.iter().enumerate().map(|(index, text)| {
        Arc::new(Message {
            text: text.to_string(),
            recorded_at: format!("2026-01-01T11:1{index}:00Z"),
            ..row(index as i64 + 1, "system", "codex")
        })
    }).collect();
    let mut blocks = Vec::new();
    for end in 1..=rows.len() {
        blocks = regroup_rows(&blocks, &rows[..end]);
        assert_eq!(blocks, group_rows(&rows[..end]));
        assert_eq!(shape(&blocks), [(1, false, end)]);
    }
    let BlockBody::Retries(history) = &blocks[0].body else { panic!() };
    assert_eq!(history, &rows);
    assert_eq!(retry_summary(&rows[1], true, "pt"), "Codex · Troca para HTTPS");
    assert_eq!(retry_summary(&rows[2], true, "pt"), "Codex · Reconectando… 1/5");
    assert_eq!(retry_summary(&rows[2], false, "pt"), "Codex · Falha temporária");
}

#[test]
fn codex_retries_never_hide_final_errors_or_cross_speakers() {
    let retry = |message_id| Message {
        text: "Codex: temporary failure, trying again. stream disconnected".into(),
        ..row(message_id, "system", "codex")
    };
    let mut rows = shared([
        retry(1),
        retry(2),
        Message { actor_id: "other".into(), ..retry(3) },
        Message { conversation_id: "other".into(), ..retry(4) },
        Message { sender: Some(json!({"id": "bento"})), ..retry(5) },
        Message { role: "user".into(), ..retry(6) },
        retry(7),
    ]);
    let before = group_rows(&rows);
    assert_eq!(before.len(), 6);
    assert_eq!(retry_summary(&rows[0], true, "en"), "Codex · Trying again…");
    Arc::make_mut(&mut rows[1]).text = "Codex: failed to complete the request".into();
    let after = regroup_rows(&before, &rows);
    assert_eq!(after, group_rows(&rows));
    assert_eq!(after.len(), rows.len());
    for index in [1, 4, 5] {
        assert!(matches!(&after[index].body, BlockBody::Row(message) if Arc::ptr_eq(message, &rows[index])));
    }
}

#[test]
fn known_run_settings_split_step_groups() {
    let activity = |id, sender_id, name, model, effort| Message {
        sender: Some(
            json!({"id": sender_id, "name": name, "engine": "codex", "model": model, "effort": effort}),
        ),
        ..row(id, "activity", "claude")
    };
    let rows = shared([
        activity(1, "lia", "Lia Lima", "model-a", "high"),
        activity(2, "lia", "Lia Lima", "model-b", "high"),
        activity(3, "lia", "Lia Lima", "model-b", "low"),
        activity(4, "lia-2", "Lia Alves", "model-b", "low"),
    ]);
    assert_eq!(
        shape(&group_rows(&rows)),
        [(1, true, 1), (2, true, 1), (3, true, 1), (4, true, 1)]
    );
}

#[test]
fn subagent_messages_fold_only_in_the_principals_transcript() {
    let bento =
        json!({"id": "bento", "name": "Bento", "engine": "codex", "model": "gpt-6.2-sol"});
    let host = json!({"id": "principal:c", "name": "Principal", "engine": "claude"});
    let rows = shared([
        principal(1, "user"),
        Message {
            sender: Some(host.clone()),
            ..principal(2, "reasoning")
        },
        Message {
            sender: Some(bento.clone()),
            engine: Some("codex".into()),
            text: "Encontrei o bug".into(),
            ..principal(3, "assistant")
        },
        Message {
            sender: Some(host.clone()),
            ..principal(4, "activity")
        },
        Message {
            sender: Some(host),
            ..principal(5, "assistant")
        },
    ]);
    let blocks = group_rows(&rows);
    assert_eq!(shape(&blocks), [(1, false, 1), (2, true, 3), (5, false, 1)]);
    assert_eq!(
        blocks[1]
            .rows()
            .iter()
            .map(|row| row.id)
            .collect::<Vec<_>>(),
        [2, 3, 4]
    );
    let own = shared([Message {
        actor_id: "bento".into(),
        sender: Some(bento),
        text: "Eu mesma respondo aqui".into(),
        ..row(10, "assistant", "codex")
    }]);
    assert_eq!(
        group_rows(&own),
        [Block {
            key: 10,
            head: true,
            body: BlockBody::Row(Arc::clone(&own[0]))
        }]
    );
}

#[test]
fn regroup_patches_streamed_rows_and_matches_full_grouping() {
    let rows = shared([
        principal(1, "user"),
        principal(2, "reasoning"),
        principal(3, "activity"),
        principal(4, "assistant"),
        Message {
            sender: Some(json!({"id": "t1"})),
            ..principal(5, "assistant")
        },
        principal(6, "activity"),
        principal(7, "assistant"),
    ]);
    let before = regroup_rows(&[], &rows);
    assert_eq!(before, group_rows(&rows));
    let unchanged = regroup_rows(&before, &rows);
    assert_eq!(unchanged, before);
    for (old, new) in before.iter().zip(&unchanged) {
        assert_same_rows(old, new);
    }
    for changed in [&[6][..], &[2], &[2, 6]] {
        let mut streamed = rows.clone();
        for &index in changed {
            Arc::make_mut(&mut streamed[index]).text = "token".into();
        }
        let after = regroup_rows(&before, &streamed);
        assert_eq!(after, group_rows(&streamed));
        for (old, new) in before.iter().zip(&after) {
            for (old_row, new_row) in old.rows().iter().zip(new.rows()) {
                assert_eq!(Arc::ptr_eq(old_row, new_row), new_row.text != "token");
            }
        }
    }
    let mut grown = rows.to_vec();
    grown.push(Arc::new(principal(8, "activity")));
    let after = regroup_rows(&before, &grown);
    assert_eq!(after, group_rows(&grown));
    assert_same_rows(&before[0], &after[0]);
    assert_eq!(regroup_rows(&before, &rows[2..]), group_rows(&rows[2..]));
}

#[test]
fn regroup_resumes_an_open_trail_and_recovers_its_host() {
    let delegate = |id| Message {
        sender: Some(json!({"id": "t1"})),
        ..principal(id, "assistant")
    };
    let rows = shared([
        principal(1, "assistant"),
        delegate(2),
        principal(3, "activity"),
        delegate(4),
        principal(5, "assistant"),
    ]);
    for end in 1..rows.len() {
        let before = group_rows(&rows[..end]);
        let after = regroup_rows(&before, &rows[..end + 1]);
        assert_eq!(after, group_rows(&rows[..end + 1]));
        assert_same_rows(&before[0], &after[0]);
    }

    let before = group_rows(&rows[1..2]);
    assert_eq!(shape(&regroup_rows(&before, &rows[1..3])), [(2, true, 2)]);
    let with_reply = [Arc::clone(&rows[1]), Arc::clone(&rows[4])];
    assert_eq!(
        shape(&regroup_rows(&before, &with_reply)),
        [(2, true, 1), (5, false, 1)]
    );
    let other_speaker = [
        Arc::clone(&rows[0]),
        Arc::new(Message {
            engine: Some("codex".into()),
            ..principal(2, "activity")
        }),
    ];
    assert_eq!(
        shape(&regroup_rows(&group_rows(&rows[..2]), &other_speaker)),
        [(1, true, 1), (2, true, 1)]
    );
}

#[test]
fn regroup_detects_reused_ids_with_a_new_role_or_author() {
    let rows = shared([
        principal(1, "user"),
        principal(2, "assistant"),
        row(3, "assistant", "claude"),
        principal(4, "user"),
        principal(5, "assistant"),
    ]);
    let before = group_rows(&rows);
    let notices = rows
        .iter()
        .map(|item| {
            Arc::new(Message {
                role: "system".into(),
                ..item.as_ref().clone()
            })
        })
        .collect::<Vec<_>>();
    assert_eq!(regroup_rows(&before, &notices), group_rows(&notices));

    let mut changed_author = rows.clone();
    Arc::make_mut(&mut changed_author[2]).actor_id = "principal:c".into();
    let after = regroup_rows(&before, &changed_author);
    assert_eq!(after, group_rows(&changed_author));
    assert!(!after[2].head);
}

fn at(second: u8) -> String {
    format!("2026-11-19T12:00:{second:02}.000Z")
}

fn thought(id: i64, second: u8) -> Message {
    Message {
        text: "hmm".into(),
        recorded_at: at(second),
        ..row(id, "reasoning", "claude")
    }
}

fn tool(id: i64, second: u8, kind: &str, state: &str) -> Message {
    Message {
        role: "activity".into(),
        text:
            json!({"title": "T", "kind": kind, "state": state, "target": format!("file-{id}")})
                .to_string(),
        ..thought(id, second)
    }
}

fn words(items: &[TrailItem], locale: &str) -> String {
    trail_summary(items, locale)
        .into_iter()
        .map(|part| part.text)
        .collect::<Vec<_>>()
        .join(" · ")
}

#[test]
fn finished_trail_summarizes_thought_time_counts_and_failures() {
    let rows = shared([
        thought(1, 0),
        tool(2, 8, "read", "completed"),
        tool(3, 9, "read", "completed"),
        thought(4, 10),
        tool(5, 14, "run", "failed"),
        tool(6, 15, "read", "completed"),
        tool(7, 16, "run", "completed"),
        tool(8, 17, "read", "completed"),
        tool(9, 18, "read", "completed"),
        tool(10, 19, "delegate", "completed"),
    ]);
    let items = trail_items(&rows, Some(&at(30)), false, false);
    assert_eq!(
        items.iter().map(|item| item.seconds).collect::<Vec<_>>(),
        [8, 1, 1, 4, 1, 1, 1, 1, 1, 11]
    );
    assert_eq!(
        words(&items, "pt"),
        "Pensou 12s · 5 leituras · 2 comandos · 1 falhou"
    );
    assert_eq!(
        words(&items, "en"),
        "Thought 12s · 5 reads · 2 commands · 1 failed"
    );
    assert_eq!(
        trail_summary(&items, "en")
            .iter()
            .map(|part| (part.kind, part.failed))
            .collect::<Vec<_>>(),
        [
            (None, false),
            (Some(ItemKind::Tool(ToolKind::Read)), false),
            (Some(ItemKind::Tool(ToolKind::Run)), false),
            (None, true),
        ]
    );
    assert_eq!(
        trail_summary(&items, "pt").into_iter().map(|part| part.compact).collect::<Vec<_>>(),
        ["12s", "5", "2", "1"]
    );
    let untimed = shared([thought(1, 0), tool(2, 0, "edit", "completed")]);
    assert_eq!(
        words(&trail_items(&untimed, None, false, false), "en"),
        "Thought · 1 edit"
    );
    let successful = trail_items(&rows[..4], None, false, false);
    assert!(trail_open(&items, false));
    assert!(!trail_open(&successful, false));
    assert!(trail_open(&successful, true));
}

#[test]
fn summary_keeps_tool_order_and_counts_failed_delegations_as_failures() {
    let rows = shared([
        tool(1, 0, "other", "unknown"),
        tool(2, 0, "web", "cancelled"),
        tool(3, 0, "write", "done"),
        tool(4, 0, "write", "error"),
        tool(5, 0, "list", "done"),
        tool(6, 0, "search", "done"),
        tool(7, 0, "search", "done"),
        tool(8, 0, "delegate", "failed"),
    ]);
    let items = trail_items(&rows, None, false, false);
    let single_write = trail_items(&rows[2..3], None, false, false);
    assert_eq!(words(&single_write, "de"), "1 geschriebene Datei");
    assert_eq!(words(&single_write, "es"), "1 archivo escrito");
    assert_eq!(words(&single_write, "fr"), "1 fichier écrit");
    assert_eq!(
        words(&items, "de"),
        "2 Suchen · 1 Auflistung · 2 geschriebene Dateien · 1 Webabfrage · 1 Tool · 2 fehlgeschlagen"
    );
    assert_eq!(
        words(&items, "pt"),
        "2 buscas · 1 listagem · 2 arquivos criados · 1 consulta na web · 1 ferramenta · 2 falharam"
    );
    assert_eq!(
        words(&items, "en"),
        "2 searches · 1 listing · 2 files written · 1 web lookup · 1 tool · 2 failed"
    );
    assert_eq!(
        [59, 60, 65, 3599, 3601, 3725].map(duration),
        ["59s", "1min", "1min 5s", "59min 59s", "1h", "1h 2min"]
    );
}

#[test]
fn trail_steps_follow_the_turn_and_the_last_thought_follows_writing() {
    use ToolState::*;
    let rows = shared([
        thought(1, 0),
        tool(2, 1, "search", "in_progress"),
        thought(3, 2),
    ]);
    let states = |current, writing| {
        trail_items(&rows, None, current, writing)
            .into_iter()
            .map(|item| item.state)
            .collect::<Vec<_>>()
    };
    assert_eq!(states(true, true), [Done, Running, Running]);
    assert_eq!(states(true, false), [Done, Running, Done]);
    assert_eq!(states(false, false), [Done, Stale, Done]);
    assert_eq!(states(false, true), [Done, Stale, Running]);
}

#[test]
fn replies_and_user_messages_end_a_trail() {
    let user = Arc::new(Message {
        role: "user".into(),
        ..thought(1, 0)
    });
    let reply = Arc::new(Message {
        role: "assistant".into(),
        ..thought(5, 5)
    });
    let blocks = group_rows(&[
        Arc::clone(&user),
        Arc::new(thought(2, 1)),
        Arc::new(tool(3, 2, "read", "completed")),
        Arc::new(thought(4, 3)),
        reply,
        Arc::new(tool(6, 6, "run", "completed")),
        user,
        Arc::new(thought(8, 8)),
    ]);
    assert_eq!(
        shape(&blocks),
        [
            (1, false, 1),
            (2, true, 3),
            (5, false, 1),
            (6, false, 1),
            (1, false, 1),
            (8, true, 1)
        ]
    );
}

#[test]
fn live_line_uses_the_newest_item_that_is_still_running() {
    let rows = shared([
        thought(1, 0),
        tool(2, 1, "run", "in_progress"),
        tool(3, 2, "run", "completed"),
    ]);
    assert_eq!(
        live_item(&trail_items(&rows, None, true, true)).map(|item| item.row.id),
        Some(2)
    );
    let between = shared([thought(1, 0), tool(2, 1, "run", "completed")]);
    assert_eq!(live_item(&trail_items(&between, None, true, true)), None);
    let thinking = shared([tool(2, 1, "run", "completed"), thought(3, 2)]);
    assert_eq!(
        live_item(&trail_items(&thinking, None, true, true)).map(|item| item.row.id),
        Some(3)
    );
}

#[test]
fn only_the_next_row_of_the_same_turn_times_the_last_step() {
    let steps = shared([thought(1, 0), tool(2, 5, "run", "completed")]);
    let reply = Message {
        role: "assistant".into(),
        ..thought(9, 20)
    };
    let end = trail_end(&steps, Some(&reply));
    assert_eq!(end, Some(at(20).as_str()));
    assert_eq!(trail_items(&steps, end, false, false)[1].seconds, 15);
    let person = Message {
        role: "user".into(),
        ..thought(9, 50)
    };
    let end = trail_end(&steps, Some(&person));
    assert_eq!(end, None);
    assert_eq!(trail_items(&steps, end, false, false)[1].seconds, 0);
    assert_eq!(
        trail_end(
            &steps,
            Some(&Message {
                actor_id: "b".into(),
                ..reply.clone()
            })
        ),
        None
    );
    assert_eq!(
        trail_end(
            &steps,
            Some(&Message {
                role: "system".into(),
                ..reply
            })
        ),
        None
    );
    assert_eq!(trail_end(&steps, None), None);
}

#[test]
fn subagent_messages_count_in_the_summary_and_keep_the_hosts_turn() {
    let rows = shared([
        Message {
            actor_id: "principal:c".into(),
            ..thought(1, 0)
        },
        Message {
            actor_id: "principal:c".into(),
            role: "assistant".into(),
            engine: Some("codex".into()),
            sender: Some(json!({"id": "bento", "name": "Bento", "engine": "codex"})),
            text: "Pronto".into(),
            ..thought(2, 4)
        },
    ]);
    let reply = Message {
        actor_id: "principal:c".into(),
        role: "assistant".into(),
        ..thought(3, 10)
    };
    assert_eq!(trail_end(&rows, Some(&reply)), Some(at(10).as_str()));
    assert_eq!(trail_end(&rows[1..], Some(&reply)), Some(at(10).as_str()));
    assert_eq!(trail_end(&rows[..1], Some(&rows[1])), None);
    let items = trail_items(&rows, trail_end(&rows, Some(&reply)), false, false);
    assert_eq!(
        items.iter().map(|item| item.kind).collect::<Vec<_>>(),
        [ItemKind::Reasoning, ItemKind::SubagentMessage]
    );
    assert_eq!(items[1].state, ToolState::Done);
    assert_eq!(items[1].step, None);
    assert_eq!(words(&items, "pt"), "Pensou 4s · 1 mensagem de subagente");
    assert_eq!(words(&items, "en"), "Thought 4s · 1 subagent message");
    assert_eq!(words(&items, "de"), "Nachgedacht 4s · 1 Teilagenten-Nachricht");
    assert_eq!(
        words(&[items[1].clone(), items[1].clone()], "pt"),
        "2 mensagens de subagentes"
    );
}

#[test]
fn trail_items_keep_row_identity_and_read_updated_steps() {
    let mut rows = shared([
        thought(1, 0),
        tool(2, 1, "read", "running"),
        tool(3, 2, "edit", "running"),
    ]);
    let before = trail_items(&rows, None, true, true);
    rows[2] = Arc::new(tool(3, 2, "edit", "completed"));
    let after = trail_items(&rows, None, true, true);
    assert!(Arc::ptr_eq(&after[0].row, &before[0].row));
    assert!(Arc::ptr_eq(&after[1].row, &before[1].row));
    assert!(!Arc::ptr_eq(&after[2].row, &before[2].row));
    assert_eq!(after[2].state, ToolState::Done);
    assert_eq!(
        trail_items(&rows, None, false, false)[1].state,
        ToolState::Stale
    );

    let mut grown = shared([tool(4, 3, "read", "running")]);
    assert_eq!(
        trail_items(&grown, None, true, false)[0].state,
        ToolState::Running
    );
    Arc::make_mut(&mut grown[0]).text =
        json!({"title": "T", "kind": "read", "state": "failed", "target": "x"}).to_string();
    assert_eq!(
        trail_items(&grown, None, true, false)[0].state,
        ToolState::Failed
    );
}

#[test]
fn gaps_round_milliseconds_and_handle_offsets_and_leap_days() {
    let from = "2024-02-29T23:59:59.750Z";
    assert_eq!(gap(from, Some("2024-03-01T00:00:00.249Z")), 0);
    assert_eq!(gap(from, Some("2024-03-01T00:00:00.250Z")), 1);
    assert_eq!(gap(from, Some("2024-03-01T02:00:00.250+02:00")), 1);
    assert_eq!(gap(from, Some("2024-02-29T21:00:00.250-03:00")), 1);
    assert_eq!(gap(from, Some("2024-02-29T23:59:00Z")), 0);
    assert_eq!(gap(from, Some("invalid")), 0);
    assert_eq!(gap("invalid", Some(from)), 0);
    assert_eq!(gap(from, None), 0);
}

#[test]
fn parse_step_accepts_json_with_a_string_title_and_preserves_legacy_text() {
    assert_eq!(
        parse_step(
            r#"{"title":"Read","kind":"read","target":"a.ts","state":"inProgress","detail":"a reason"}"#
        ),
        ToolStep {
            title: "Read".into(),
            state: "inProgress".into(),
            kind: Some(ToolKind::Read),
            target: Some("a.ts".into()),
            detail: Some("a reason".into()),
            ..ToolStep::default()
        }
    );
    assert_eq!(
        parse_step(r#"{"title":"Delegou a","progress":"Delegando a","server":"codebun","target":"Iris","state":"done"}"#),
        ToolStep {
            title: "Delegou a".into(),
            state: "done".into(),
            target: Some("Iris".into()),
            server: Some("codebun".into()),
            progress: Some("Delegando a".into()),
            ..ToolStep::default()
        }
    );
    for text in [
        "Grep",
        "{",
        "null",
        "[]",
        r#""Read""#,
        r#"{"title":7,"state":"done"}"#,
    ] {
        assert_eq!(
            parse_step(text),
            ToolStep {
                title: text.into(),
                state: "unknown".into(),
                ..ToolStep::default()
            }
        );
    }
    assert_eq!(
        parse_step(r#"{"title":"","target":null}"#),
        ToolStep {
            title: String::new(),
            state: "unknown".into(),
            ..ToolStep::default()
        }
    );
    let legacy = shared([Message {
        text: "Grep".into(),
        role: "activity".into(),
        ..thought(1, 0)
    }]);
    assert_eq!(
        trail_items(&legacy, None, true, false)[0].state,
        ToolState::Running
    );
    assert_eq!(
        trail_items(&legacy, None, false, false)[0].state,
        ToolState::Stale
    );
}

#[test]
fn step_status_accepts_engine_aliases_case_insensitively() {
    for (names, state) in [
        (
            &["complete", "completed", "success", "succeeded", "DONE"][..],
            ToolState::Done,
        ),
        (&["failed", "ERROR", "declined"], ToolState::Failed),
        (
            &["canceled", "CANCELLED", "interrupted"],
            ToolState::Cancelled,
        ),
        (
            &["inProgress", "awaiting_native", "", "unknown", " done "],
            ToolState::Running,
        ),
    ] {
        for name in names {
            assert_eq!(step_status(name), state, "{name}");
        }
    }
}

const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/bench");

#[rustfmt::skip]
const READY_BLOCKS: &[(i64, bool, usize)] = &[
    (1, false, 1), (2, true, 6), (8, false, 1), (9, false, 7), (16, false, 1), (17, false, 7), (24, false, 1), (25, false, 7), (32, false, 1), (33, false, 7), (40, false, 1),
    (41, false, 1), (42, true, 6), (48, false, 1), (49, false, 7), (56, false, 1), (57, false, 7), (64, false, 1), (65, false, 7), (72, false, 1), (73, false, 7), (80, false, 1),
    (81, false, 1), (82, true, 6), (88, false, 1), (89, false, 7), (96, false, 1), (97, false, 7), (104, false, 1), (105, false, 7), (112, false, 1), (113, false, 7), (120, false, 1),
    (121, false, 1), (122, true, 6), (128, false, 1), (129, false, 7), (136, false, 1), (137, false, 7), (144, false, 1), (145, false, 7), (152, false, 1), (153, false, 7), (160, false, 1),
    (161, false, 1), (162, true, 6), (168, false, 1), (169, false, 7), (176, false, 1), (177, false, 7), (184, false, 1), (185, false, 7), (192, false, 1), (193, false, 7), (200, false, 1),
    (201, false, 1), (202, true, 6), (208, false, 1), (209, false, 7), (216, false, 1), (217, false, 7), (224, false, 1), (225, false, 7), (232, false, 1), (233, false, 7), (240, false, 1),
    (241, false, 1), (242, true, 6), (248, false, 1), (249, false, 7), (256, false, 1), (257, false, 7), (264, false, 1), (265, false, 7), (272, false, 1), (273, false, 7), (280, false, 1),
    (281, false, 1), (282, true, 6), (288, false, 1), (289, false, 7), (296, false, 1), (297, false, 7), (304, false, 1), (305, false, 7), (312, false, 1), (313, false, 7), (320, false, 1),
    (321, false, 1), (322, true, 6), (328, false, 1), (329, false, 7), (336, false, 1), (337, false, 7), (344, false, 1), (345, false, 7), (352, false, 1), (353, false, 7), (360, false, 1),
    (361, false, 1), (362, true, 6), (368, false, 1), (369, false, 7), (376, false, 1), (377, false, 7), (384, false, 1), (385, false, 7), (392, false, 1), (393, false, 7), (400, false, 1),
];

fn fixture(name: &str) -> Option<String> {
    let path = format!("{FIXTURES}/{name}");
    match std::fs::read_to_string(&path) {
        Ok(contents) => Some(contents),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let _ = writeln!(
                io::stderr().lock(),
                "warning: skipping equivalence test, missing {path}"
            );
            None
        }
        Err(err) => panic!("could not read {path}: {err}"),
    }
}

#[test]
fn group_rows_matches_typescript_on_recorded_ready() {
    let Some(ready) = fixture("ready.json") else {
        return;
    };
    let mut ready = serde_json::from_str::<Value>(&ready).unwrap();
    let rows =
        serde_json::from_value::<Vec<Message>>(ready["transcript"]["rows"].take()).unwrap();
    let rows = rows.into_iter().map(Arc::new).collect::<Vec<_>>();
    assert_eq!(shape(&group_rows(&rows)), READY_BLOCKS);
}

#[test]
fn regroup_rows_matches_typescript_on_recorded_stream() {
    let (Some(ready), Some(stream)) = (fixture("ready.json"), fixture("stream.jsonl")) else {
        return;
    };
    let mut store = Store::default();
    let mut ready = serde_json::from_str(&ready).unwrap();
    crate::host::bridge::normalize_recorded_state(&mut ready);
    store.ready(ready).unwrap();
    let mut blocks = group_rows(&store.rows);
    let mut expected = READY_BLOCKS.to_vec();
    expected.push((1_000_000, false, 1));
    let checkpoints = [
        (80, 32),
        (160, 64),
        (240, 96),
        (320, 128),
        (400, 160),
        (480, 192),
        (560, 224),
        (640, 256),
    ];
    let mut seen = 0;
    let events = crate::host::bridge::read_scenario(&stream).unwrap();
    for event in events
        .into_iter()
        .filter(|event| event.event == "transcript")
        .take(checkpoints.len())
    {
        let (time, length) = checkpoints[seen];
        assert_eq!(event.offset_ms, time);
        assert!(
            store
                .event("transcript", event.payload)
                .unwrap()
                .transcript
        );
        let updated = regroup_rows(&blocks, &store.rows);
        assert_eq!(shape(&updated), expected, "at {time}ms");
        for (before, after) in blocks.iter().zip(&updated[..READY_BLOCKS.len()]) {
            assert_same_rows(before, after);
        }
        let reply = &updated.last().unwrap().rows()[0];
        assert!(Arc::ptr_eq(reply, store.rows.last().unwrap()));
        assert_eq!(reply.text.encode_utf16().count(), length);
        blocks = updated;
        seen += 1;
    }
    assert_eq!(seen, checkpoints.len());
}
