use std::ops::Range;
use std::time::{Duration, Instant};

use gpui_kit::SharedString;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PatchFile {
    pub path: String,
    pub created: bool,
    pub deleted: bool,
    pub binary: bool,
    pub is_latin1_origin: bool,
    pub hunks: Vec<PatchHunk>,
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct PatchHunk {
    new_start: usize,
    old: Vec<String>,
    new: Vec<String>,
}

fn strip_side(path: &str) -> String {
    let path = path.trim_matches('"');
    path.strip_prefix("a/").or_else(|| path.strip_prefix("b/")).unwrap_or(path).to_owned()
}

#[derive(Default)]
struct HunkCursor {
    old_left: usize,
    new_left: usize,
    previous_marker: char,
}

impl HunkCursor {
    fn is_inside_hunk(&self) -> bool {
        self.old_left > 0 || self.new_left > 0
    }

    fn take_line(&mut self, line: &str, hunk: &mut PatchHunk) {
        let (marker, text) = line.split_at(line.len().min(1));
        let text = format!("{text}\n");
        match marker {
            "-" => {
                hunk.old.push(text);
                self.old_left = self.old_left.saturating_sub(1);
            }
            "+" => {
                hunk.new.push(text);
                self.new_left = self.new_left.saturating_sub(1);
            }
            _ => {
                hunk.old.push(text.clone());
                hunk.new.push(text);
                self.old_left = self.old_left.saturating_sub(1);
                self.new_left = self.new_left.saturating_sub(1);
            }
        }
        self.previous_marker = marker.chars().next().unwrap_or(' ');
    }

    fn drop_final_newline(&self, hunk: &mut PatchHunk) {
        let strip = |lines: &mut Vec<String>| {
            if let Some(line) = lines.last_mut() {
                line.pop();
            }
        };
        if self.previous_marker != '+' {
            strip(&mut hunk.old);
        }
        if self.previous_marker != '-' {
            strip(&mut hunk.new);
        }
    }
}

fn read_file_header(line: &str, file: &mut PatchFile, cursor: &mut HunkCursor) {
    if let Some(rest) = line.strip_prefix("--- ") {
        if rest == "/dev/null" {
            file.created = true;
        } else if file.path.is_empty() {
            file.path = strip_side(rest);
        }
    } else if let Some(rest) = line.strip_prefix("+++ ") {
        if rest == "/dev/null" {
            file.deleted = true;
        } else {
            file.path = strip_side(rest);
        }
    } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
        file.binary = true;
    } else if let Some(rest) = line.strip_prefix("@@ -") {
        let range = |part: &str| {
            let mut numbers = part.split(',').map(|number| number.parse::<usize>().unwrap_or(0));
            (numbers.next().unwrap_or(0), numbers.next().unwrap_or(1))
        };
        let mut parts = rest.split(' ');
        let (_, old_count) = range(parts.next().unwrap_or_default());
        let (new_start, new_count) = range(parts.next().unwrap_or_default().trim_start_matches('+'));
        (cursor.old_left, cursor.new_left) = (old_count, new_count);
        file.hunks.push(PatchHunk { new_start, ..PatchHunk::default() });
    }
}

pub fn parse_patch(patch: &str) -> Vec<PatchFile> {
    let mut files: Vec<PatchFile> = Vec::new();
    let mut cursor = HunkCursor { previous_marker: ' ', ..HunkCursor::default() };
    for line in patch.split('\n') {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            let path = rest.rfind(" b/").map(|separator| strip_side(&rest[separator + 1..])).unwrap_or_default();
            files.push(PatchFile { path, ..PatchFile::default() });
            (cursor.old_left, cursor.new_left) = (0, 0);
            continue;
        }
        let Some(file) = files.last_mut() else { continue };
        if line.starts_with('\\') {
            if let Some(hunk) = file.hunks.last_mut() {
                cursor.drop_final_newline(hunk);
            }
        } else if cursor.is_inside_hunk() {
            if let Some(hunk) = file.hunks.last_mut() {
                cursor.take_line(line, hunk);
            }
        } else {
            read_file_header(line, file, &mut cursor);
        }
    }
    files
}

pub fn reverse_apply(after: &str, hunks: &[PatchHunk]) -> Option<String> {
    let lines: Vec<&str> = after.split_inclusive('\n').collect();
    let mut before = String::with_capacity(after.len());
    let mut copied = 0;
    for hunk in hunks {
        let start = if hunk.new.is_empty() { hunk.new_start } else { hunk.new_start.checked_sub(1)? };
        let end = start + hunk.new.len();
        if start < copied || end > lines.len() || lines[start..end].iter().zip(&hunk.new).any(|(line, new)| line != new) {
            return None;
        }
        lines[copied..start].iter().for_each(|line| before.push_str(line));
        hunk.old.iter().for_each(|line| before.push_str(line));
        copied = end;
    }
    lines[copied..].iter().for_each(|line| before.push_str(line));
    Some(before)
}

