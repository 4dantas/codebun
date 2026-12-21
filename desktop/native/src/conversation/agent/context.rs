use serde_json::{Value, json};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::design::i18n::pick;

pub fn field<'a>(value: &'a Value, key: &str) -> &'a str {
    value.get(key).and_then(Value::as_str).unwrap_or_default()
}

pub fn uid() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(0);
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    format!("native-{now:x}-{}", NEXT.fetch_add(1, Ordering::Relaxed))
}

pub fn text_attachment(name: &str, text: &str) -> Value {
    json!({ "id": uid(), "kind": "text", "name": name, "text": text })
}

pub fn is_long(text: &str) -> bool {
    text.chars().count() > 1200 || text.split('\n').count() > 12
}

pub fn is_image(name: &str) -> bool {
    crate::conversation::media::picture_format(name).is_some()
}

pub fn merge_attachments(current: &mut Vec<Value>, incoming: impl IntoIterator<Item = Value>) {
    for item in incoming {
        let same = field(&item, "kind") == "file"
            && current
                .iter()
                .any(|old| field(old, "kind") == "file" && field(old, "path") == field(&item, "path"));
        if !same {
            current.push(item);
        }
    }
}

pub fn split_references(text: &str) -> (&str, Vec<String>) {
    for header in [
        "Arquivos de referência (leia conforme necessário):",
        "Reference files (read as needed):",
        "Archivos de referencia (leer según sea necesario):",
        "Fichiers de référence (lecture au besoin) :",
        "Referenzdateien (bei Bedarf lesen):",
        "Arquivos referenciados:",
        "Referenced files:",
    ] {
        let Some(at) = text.rfind(&format!("{header}\n")) else { continue };
        if at > 0 && !text[..at].ends_with("\n\n") {
            continue;
        }
        let mut files = Vec::new();
        for line in text[at + header.len() + 1..].split('\n') {
            let item = line.strip_prefix("- ").filter(|item| !item.is_empty());
            let path = item.and_then(|item| {
                if item.starts_with('"') { serde_json::from_str::<String>(item).ok() } else { Some(item.to_owned()) }
            });
            match path {
                Some(path) => files.push(path),
                None => return (text, Vec::new()),
            }
        }
        return (text[..at].trim_end(), files);
    }
    (text, Vec::new())
}

pub use crate::design::format::{basename, dirname};

pub fn message_draft(text: &str, mentions: &[crate::host::store::SentMention]) -> Value {
    let (text, files) = split_references(text);
    let mut attachments: Vec<_> = mentions.iter().map(|mention| text_attachment(&mention.name, &mention.text)).collect();
    attachments.extend(files.iter().map(|path| json!({ "id": uid(), "kind": "file", "name": basename(path), "path": path })));
    json!({ "text": text, "attachments": attachments })
}

pub fn quote_draft(id: i64, text: &str, locale: &str) -> Value {
    let (name, source) = if locale == "es" {
        (format!("Cita · mensaje {id}"), format!("Fragmento del mensaje {id}:"))
    } else if locale == "de" {
        (format!("Zitat · Nachricht {id}"), format!("Auszug aus Nachricht {id}:"))
    } else if locale == "fr" {
        (format!("Citation · message {id}"), format!("Extrait du message {id} :"))
    } else if locale == "pt" {
        (format!("Citação · mensagem {id}"), format!("Trecho da mensagem {id}:"))
    } else {
        (format!("Quote · message {id}"), format!("Excerpt from message {id}:"))
    };
    let quoted: Vec<String> = text.split('\n').map(|line| format!("> {line}")).collect();
    json!({ "text": "", "attachments": [text_attachment(&name, &format!("{source}\n{}", quoted.join("\n")))] })
}

pub fn mention_at(text: &str, caret: usize) -> Option<(usize, &str)> {
    let before = text.get(..caret)?;
    let line = before.rsplit(['\n', '\r']).next()?;
    for (at, _) in line.match_indices('@').rev() {
        if line[..at].chars().next_back().is_some_and(|character| !character.is_whitespace()) {
            continue;
        }
        let query = &line[at + 1..];
        let start = before.len() - line.len() + at;
        if let Some(quoted) = query.strip_prefix('"') {
            let (path, after) = quoted.split_once('"').unwrap_or((quoted, ""));
            if after.is_empty() {
                return Some((start, path));
            }
        } else if !query.contains(char::is_whitespace) {
            return Some((start, query));
        }
    }
    None
}

pub fn mentions(text: &str, name: &str) -> bool {
    !mention_ranges(text, [name]).is_empty()
}

