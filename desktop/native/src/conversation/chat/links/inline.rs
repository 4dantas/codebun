use super::*;

pub(super) fn names_a_file(code: &str) -> bool {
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

pub(super) fn backtick_run(text: &str) -> usize {
    text.len() - text.trim_start_matches('`').len()
}

pub(super) fn closing_backticks(text: &str, ticks: usize) -> Option<usize> {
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

pub(super) fn link_line_code_paths(line: &str, linked: &mut String) {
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

pub(super) fn line_links(line: &str) -> Vec<(String, String)> {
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