#[derive(Clone, Debug, PartialEq)]
pub struct Hunk {
    pub old: Range<usize>,
    pub new: Range<usize>,
    pub old_bytes: Range<usize>,
    pub new_bytes: Range<usize>,
    pub removed: SharedString,
}

fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    starts.extend(text.match_indices('\n').map(|(newline, _)| newline + 1));
    if starts.last() == Some(&text.len()) && !text.is_empty() {
        return starts;
    }
    starts.push(text.len());
    starts
}

pub fn hunks(base: &str, text: &str) -> Vec<Hunk> {
    let old: Vec<&str> = base.split_inclusive('\n').collect();
    let new: Vec<&str> = text.split_inclusive('\n').collect();
    let (old_starts, new_starts) = (line_starts(base), line_starts(text));
    let deadline = Instant::now() + Duration::from_millis(300);
    let operations = similar::capture_diff_slices_deadline(similar::Algorithm::Myers, &old, &new, Some(deadline));
    let mut merged: Vec<Hunk> = Vec::new();
    for operation in operations {
        let (tag, old_lines, new_lines) = operation.as_tag_tuple();
        if tag == similar::DiffTag::Equal {
            continue;
        }
        match merged.last_mut() {
            Some(last) if last.old.end == old_lines.start && last.new.end == new_lines.start => {
                last.old.end = old_lines.end;
                last.new.end = new_lines.end;
            }
            _ => merged.push(Hunk {
                old: old_lines,
                new: new_lines,
                old_bytes: 0..0,
                new_bytes: 0..0,
                removed: SharedString::default(),
            }),
        }
    }
    for hunk in &mut merged {
        hunk.old_bytes = old_starts[hunk.old.start]..old_starts[hunk.old.end];
        hunk.new_bytes = new_starts[hunk.new.start]..new_starts[hunk.new.end];
        hunk.removed = base[hunk.old_bytes.clone()].to_owned().into();
    }
    merged
}

pub fn base_with_hunk_kept(base: &str, text: &str, hunk: &Hunk) -> String {
    [&base[..hunk.old_bytes.start], &text[hunk.new_bytes.clone()], &base[hunk.old_bytes.end..]].concat()
}

pub fn text_with_hunk_undone(text: &str, hunk: &Hunk) -> String {
    [&text[..hunk.new_bytes.start], hunk.removed.as_ref(), &text[hunk.new_bytes.end..]].concat()
}

pub fn base_keeping_touched_hunks(base: &str, text: &str, touched: &[usize]) -> Option<String> {
    let touched_hunks: Vec<Hunk> =
        hunks(base, text).into_iter().filter(|hunk| touched.iter().any(|row| hunk.new.contains(row))).collect();
    (!touched_hunks.is_empty()).then(|| touched_hunks.iter().rev().fold(base.to_owned(), |base, hunk| base_with_hunk_kept(&base, text, hunk)))
}

pub fn track_edited_rows(rows: &mut Vec<usize>, start: usize, old_end: usize, new_end: usize) {
    for row in rows.iter_mut() {
        if *row > old_end {
            *row = (*row + new_end).saturating_sub(old_end);
        } else if *row > start {
            *row = start;
        }
    }
    rows.extend(start..=new_end);
    rows.sort_unstable();
    rows.dedup();
}

pub fn hunk_at_row(hunks: &[Hunk], row: usize) -> Option<usize> {
    hunks
        .iter()
        .position(|hunk| hunk.new.contains(&row) || (hunk.new.is_empty() && hunk.new.start == row))
        .or_else(|| hunks.iter().position(|hunk| hunk.new.start > row))
        .or_else(|| hunks.len().checked_sub(1))
}

pub fn adjacent_hunk(hunks: &[Hunk], row: usize, forward: bool) -> Option<usize> {
    if forward {
        hunks.iter().position(|hunk| hunk.new.start > row).or((!hunks.is_empty()).then_some(0))
    } else {
        hunks.iter().rposition(|hunk| hunk.new.start < row).or_else(|| hunks.len().checked_sub(1))
    }
}

const MAX_LINE_DIFF_TIME: Duration = Duration::from_millis(500);

pub(in crate::screens::files) fn unified(path: &str, base: &str, text: &str) -> String {
    let diff = similar::TextDiff::configure().timeout(MAX_LINE_DIFF_TIME).diff_lines(base, text);
    let body = diff.unified_diff().context_radius(3).header(&format!("a/{path}"), &format!("b/{path}")).to_string();
    format!("diff --git a/{path} b/{path}\n{body}")
}