pub fn mention_ranges<'a>(text: &str, names: impl IntoIterator<Item = &'a str>) -> Vec<std::ops::Range<usize>> {
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut names: Vec<&str> = names.into_iter().collect();
    names.sort_by_key(|name| std::cmp::Reverse(name.len()));
    let mut ranges: Vec<std::ops::Range<usize>> = Vec::new();
    for name in names {
        let token = format!("@{name}");
        for (at, _) in text.match_indices(&token) {
            let end = at + token.len();
            let alone = !text[..at].chars().next_back().is_some_and(|c| word(c) || c == '@')
                && !text[end..].chars().next().is_some_and(|c| word(c) || c == '-');
            if alone && !ranges.iter().any(|range| at < range.end && end > range.start) {
                ranges.push(at..end);
            }
        }
    }
    ranges.sort_by_key(|range| range.start);
    ranges
}

#[derive(Clone, Debug, PartialEq)]
pub struct ContextRow {
    pub kind: &'static str,
    pub id: Option<String>,
    pub label: String,
    pub title: String,
}

fn shorten(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > 24 {
        format!("{}…", line.chars().take(23).collect::<String>())
    } else {
        line
    }
}

fn machine_rows(query: &str, sources: &Value, locale: &str) -> Vec<ContextRow> {
    use crate::design::fuzzy::fold;
    let query = fold(query);
    let category = pick(locale, "Máquina", "Machine");
    let matches_category = fold(category).starts_with(&query);
    let mut rows = Vec::new();
    for machine in sources["machines"].as_array().into_iter().flatten() {
        let name = field(machine, "title");
        if name.is_empty() || (!matches_category && !fold(name).contains(&query)) {
            continue;
        }
        let detail = field(machine, "detail");
        rows.push(ContextRow {
            kind: "machine",
            id: Some(field(machine, "id").to_owned()),
            label: name.to_owned(),
            title: format!("{category} · {detail}"),
        });
    }
    rows.sort_by_key(|row| !fold(&row.label).starts_with(&query));
    rows
}

pub fn context_rows(query: &str, sources: &Value, locale: &str, repository: bool) -> Vec<ContextRow> {
    let mut rows = machine_rows(query, sources, locale);
    let query = query.to_lowercase();
    for (kind, key, word) in [
        ("terminal", "terminals", "terminal"),
        ("session", "sessions", pick(locale, "conversa", "conversation")),
    ] {
        if !word.starts_with(&query) {
            continue;
        }
        for source in sources.get(key).and_then(Value::as_array).into_iter().flatten() {
            let title = field(source, "title");
            let name = if kind == "terminal" { title.rsplit(" · ").next().unwrap_or(title) } else { title };
            rows.push(ContextRow {
                kind,
                id: Some(field(source, "id").to_owned()),
                label: format!("{word}: {}", shorten(name)),
                title: title.to_owned(),
            });
        }
    }
    if repository {
        for (kind, word) in [("changes", pick(locale, "alterações", "changes")), ("branch", "branch")] {
            if word.starts_with(&query) {
                rows.push(ContextRow { kind, id: None, label: word.to_owned(), title: word.to_owned() });
            }
        }
    }
    rows
}

pub fn unique_label(label: &str, attachments: &[Value]) -> String {
    let taken = |name: &str| attachments.iter().any(|item| field(item, "name") == name);
    let mut next = label.to_owned();
    let mut number = 2;
    while taken(&next) {
        next = format!("{label} {number}");
        number += 1;
    }
    next
}

pub fn file_label(path: &str, attachments: &[Value]) -> String {
    let name = format!("{}{}", basename(path), if path.ends_with('/') { "/" } else { "" });
    let target = path.trim_end_matches('/');
    let taken = attachments.iter().any(|item| {
        let held = field(item, "path");
        field(item, "name") == name
            && (field(item, "kind") != "file" || (held != target && !held.ends_with(&format!("/{target}"))))
    });
    if taken { path.to_owned() } else { name }
}

pub fn file_size(bytes: usize, locale: &str) -> String {
    let (value, unit) = match bytes {
        0..1_000 => return format!("{bytes} B"),
        1_000..1_000_000 => (bytes as f64 / 1e3, "kB"),
        _ => (bytes as f64 / 1e6, "MB"),
    };
    let text = format!("{value:.1}");
    let text = text.strip_suffix(".0").unwrap_or(&text);
    let text = if locale != "en" { text.replace('.', ",") } else { text.to_owned() };
    format!("{text} {unit}")
}

#[cfg(test)]
mod tests {
    use super::{
        context_rows, file_label, file_size, is_image, mention_at, mentions, merge_attachments, message_draft,
        quote_draft, split_references, unique_label,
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
        })).unwrap();
        assert_eq!(row.mentions[0].machine_kind.as_deref(), Some("ssh"));
        let draft = message_draft(&row.text, &row.mentions);
        assert_eq!(draft["text"], "Veja @Andromeda");
        assert_eq!(draft["attachments"][0]["name"], "Andromeda");
        assert_eq!(draft["attachments"][0]["text"], "machine instructions");
        assert_eq!(draft["attachments"][1]["path"], "/tmp/photo.png");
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
}
