pub use crate::shell::screen_requests::FileLink;

const MAX_LINK_LENGTH: usize = 8192;

fn drive(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\')
}

fn scheme(path: &str) -> bool {
    path.split_once(':').is_some_and(|(name, _)| {
        name.starts_with(|c: char| c.is_ascii_alphabetic())
            && name.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    })
}

pub fn file_path(path: &str) -> Option<&str> {
    let bad = path.is_empty()
        || path != path.trim()
        || path.chars().any(|c| c.is_control() || "<>\"|?*".contains(c))
        || path.starts_with("//")
        || path.starts_with(['\\', '~', '#'])
        || (scheme(path) && !drive(path))
        || (path.contains(':') && !drive(path))
        || (drive(path) && path[2..].contains(':'))
        || matches!(path.trim_end_matches(['/', '\\']), "" | "." | "..");
    let named = path.starts_with('/')
        || drive(path)
        || path.contains(['/', '\\'])
        || path.rsplit_once('.').is_some_and(|(_, ext)| !ext.is_empty() && !ext.contains(' '));
    (!bad && named).then_some(path)
}

pub(super) fn decode(value: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(value.len());
    let mut rest = value.bytes();
    while let Some(byte) = rest.next() {
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let hex = [rest.next()?, rest.next()?];
        bytes.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
    }
    String::from_utf8(bytes).ok()
}

fn split_line_location(link: &str) -> (&str, Option<&str>) {
    let digits = |text: &str| !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit());
    if let Some((path, fragment)) = link.rsplit_once('#')
        && let Some(lines) = fragment.strip_prefix(['L', 'l'])
    {
        let line = lines.split(['C', 'c', '-']).next().unwrap_or_default();
        if digits(line) {
            return (path, Some(line));
        }
    }
    let name = link.rfind(['/', '\\']).map_or(0, |offset| offset + 1);
    for (offset, _) in link[name..].match_indices(':') {
        let tail = &link[name + offset + 1..];
        let line = tail.split([':', '-']).next().unwrap_or_default();
        if digits(line) && tail.bytes().all(|byte| byte.is_ascii_digit() || byte == b':' || byte == b'-') {
            return (&link[..name + offset], Some(line));
        }
    }
    (link, None)
}

pub fn parse_file_link(href: &str) -> Option<FileLink> {
    if href.is_empty() || href.len() > MAX_LINK_LENGTH || href.chars().any(char::is_control) {
        return None;
    }
    let mut local_target = href;
    if href.get(..5).is_some_and(|prefix| prefix.eq_ignore_ascii_case("file:")) {
        let rest = href[5..].strip_prefix("//")?;
        local_target = rest.strip_prefix("localhost").unwrap_or(rest);
        if !local_target.starts_with('/') {
            return None;
        }
        if drive(&local_target[1..]) {
            local_target = &local_target[1..];
        }
    }
    let (local_target, line) = split_line_location(local_target);
    let line = match line {
        Some(text) => Some(text.parse::<u32>().ok().filter(|line| *line > 0)?),
        None => None,
    };
    if local_target.contains(['?', '#']) {
        return None;
    }
    let path = decode(local_target)?;
    file_path(&path)?;
    Some(FileLink { path, line })
}

const MAX_EXTENSION_LENGTH: usize = 10;

fn names_a_file(code: &str) -> bool {
    if code.contains(char::is_whitespace) || code.starts_with("//") {
        return false;
    }
    let Some(link) = parse_file_link(code) else { return false };
    let Some((folder, name)) = link.path.rsplit_once('/') else { return false };
    let has_extension = name.rsplit_once('.').is_some_and(|(_, extension)| {
        (1..=MAX_EXTENSION_LENGTH).contains(&extension.len()) && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
    });
    has_extension || (link.path.starts_with('/') && !folder.is_empty() && !name.is_empty())
}

fn backtick_run(text: &str) -> usize {
    text.len() - text.trim_start_matches('`').len()
}

fn closing_backticks(text: &str, ticks: usize) -> Option<usize> {
    let mut offset = 0;
    while let Some(found) = text[offset..].find('`') {
        let start = offset + found;
        let run = backtick_run(&text[start..]);
        if run == ticks {
            return Some(start);
        }
        offset = start + run;
    }
    None
}

