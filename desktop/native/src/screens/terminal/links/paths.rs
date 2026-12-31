use super::*;

pub(super) fn append_file_paths(chars: &[char], found: &mut Vec<(std::ops::Range<usize>, String)>) {
    let breaks = |c: char| c.is_whitespace() || STOP.contains(&c);
    let mut at = 0;
    while at < chars.len() {
        let mut start = at;
        let mut end = at;
        while end < chars.len() && !breaks(chars[end]) {
            end += 1;
        }
        at = end + 1;
        while start < end && matches!(chars[start], '(' | '[' | '{') {
            start += 1;
        }
        end = trim_trailing(chars, start, start, end);
        let word: String = chars[start..end].iter().filter(|c| **c != '\0').collect();
        if word.contains("://") || found.iter().any(|(r, _)| r.start < end && start < r.end) {
            continue;
        }
        let Some((path, Some(_))) = parse_file_link(&word) else { continue };
        let name = path.rsplit('/').next().unwrap_or_default();
        let extension = name.rsplit_once('.').is_some_and(|(_, e)| e.chars().any(char::is_alphabetic));
        if path.contains('/') || extension {
            found.push((start..end, word));
        }
    }
    found.sort_by_key(|(range, _)| range.start);
}

pub(super) fn number(text: &str) -> Option<u32> {
    (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())).then(|| text.parse().ok()).flatten()
}

pub fn parse_file_link(href: &str) -> Option<(String, Option<u32>)> {
    if href.is_empty() || href.len() > 8192 || href.chars().any(char::is_control) {
        return None;
    }
    let mut value = href;
    if href.get(..5).is_some_and(|s| s.eq_ignore_ascii_case("file:")) {
        let rest = href[5..].strip_prefix("//")?;
        value = rest.strip_prefix("localhost").unwrap_or(rest);
        if !value.starts_with('/') {
            return None;
        }
    }
    let mut line = None;
    if let Some((path, anchor)) = value.rsplit_once("#L").or_else(|| value.rsplit_once("#l")) {
        let digits = anchor.split(['C', 'c', '-']).next().unwrap_or_default();
        line = Some(number(digits)?);
        value = path;
    } else {
        let parts: Vec<&str> = value.split(':').collect();
        let numeric = |part: &str| number(part.split('-').next().unwrap_or_default());
        let mut keep = parts.len();
        while keep > 1 && parts.len() - keep < 3 && numeric(parts[keep - 1]).is_some() {
            keep -= 1;
        }
        if keep < parts.len() {
            line = numeric(parts[keep]);
            value = &value[..parts[..keep].iter().map(|p| p.len() + 1).sum::<usize>() - 1];
        }
    }
    if line == Some(0) || value.contains(['?', '#']) {
        return None;
    }
    let path = percent_decode(value)?;
    let has_invalid_characters = path.is_empty() || path.trim() != path || path.contains(['<', '>', '"', '|', '*', ':']);
    let is_unsupported_path =
        path.starts_with("//") || path.starts_with('~') || matches!(path.trim_end_matches('/'), "" | "." | "..");
    let bad = has_invalid_characters
        || is_unsupported_path
        || (!path.contains('/') && !path.rsplit_once('.').is_some_and(|(_, e)| !e.is_empty() && !e.contains(' ')));
    (!bad).then_some((path, line))
}

pub(super) fn percent_decode(text: &str) -> Option<String> {
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        if byte != b'%' {
            bytes.push(byte);
            continue;
        }
        let hex = [rest.next()?, rest.next()?];
        bytes.push(u8::from_str_radix(std::str::from_utf8(&hex).ok()?, 16).ok()?);
    }
    String::from_utf8(bytes).ok().filter(|text| !text.chars().any(char::is_control))
}
