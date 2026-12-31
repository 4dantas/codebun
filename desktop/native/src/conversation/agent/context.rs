mod attachments;
pub use attachments::{text_attachment, is_long, is_image, is_same_attachment, merge_attachments};

mod mentions;
pub use mentions::{split_references, message_draft, quote_draft, mention_at, mentions, mention_ranges};

use serde_json::{Value, json};
use std::path::Path;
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

pub use crate::design::format::{basename, dirname};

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
mod tests;
