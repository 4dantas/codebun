use std::ops::Range;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LineKind {
    Context,
    Added,
    Removed,
}

const MAX_DIFF_CELLS: usize = 250_000;
const CONTEXT_LINES: usize = 3;

fn lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

pub fn diff_history(saved: &str, current: &str) -> Vec<(LineKind, String)> {
    if saved == current {
        return Vec::new();
    }
    let (saved_lines, current_lines) = (lines(saved), lines(current));
    let shared_count = saved_lines.len().min(current_lines.len());
    let common_prefix = common_prefix_len(&saved_lines, &current_lines);
    let common_suffix = saved_lines.iter().rev().zip(current_lines.iter().rev())
        .take(shared_count - common_prefix)
        .take_while(|(saved, current)| saved == current)
        .count();
    let saved_end = saved_lines.len() - common_suffix;
    let current_end = current_lines.len() - common_suffix;
    let mut rows = Vec::new();
    let mut push = |kind, text: &str| rows.push((kind, text.to_owned()));
    for line in &saved_lines[common_prefix.saturating_sub(CONTEXT_LINES)..common_prefix] {
        push(LineKind::Context, line);
    }
    push_changed_lines(&saved_lines[common_prefix..saved_end], &current_lines[common_prefix..current_end], &mut push);
    for line in &saved_lines[saved_end..(saved_end + CONTEXT_LINES).min(saved_lines.len())] {
        push(LineKind::Context, line);
    }
    rows
}

fn common_prefix_len(saved_lines: &[&str], current_lines: &[&str]) -> usize {
    saved_lines.iter().zip(current_lines).take_while(|(saved, current)| saved == current).count()
}

fn push_changed_lines(saved_lines: &[&str], current_lines: &[&str], push: &mut impl FnMut(LineKind, &str)) {
    let width = current_lines.len() + 1;
    let cell_count = (saved_lines.len() + 1) * width;
    if cell_count > MAX_DIFF_CELLS {
        for line in saved_lines {
            push(LineKind::Removed, line);
        }
        for line in current_lines {
            push(LineKind::Added, line);
        }
        return;
    }
    let longest_matches = longest_common_line_counts(saved_lines, current_lines, width, cell_count);
    let cell = |saved_row, current_row| saved_row * width + current_row;
    let (mut saved_row, mut current_row) = (0, 0);
    while saved_row < saved_lines.len() || current_row < current_lines.len() {
        if saved_row < saved_lines.len() && current_row < current_lines.len() && saved_lines[saved_row] == current_lines[current_row] {
            push(LineKind::Context, saved_lines[saved_row]);
            saved_row += 1;
            current_row += 1;
        } else if saved_row < saved_lines.len()
            && (current_row == current_lines.len()
                || longest_matches[cell(saved_row + 1, current_row)] >= longest_matches[cell(saved_row, current_row + 1)])
        {
            push(LineKind::Removed, saved_lines[saved_row]);
            saved_row += 1;
        } else {
            push(LineKind::Added, current_lines[current_row]);
            current_row += 1;
        }
    }
}

fn longest_common_line_counts(saved_lines: &[&str], current_lines: &[&str], width: usize, cell_count: usize) -> Vec<u32> {
    let mut longest_matches = vec![0u32; cell_count];
    let cell = |saved_row, current_row| saved_row * width + current_row;
    for saved_row in (0..saved_lines.len()).rev() {
        for current_row in (0..current_lines.len()).rev() {
            longest_matches[cell(saved_row, current_row)] = if saved_lines[saved_row] == current_lines[current_row] {
                longest_matches[cell(saved_row + 1, current_row + 1)] + 1
            } else {
                longest_matches[cell(saved_row + 1, current_row)].max(longest_matches[cell(saved_row, current_row + 1)])
            };
        }
    }
    longest_matches
}

#[derive(Debug, PartialEq, Eq)]
pub struct Hunk {
    pub(super) row: usize,
    saved: Range<usize>,
    current: Range<usize>,
}

pub fn hunks(saved: &str, current: &str, rows: &[(LineKind, String)]) -> Vec<Hunk> {
    let first_context_line = common_prefix_len(&lines(saved), &lines(current)).saturating_sub(CONTEXT_LINES);
    let (mut saved_line, mut current_line) = (first_context_line, first_context_line);
    let mut grouped: Vec<Hunk> = Vec::new();
    let mut is_in_hunk = false;
    for (row, (kind, _)) in rows.iter().enumerate() {
        if *kind != LineKind::Context && !is_in_hunk {
            grouped.push(Hunk { row, saved: saved_line..saved_line, current: current_line..current_line });
        }
        is_in_hunk = *kind != LineKind::Context;
        saved_line += usize::from(*kind != LineKind::Added);
        current_line += usize::from(*kind != LineKind::Removed);
        if is_in_hunk && let Some(hunk) = grouped.last_mut() {
            (hunk.saved.end, hunk.current.end) = (saved_line, current_line);
        }
    }
    grouped
}

pub fn restore_hunk(saved: &str, current: &str, hunk: &Hunk) -> String {
    let (before, after) = (lines(saved), lines(current));
    let mut text = String::new();
    for part in [&after[..hunk.current.start], &before[hunk.saved.clone()], &after[hunk.current.end..]] {
        if !part.is_empty() && !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.extend(part.iter().copied());
    }
    text
}
