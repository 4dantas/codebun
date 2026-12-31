pub(super) fn prose(line: &str) -> bool {
    let lead = line.trim_start();
    let content = inside_containers(line);
    let markers = &lead[..lead.len() - content.len()];
    let is_nested = indented(line) || (lead.len() < line.len() && !markers.is_empty());
    let is_structured_line = is_nested || markers.contains('>') || line.contains('|');
    !(is_structured_line
        || fence(content).is_some()
        || is_definition(line)
        || content.chars().all(|c| c.is_ascii_digit() || "-*+=_#.) \t".contains(c)))
}

pub(super) fn is_blank(line: &str) -> bool {
    line.chars().all(|c| matches!(c, ' ' | '\t' | '\r' | '\n'))
}

pub(super) fn heading_or_rule(content: &str) -> bool {
    content.starts_with('#') || (!content.is_empty() && content.chars().all(|c| matches!(c, '-' | '*' | '_' | '=' | ' ' | '\t')))
}

pub(super) fn indented(line: &str) -> bool {
    let mut column = 0;
    for c in line.chars() {
        match c {
            ' ' => column += 1,
            '\t' => column += 4 - column % 4,
            _ => return false,
        }
        if column >= 4 {
            return true;
        }
    }
    false
}

pub(super) fn inside_containers(line: &str) -> &str {
    let mut rest = line.trim_start();
    loop {
        if let Some(quoted) = rest.strip_prefix('>') {
            rest = quoted.trim_start();
            continue;
        }
        let number = rest.trim_start_matches(|c: char| c.is_ascii_digit());
        let marker = if number.len() < rest.len() { number.strip_prefix(['.', ')']) } else { rest.strip_prefix(['-', '*', '+']) };
        match marker {
            Some(after) if after.starts_with([' ', '\t']) => rest = after.trim_start(),
            _ => return rest,
        }
    }
}

pub(in crate::conversation::chat) fn fence(content: &str) -> Option<(char, usize)> {
    let mark = content.chars().next().filter(|c| matches!(c, '`' | '~' | '$'))?;
    let length = content.chars().take_while(|c| *c == mark).count();
    let least = if mark == '$' { 2 } else { 3 };
    (length >= least && !(mark != '~' && content[length..].contains(mark))).then_some((mark, length))
}

pub(super) fn is_definition(line: &str) -> bool {
    if indented(line) {
        return false;
    }
    let Some(label) = inside_containers(line).strip_prefix('[') else {
        return false;
    };
    let mut escaped = false;
    for (at, c) in label.char_indices() {
        match c {
            _ if escaped => escaped = false,
            '\\' => escaped = true,
            ']' => return at > 0 && label[at + 1..].starts_with(':'),
            _ => {}
        }
    }
    false
}

pub(super) fn is_ordered(line: &str) -> bool {
    let line = line.trim_start();
    let rest = line.trim_start_matches(|c: char| c.is_ascii_digit());
    rest.len() < line.len() && (rest.starts_with(". ") || rest.starts_with(") "))
}

pub(super) fn starts_paragraph(line: &str) -> bool {
    line.chars().next().is_some_and(char::is_alphabetic)
}
