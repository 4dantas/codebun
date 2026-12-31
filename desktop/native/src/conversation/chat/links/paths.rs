use super::*;

pub(super) fn drive(path: &str) -> bool {
    let bytes = path.as_bytes();
    bytes.len() > 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'/' | b'\\')
}

pub(super) fn scheme(path: &str) -> bool {
    path.split_once(':').is_some_and(|(name, _)| {
        name.starts_with(|c: char| c.is_ascii_alphabetic())
            && name.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c))
    })
}

pub fn file_path(path: &str) -> Option<&str> {
    let has_invalid_characters =
        path.is_empty() || path != path.trim() || path.chars().any(|c| c.is_control() || "<>\"|?*".contains(c));
    let is_non_local_path =
        path.starts_with("//") || path.starts_with(['\\', '~', '#']) || (!drive(path) && (scheme(path) || path.contains(':')));
    let bad = has_invalid_characters
        || is_non_local_path
        || (drive(path) && path[2..].contains(':'))
        || matches!(path.trim_end_matches(['/', '\\']), "" | "." | "..");
    let named = path.starts_with('/')
        || drive(path)
        || path.contains(['/', '\\'])
        || path.rsplit_once('.').is_some_and(|(_, ext)| !ext.is_empty() && !ext.contains(' '));
    (!bad && named).then_some(path)
}

pub(in super::super) fn decode(value: &str) -> Option<String> {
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

pub(super) fn split_line_location(link: &str) -> (&str, Option<&str>) {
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