fn link_line_code_paths(line: &str, linked: &mut String) {
    let mut depth = 0usize;
    let mut rest = line;
    while let Some(at) = rest.find(['`', '[', ']']) {
        let (before, from) = rest.split_at(at);
        linked.push_str(before);
        let mark = from.as_bytes()[0];
        if mark != b'`' {
            depth = if mark == b'[' { depth + 1 } else { depth.saturating_sub(1) };
            linked.push(mark as char);
            rest = &from[1..];
            continue;
        }
        let ticks = backtick_run(from);
        let after = &from[ticks..];
        let Some(end) = closing_backticks(after, ticks) else {
            linked.push_str(from);
            return;
        };
        let code = &after[..end];
        let span = &from[..ticks * 2 + end];
        if ticks == 1 && depth == 0 && names_a_file(code) {
            linked.push_str(&format!("[{span}](<{code}>)"));
        } else {
            linked.push_str(span);
        }
        rest = &from[span.len()..];
    }
    linked.push_str(rest);
}

pub fn link_code_paths(text: &str) -> String {
    let mut linked = String::with_capacity(text.len());
    let mut fenced = false;
    for line in text.split_inclusive('\n') {
        let lead = line.trim_start();
        let is_fence = lead.starts_with("```") || lead.starts_with("~~~");
        fenced ^= is_fence;
        if fenced || is_fence {
            linked.push_str(line);
        } else {
            link_line_code_paths(line, &mut linked);
        }
    }
    linked
}

#[derive(Debug, PartialEq)]
pub struct Source {
    pub href: String,
    pub label: String,
}

fn line_links(line: &str) -> Vec<(String, String)> {
    let mut links = Vec::new();
    let prose: String = line.split('`').step_by(2).collect::<Vec<_>>().join(" ");
    let mut rest = prose.as_str();
    while let Some(at) = rest.find("](") {
        let label = rest[..at].rsplit('[').next().unwrap_or_default();
        let image = rest[..at - label.len()].ends_with("![");
        let tail = &rest[at + 2..];
        let Some(end) = tail.find(')') else { break };
        let target = tail[..end].split(" \"").next().unwrap_or_default().trim_matches(['<', '>']);
        if !image {
            links.push((label.to_owned(), target.to_owned()));
        }
        rest = &tail[end..];
    }
    for part in prose.split('<').skip(1) {
        if let Some((url, _)) = part.split_once('>')
            && (url.starts_with("https://") || url.starts_with("http://"))
            && !links.iter().any(|(_, held)| held == url)
        {
            links.push((String::new(), url.to_owned()));
        }
    }
    links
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
            let label = if href.starts_with("https://") || href.starts_with("http://") {
                let domain = href.split('/').nth(2).unwrap_or_default().trim_start_matches("www.");
                Some(if label.is_empty() || label == href { domain.to_owned() } else { label })
            } else {
                parse_file_link(&href).map(|file| crate::conversation::agent::context::basename(&file.path).to_owned())
            };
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

pub fn changed_files(rows: &[std::sync::Arc<crate::host::store::Message>], root: &str) -> Vec<ChangedFile> {
    use super::blocks::{ToolKind, parse_step};
    let mut files: Vec<ChangedFile> = Vec::new();
    for row in rows.iter().filter(|row| row.role == "activity") {
        let step = parse_step(&row.text);
        if super::blocks::step_status(&step.state) != super::blocks::ToolState::Done { continue; }
        let (Some(kind @ (ToolKind::Edit | ToolKind::Write)), Some(target)) = (step.kind, step.path.or(step.target)) else { continue };
        for raw in target.split(", ") {
            let raw = raw.trim();
            if raw.ends_with(['/', '\\']) {
                continue;
            }
            let Some(path) = parse_file_link(raw).map(|link| link.path).or_else(|| file_path(raw).map(str::to_owned)) else {
                continue;
            };
            let path = if path.starts_with('/') || drive(&path) {
                path
            } else if root.is_empty() {
                continue;
            } else {
                format!("{}/{}", root.trim_end_matches('/'), path.trim_start_matches("./"))
            };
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
