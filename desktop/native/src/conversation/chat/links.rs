mod paths;
use paths::drive;
pub use paths::{file_path, parse_file_link};
pub(super) use paths::decode;
mod inline;
use inline::line_links;
pub use inline::link_code_paths;

pub use crate::shell::screen_requests::FileLink;

const MAX_LINK_LENGTH: usize = 8192;

const MAX_EXTENSION_LENGTH: usize = 10;

#[derive(Debug, PartialEq)]
pub struct Source {
    pub href: String,
    pub label: String,
}

fn source_label(label: String, href: &str) -> Option<String> {
    if href.starts_with("https://") || href.starts_with("http://") {
        let domain = href.split('/').nth(2).unwrap_or_default().trim_start_matches("www.");
        Some(if label.is_empty() || label == href { domain.to_owned() } else { label })
    } else {
        parse_file_link(href).map(|file| crate::conversation::agent::context::basename(&file.path).to_owned())
    }
}

pub fn sources(text: &str) -> Vec<Source> {
    let mut found_sources: Vec<Source> = Vec::new();
    let mut fenced = false;
    for line in link_code_paths(text).lines() {
        if line.trim_start().starts_with("```") || line.trim_start().starts_with("~~~") {
            fenced = !fenced;
        }
        if fenced {
            continue;
        }
        for (label, href) in line_links(line) {
            let label = source_label(label, &href);
            if let Some(label) = label
                && !found_sources.iter().any(|source| source.href == href)
            {
                found_sources.push(Source { href, label });
            }
        }
    }
    found_sources
}

#[derive(Clone, Debug, PartialEq)]
pub struct ChangedFile {
    pub path: String,
    pub created: bool,
}

fn resolve_changed_file(raw: &str, root: &str) -> Option<String> {
    let raw = raw.trim();
    if raw.ends_with(['/', '\\']) {
        return None;
    }
    let path = parse_file_link(raw).map(|link| link.path).or_else(|| file_path(raw).map(str::to_owned))?;
    if path.starts_with('/') || drive(&path) {
        Some(path)
    } else if root.is_empty() {
        None
    } else {
        Some(format!("{}/{}", root.trim_end_matches('/'), path.trim_start_matches("./")))
    }
}

pub fn changed_files(rows: &[std::sync::Arc<crate::host::store::Message>], root: &str) -> Vec<ChangedFile> {
    use super::blocks::{ToolKind, parse_step};
    let mut files: Vec<ChangedFile> = Vec::new();
    for row in rows.iter().filter(|row| row.role == "activity") {
        let step = parse_step(&row.text);
        if super::blocks::step_status(&step.state) != super::blocks::ToolState::Done { continue; }
        let (Some(kind @ (ToolKind::Edit | ToolKind::Write)), Some(target)) = (step.kind, step.path.or(step.target)) else { continue };
        for path in target.split(", ").filter_map(|raw| resolve_changed_file(raw, root)) {
            let created = kind == ToolKind::Write;
            match files.iter_mut().find(|file| file.path == path) {
                Some(file) => file.created &= created,
                None => files.push(ChangedFile { path, created }),
            }
        }
    }
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

#[cfg(test)]
mod tests {
    use super::{changed_files, link_code_paths, parse_file_link, sources};
    use crate::host::store::Message;
    use std::sync::Arc;

    #[test]
    fn file_links_allow_local_paths_and_reject_external_or_ambiguous_targets() {
        let location = |href: &str| parse_file_link(href).map(|link| (link.path, link.line));
        let at = |path: &str, line| Some((path.to_owned(), line));
        assert_eq!(location("/work/report.md"), at("/work/report.md", None));
        assert_eq!(location("docs/"), at("docs/", None));
        assert_eq!(location("file:///work/report.md#L10-L20"), at("/work/report.md", Some(10)));
        assert_eq!(location("file://localhost/work/a%20b.ts:4:2"), at("/work/a b.ts", Some(4)));
        assert_eq!(location("file:///C:/work/a.ts#L5"), at("C:/work/a.ts", Some(5)));
        assert_eq!(location("src/a.ts:10:2-20:5"), at("src/a.ts", Some(10)));
        assert_eq!(location("../app.py#L3C2"), at("../app.py", Some(3)));
        assert_eq!(location("C:\\work\\a.ts:12"), at("C:\\work\\a.ts", Some(12)));
        for bad in [
            "javascript:alert(1)", "javascript%3aalert(1)", "data:text/html,a", "https://example.com/a.pdf",
            "file://evil.com/etc/passwd", "file:relative.md", "//example.com/a", "%2f%2fevil.com/a.md",
            "\\\\server\\a.md", "#chapter", "~/private.md", "note", "a.md?download=1", "a.ts:0",
            "a%00.md", "bad%xy.md",
        ] {
            assert_eq!(location(bad), None, "{bad}");
        }
    }

    #[test]
    fn a_reply_cites_each_link_once() {
        let text = "[doc](docs/a.md) [de novo](docs/a.md) <https://www.example.com/x>\n```\n[no](b.md)\n```";
        let found: Vec<_> = sources(text).into_iter().map(|source| source.label).collect();
        assert_eq!(found, ["a.md", "example.com"]);
        assert!(sources("sem links").is_empty());
    }

    #[test]
    fn code_spans_naming_files_become_links() {
        let linked = |text: &str| link_code_paths(text);
        assert_eq!(linked("em `docs/a.md`."), "em [`docs/a.md`](<docs/a.md>).");
        assert_eq!(linked("`/tmp/x/resumo.png` e `/tmp/backup`"), "[`/tmp/x/resumo.png`](</tmp/x/resumo.png>) e [`/tmp/backup`](</tmp/backup>)");
        assert_eq!(linked("`src/a.rs:12`"), "[`src/a.rs:12`](<src/a.rs:12>)");
        for kept in [
            "`/review`", "`and/or`", "`rm -rf /tmp/a.txt`", "`a.md`", "`https://x.io/a.md`", "`self.scan.text`",
            "[ver `docs/a.md`](docs/a.md)", "``docs/a.md``", "```\n`docs/a.md`\n```\n", "`docs/a.md",
        ] {
            assert_eq!(linked(kept), kept);
        }
        let found: Vec<_> = sources("Prints: `/tmp/a/b.png`").into_iter().map(|source| source.label).collect();
        assert_eq!(found, ["b.png"]);
    }

    #[test]
    fn only_edits_and_writes_change_files() {
        let step = |kind: &str, target: &str| {
            Arc::new(Message {
                id: 1,
                conversation_id: "c".into(),
                actor_id: "principal:1".into(),
                role: "activity".into(),
                text: serde_json::json!({"title": "t", "state": "done", "kind": kind, "target": target}).to_string(),
                engine: None,
                mentions: Vec::new(),
                sender: None,
                recorded_at: String::new(),
            })
        };
        let rows = [step("read", "a.rs"), step("write", "b.rs"), step("edit", "b.rs, /p/c.rs"), step("write", "d.rs")];
        let found: Vec<_> = changed_files(&rows, "/w").into_iter().map(|file| (file.path, file.created)).collect();
        assert_eq!(found, [("/p/c.rs".into(), false), ("/w/b.rs".into(), false), ("/w/d.rs".into(), true)]);
    }
}
