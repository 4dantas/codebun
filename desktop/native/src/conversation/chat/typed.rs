use super::markdown::fence;

const MATH_FENCE_MARK: char = '$';
const HARD_BREAK: &str = "\\\n";
const NO_BREAK_SPACE: char = '\u{a0}';
const TAB_WIDTH: usize = 4;

pub(super) fn literal_markdown(text: &str) -> String {
    let lines: Vec<&str> = text.trim_end().split('\n').collect();
    let mut markdown = String::with_capacity(text.len() * 2);
    let mut open_fence = None;
    for (index, line) in lines.iter().enumerate() {
        let in_code = match open_fence {
            Some(open) => {
                if closes_block(line, open) {
                    open_fence = None;
                }
                true
            }
            None => {
                open_fence = opened_block(line, &lines[index + 1..]);
                open_fence.is_some()
            }
        };
        if in_code {
            markdown.push_str(line);
        } else {
            push_literal_line(line, &mut markdown);
        }
        let Some(next) = lines.get(index + 1) else { break };
        let is_next_fence = open_fence.is_none() && opened_block(next, &lines[index + 2..]).is_some();
        markdown.push_str(if in_code || is_next_fence { "\n" } else { HARD_BREAK });
    }
    markdown
}

fn opened_block(line: &str, following: &[&str]) -> Option<(char, usize)> {
    fence(line.trim_start())
        .filter(|&(mark, _)| mark != MATH_FENCE_MARK)
        .filter(|&open| following.iter().any(|later| closes_block(later, open)))
}

fn closes_block(line: &str, (mark, length): (char, usize)) -> bool {
    let line = line.trim();
    line.len() >= length && line.chars().all(|letter| letter == mark)
}

fn push_literal_line(line: &str, markdown: &mut String) {
    let body = line.trim_start_matches([' ', '\t']);
    let indent = line[..line.len() - body.len()]
        .chars()
        .map(|space| if space == '\t' { TAB_WIDTH } else { 1 })
        .sum::<usize>();
    markdown.extend(std::iter::repeat_n(NO_BREAK_SPACE, indent));
    if body.is_empty() {
        markdown.push(NO_BREAK_SPACE);
        return;
    }
    let body = push_block_marker(body, markdown);
    push_inline(body, markdown);
}

fn push_block_marker<'a>(body: &'a str, markdown: &mut String) -> &'a str {
    let digits = body.len() - body.trim_start_matches(|letter: char| letter.is_ascii_digit()).len();
    if digits > 0 && body[digits..].starts_with(['.', ')']) {
        markdown.push_str(&body[..digits]);
        markdown.push('\\');
        markdown.push_str(&body[digits..=digits]);
        return &body[digits + 1..];
    }
    let is_definition = body.starts_with('[') && body.contains("]:");
    if body.starts_with(['#', '>', '-', '+', '=']) || is_definition {
        markdown.push('\\');
        markdown.push_str(&body[..1]);
        return &body[1..];
    }
    body
}

fn push_inline(mut rest: &str, markdown: &mut String) {
    while let Some(letter) = rest.chars().next() {
        let verbatim = url_length(rest).or_else(|| code_span_length(rest));
        if let Some(length) = verbatim {
            markdown.push_str(&rest[..length]);
            rest = &rest[length..];
            continue;
        }
        let starts_image = letter == '!' && rest[1..].starts_with('[');
        if starts_image || matches!(letter, '\\' | '`' | '*' | '_' | '~' | '<' | '$' | '&' | '|') {
            markdown.push('\\');
        }
        markdown.push(letter);
        rest = &rest[letter.len_utf8()..];
    }
}

fn url_length(rest: &str) -> Option<usize> {
    (rest.starts_with("https://") || rest.starts_with("http://"))
        .then(|| rest.find(|letter: char| letter.is_whitespace() || letter == '<').unwrap_or(rest.len()))
}

fn code_span_length(rest: &str) -> Option<usize> {
    let ticks = rest.len() - rest.trim_start_matches('`').len();
    if ticks == 0 {
        return None;
    }
    let marker = &rest[..ticks];
    rest[ticks..].find(marker).map(|end| ticks * 2 + end)
}

#[cfg(test)]
mod tests {
    use super::literal_markdown;

    #[test]
    fn typed_lines_and_markers_stay_as_written() {
        assert_eq!(
            literal_markdown("primeira\nsegunda\n# nao e titulo\n\n  1. item_um *x*"),
            "primeira\\\nsegunda\\\n\\# nao e titulo\\\n\u{a0}\\\n\u{a0}\u{a0}1\\. item\\_um \\*x\\*"
        );
    }

    #[test]
    fn a_block_ends_only_at_a_fence_of_its_own_mark_and_length() {
        for block in ["````md\n```\n# a_b\n```\n````", "~~~\n```\n# a_b\n~~~", "```\n~~~\n# a_b\n```"] {
            assert_eq!(literal_markdown(&format!("{block}\n# fora")), format!("{block}\n\\# fora"));
        }
    }

    #[test]
    fn links_code_spans_and_fenced_blocks_keep_working() {
        assert_eq!(
            literal_markdown("veja https://a.dev/x_y e `src/a_b.rs`\n```rust\n# a_b\n```\nfim"),
            "veja https://a.dev/x_y e `src/a_b.rs`\n```rust\n# a_b\n```\nfim"
        );
        assert_eq!(literal_markdown("```sem fim"), "\\`\\`\\`sem fim");
    }
}
