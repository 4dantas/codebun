use super::*;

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

pub fn message_draft(text: &str, mentions: &[crate::host::store::SentMention]) -> Value {
    let (text, files) = split_references(text);
    let mut attachments: Vec<_> = mentions.iter().map(|mention| text_attachment(&mention.name, &mention.text)).collect();
    attachments.extend(files.iter().map(|path| json!({ "id": uid(), "kind": "file", "name": basename(path), "path": path })));
    json!({ "text": text, "attachments": attachments })
}

pub fn quote_draft(id: i64, text: &str, locale: &str) -> Value {
    let (name, source) = match locale {
        "es" => (format!("Cita · mensaje {id}"), format!("Fragmento del mensaje {id}:")),
        "de" => (format!("Zitat · Nachricht {id}"), format!("Auszug aus Nachricht {id}:")),
        "fr" => (format!("Citation · message {id}"), format!("Extrait du message {id} :")),
        "pt" => (format!("Citação · mensagem {id}"), format!("Trecho da mensagem {id}:")),
        _ => (format!("Quote · message {id}"), format!("Excerpt from message {id}:")),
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
