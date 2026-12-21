#[derive(Default)]
pub(super) struct Scan {
    pub text: String,
    pub definition: bool,
    pub ordered: bool,
    pub split: usize,
    blank: bool,
    section: bool,
    piped: bool,
    line: usize,
    fence: Option<(char, usize, bool)>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Change {
    Appended {
        line: bool,
    },
    Replaced,
}

impl Scan {
    pub fn new(text: &str) -> Self {
        let mut scan = Self::default();
        scan.update(text);
        scan
    }

    pub fn update(&mut self, text: &str) -> Change {
        let change = match text.strip_prefix(self.text.as_str()) {
            Some(delta) => {
                let line = delta.contains('\n');
                self.text.push_str(delta);
                Change::Appended { line }
            }
            None => {
                *self = Self {
                    text: text.to_owned(),
                    ..Self::default()
                };
                Change::Replaced
            }
        };
        let mut start = self.line;
        for line in self.text[self.line..].split_inclusive('\n') {
            let finished = line.ends_with('\n');
            let after_blank = std::mem::take(&mut self.blank);
            if self.fence.is_none() && after_blank && !self.section && start > 0 && starts_paragraph(line)
            {
                self.split = start;
            }
            let trimmed = line.trim_end_matches(['\n', '\r']);
            let content = inside_containers(trimmed);
            match self.fence {
                Some((mark, length, quoted)) => {
                    let rest = if quoted { content } else { trimmed.trim_start() }.trim_end();
                    if finished && rest.len() >= length && rest.chars().all(|c| c == mark) {
                        self.fence = None;
                    }
                }
                None => match fence(content) {
                    Some((mark, length)) => {
                        if finished {
                            let lead = trimmed.trim_start();
                            let quoted = lead[..lead.len() - content.len()].contains('>');
                            self.fence = Some((mark, length, quoted));
                        }
                    }
                    None => {
                        self.definition |= is_definition(line);
                        self.ordered |= is_ordered(line);
                        self.piped |= line.contains('|');
                    }
                },
            }
            if finished {
                self.line += line.len();
                let blank = is_blank(line);
                self.blank = self.fence.is_none() && blank;
                if self.fence.is_none() {
                    if blank {
                        self.piped = false;
                    } else {
                        self.section = heading_or_rule(content);
                    }
                }
            } else {
                self.blank = after_blank;
            }
            start += line.len();
        }
        change
    }

    pub fn ends_in_prose(&self) -> bool {
        let last = self.text.trim_end().rsplit('\n').next().unwrap_or_default();
        self.fence.is_none() && !self.piped && prose(last)
    }
}

fn prose(line: &str) -> bool {
    let lead = line.trim_start();
    let content = inside_containers(line);
    let markers = &lead[..lead.len() - content.len()];
    !(indented(line)
        || (lead.len() < line.len() && !markers.is_empty())
        || markers.contains('>')
        || line.contains('|')
        || fence(content).is_some()
        || is_definition(line)
        || content
            .chars()
            .all(|c| c.is_ascii_digit() || "-*+=_#.) \t".contains(c)))
}

fn is_blank(line: &str) -> bool {
    line.chars().all(|c| matches!(c, ' ' | '\t' | '\r' | '\n'))
}

fn heading_or_rule(content: &str) -> bool {
    content.starts_with('#')
        || (!content.is_empty() && content.chars().all(|c| matches!(c, '-' | '*' | '_' | '=' | ' ' | '\t')))
}

fn indented(line: &str) -> bool {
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

fn inside_containers(line: &str) -> &str {
    let mut rest = line.trim_start();
    loop {
        if let Some(quoted) = rest.strip_prefix('>') {
            rest = quoted.trim_start();
            continue;
        }
        let number = rest.trim_start_matches(|c: char| c.is_ascii_digit());
        let marker = if number.len() < rest.len() {
            number.strip_prefix(['.', ')'])
        } else {
            rest.strip_prefix(['-', '*', '+'])
        };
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

fn is_definition(line: &str) -> bool {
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

fn is_ordered(line: &str) -> bool {
    let line = line.trim_start();
    let rest = line.trim_start_matches(|c: char| c.is_ascii_digit());
    rest.len() < line.len() && (rest.starts_with(". ") || rest.starts_with(") "))
}

fn starts_paragraph(line: &str) -> bool {
    line.chars().next().is_some_and(char::is_alphabetic)
}
