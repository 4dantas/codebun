mod syntax;
use syntax::{prose, is_blank, heading_or_rule, inside_containers, is_definition, is_ordered, starts_paragraph};
pub(in crate::conversation::chat) use syntax::fence;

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
    fence: Option<CodeFence>,
}

#[derive(Debug, PartialEq)]
pub(super) enum Change {
    Appended {
        line: bool,
    },
    Replaced,
}

type CodeFence = (char, usize, bool);

fn scan_fence(active: &mut Option<CodeFence>, trimmed: &str, content: &str, finished: bool) -> bool {
    if let Some((mark, length, quoted)) = *active {
        let rest = if quoted { content } else { trimmed.trim_start() }.trim_end();
        if finished && rest.len() >= length && rest.chars().all(|character| character == mark) {
            *active = None;
        }
        return true;
    }
    let Some((mark, length)) = fence(content) else {
        return false;
    };
    if finished {
        let lead = trimmed.trim_start();
        let quoted = lead[..lead.len() - content.len()].contains('>');
        *active = Some((mark, length, quoted));
    }
    true
}

impl Scan {
    pub fn new(text: &str) -> Self {
        let mut scan = Self::default();
        scan.update(text);
        scan
    }

    fn update_text(&mut self, text: &str) -> Change {
        match text.strip_prefix(self.text.as_str()) {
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
        }
    }

    pub fn update(&mut self, text: &str) -> Change {
        let change = self.update_text(text);
        let mut start = self.line;
        for line in self.text[self.line..].split_inclusive('\n') {
            let finished = line.ends_with('\n');
            let after_blank = std::mem::take(&mut self.blank);
            let can_start_paragraph = self.fence.is_none() && after_blank && !self.section;
            if can_start_paragraph && start > 0 && starts_paragraph(line) {
                self.split = start;
            }
            let trimmed = line.trim_end_matches(['\n', '\r']);
            let content = inside_containers(trimmed);
            if !scan_fence(&mut self.fence, trimmed, content, finished) {
                self.definition |= is_definition(line);
                self.ordered |= is_ordered(line);
                self.piped |= line.contains('|');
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
