use super::{
    basename, context_rows, file_label, file_size, is_image, mention_at, mentions, merge_attachments, message_draft, quote_draft,
    split_references, unique_label,
};
use serde_json::json;

#[test]
fn a_mention_is_the_at_word_before_the_caret() {
    assert_eq!(mention_at("veja @sr", 8), Some((5, "sr")));
    assert_eq!(mention_at("@", 1), Some((0, "")));
    assert_eq!(mention_at("a@b.com", 7), None);
    assert_eq!(mention_at("@a b", 4), None);
    assert_eq!(mention_at("ç @é", "ç @é".len()), Some((3, "é")));
    let quoted = "veja\n@\"pasta com espaço/configuração.ts";
    assert_eq!(mention_at(quoted, quoted.len()), Some((5, "pasta com espaço/configuração.ts")));
    let closed = format!("{quoted}\" depois");
    assert_eq!(mention_at(&closed, quoted.len() + 1), Some((5, "pasta com espaço/configuração.ts")));
    assert_eq!(mention_at(&closed, closed.len()), None);
    let scoped = "@src/@scope/header.ts";
    assert_eq!(mention_at(scoped, scoped.len()), Some((0, "src/@scope/header.ts")));
    assert!(mentions("veja @a.ts, por favor", "a.ts"));
    assert!(!mentions("veja @a.tsx", "a.ts"));
    assert!(!mentions("x@a.ts", "a.ts"));
}

#[test]
fn machine_mentions_preserve_names_and_distinguish_destinations() {
    let sources = json!({"machines": [
        {"id":"ssh-1","title":"Andrômeda Sul","detail":"SSH · build"},
        {"id":"ssh-2","title":"Andrômeda Sul","detail":"SSH · test"}
    ]});
    let rows = context_rows("ANDRO", &sources, "pt", false);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].label, "Andrômeda Sul");
    assert_eq!(rows[0].id.as_deref(), Some("ssh-1"));
    assert_ne!(rows[0].title, rows[1].title);
    assert_eq!(context_rows("maquina", &sources, "pt", false).len(), 2);
    assert!(mentions("teste @Andrômeda Sul agora", &rows[0].label));
    assert!(context_rows("outro", &sources, "pt", false).is_empty());
}

#[test]
fn offers_terminals_and_conversations_and_labels_them_once() {
    let sources = json!({"terminals": [{"id": "t", "title": "loja · build"}],
        "sessions": [{"id": "s", "title": "uma conversa com um nome muito comprido"}]});
    let rows = context_rows("", &sources, "pt", false);
    assert_eq!(rows[0].label, "terminal: build");
    assert_eq!(rows[1].label, "conversa: uma conversa com um nom…");
    assert_eq!(context_rows("conv", &sources, "pt", false).len(), 1);
    assert_eq!(context_rows("zzz", &sources, "pt", false).len(), 0);
    let git: Vec<_> = context_rows("", &json!({}), "pt", true).into_iter().map(|row| row.label).collect();
    assert_eq!(git, ["alterações", "branch"]);
    assert_eq!(super::mention_ranges("@a b.ts @a", ["a", "a b.ts"]), [0..7, 8..10]);
    let held = [json!({"name": "changes"}), json!({"name": "changes 2"})];
    assert_eq!(unique_label("changes", &held), "changes 3");
    let held = [json!({"kind": "file", "name": "mod.rs", "path": "/p/a/mod.rs"})];
    assert_eq!(file_label("a/mod.rs", &held), "mod.rs");
    assert_eq!(file_label("b/mod.rs", &held), "b/mod.rs");
    assert_eq!(file_label("src/", &[]), "src/");
}

#[test]
fn editing_restores_context_without_pasting_it_into_the_prompt() {
    let row: crate::host::store::Message = serde_json::from_value(json!({
        "id": 1, "conversationId": "c", "actorId": "principal:c", "role": "user", "at": "",
        "text": "Veja @Andromeda\n\nReferenzdateien (bei Bedarf lesen):\n- \"/tmp/photo.png\"",
        "mentions": [{"name": "Andromeda", "text": "machine instructions", "machineKind": "ssh"}]
    }))
    .unwrap();
    assert_eq!(row.mentions[0].machine_kind.as_deref(), Some("ssh"));
    let draft = message_draft(&row.text, &row.mentions);
    assert_eq!(draft["text"], "Veja @Andromeda");
    assert_eq!(draft["attachments"][0]["name"], "Andromeda");
    assert_eq!(draft["attachments"][0]["text"], "machine instructions");
    assert_eq!(draft["attachments"][1]["path"], "/tmp/photo.png");
}

#[test]
fn reattaching_replaces_old_clipboard_exports_and_keeps_manual_files() {
    let file = |path: &str| json!({"kind":"file", "path":path, "name":basename(path)});
    let document = file("/project/quadro-2026-12-28T18-50-24-134.excalidraw");
    let annotation = file("/state/clipboard/quadro-2026-12-28T18-50-24-134-anotado.png");
    let photo = file("/state/clipboard/quadro-referencia.png");
    let image = json!({"id":"new","kind":"file","path":"/state/clipboard/new.png","source":"whiteboard"});
    let mut draft = vec![
        file("/state/clipboard/quadro-2026-12-28T18-50-24-134.png"),
        file("/state/clipboard/quadro-2026-12-28T18-50-24-134.excalidraw"),
        file("/state/clipboard/whiteboard-2026-12-28T18-50-25-134.png"),
        document.clone(),
        annotation.clone(),
        photo.clone(),
    ];
    merge_attachments(&mut draft, [image.clone(), image.clone()]);
    assert_eq!(draft, [image, document, annotation, photo]);
}

#[test]
fn message_actions_make_drafts() {
    let sent = "olhe isto\n\nArquivos referenciados:\n- /p/a.ts\n- \"/p/b c.ts\"";
    assert_eq!(split_references(sent), ("olhe isto", vec!["/p/a.ts".into(), "/p/b c.ts".into()]));
    assert_eq!(split_references("Referenced files:\nnot a list").1.len(), 0);
    let now = "veja\n\nArquivos de referência (leia conforme necessário):\n- \"/tmp/a.png\"";
    assert_eq!(split_references(now), ("veja", vec!["/tmp/a.png".into()]));
    let draft = message_draft(sent, &[]);
    assert_eq!(draft["text"], "olhe isto");
    assert_eq!(draft["attachments"][1]["name"], "b c.ts");
    let quote = quote_draft(7, "a\nb", "pt");
    assert_eq!(quote["attachments"][0]["text"], "Trecho da mensagem 7:\n> a\n> b");
    let mut held = vec![json!({"kind": "file", "path": "/p/a.ts"})];
    merge_attachments(&mut held, [json!({"kind": "file", "path": "/p/a.ts"}), json!({"kind": "text"})]);
    assert_eq!(held.len(), 2);
    assert!(is_image("A.PNG") && !is_image("png"));
    assert_eq!(file_size(12, "en"), "12 B");
    assert_eq!(file_size(1_500, "pt"), "1,5 kB");
    assert_eq!(file_size(2_000_000, "en"), "2 MB");
}
