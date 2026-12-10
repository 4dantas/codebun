#[derive(Clone, Debug, PartialEq)]
pub struct FileLink {
    pub path: String,
    pub line: Option<u32>,
}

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

fn decode(value: &str) -> Option<String> {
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
    for line in text.lines() {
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
        let (Some(kind @ (ToolKind::Edit | ToolKind::Write)), Some(target)) = (step.kind, step.target) else { continue };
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
    use super::{changed_files, parse_file_link, sources};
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
    fn only_edits_and_writes_change_files() {
        let step = |kind: &str, target: &str| {
            Arc::new(Message {
                id: 1,
                conversation_id: "c".into(),
                actor_id: "principal:1".into(),
                role: "activity".into(),
                text: serde_json::json!({"title": "t", "state": "done", "kind": kind, "target": target}).to_string(),
                engine: None,
                sender: None,
                recorded_at: String::new(),
            })
        };
        let rows = [step("read", "a.rs"), step("write", "b.rs"), step("edit", "b.rs, /p/c.rs"), step("write", "d.rs")];
        let found: Vec<_> = changed_files(&rows, "/w").into_iter().map(|file| (file.path, file.created)).collect();
        assert_eq!(found, [("/p/c.rs".into(), false), ("/w/b.rs".into(), false), ("/w/d.rs".into(), true)]);
    }
}
