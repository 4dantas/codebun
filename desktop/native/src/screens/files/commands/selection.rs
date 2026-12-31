use super::*;

pub(super) fn word_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

pub fn word_at(text: &str, offset: usize) -> Option<Range<usize>> {
    let start = offset - text[..offset].chars().rev().take_while(|c| word_char(*c)).map(char::len_utf8).sum::<usize>();
    let end = offset + text[offset..].chars().take_while(|c| word_char(*c)).map(char::len_utf8).sum::<usize>();
    (start < end).then_some(start..end)
}

pub fn occurrences(text: &str, needle: &str, whole: bool) -> Vec<Range<usize>> {
    if needle.is_empty() {
        return Vec::new();
    }
    text.match_indices(needle)
        .map(|(start, found)| start..start + found.len())
        .filter(|at| !whole || (!text[..at.start].ends_with(word_char) && !text[at.end..].starts_with(word_char)))
        .collect()
}

pub fn next_occurrence(found: &[Range<usize>], taken: &[Range<usize>], after: usize) -> Option<Range<usize>> {
    let is_unselected = |candidate: &&Range<usize>| !taken.iter().any(|selected| selected.start < candidate.end && candidate.start < selected.end);
    let later = found.iter().filter(|at| at.start >= after).find(is_unselected);
    later.or_else(|| found.iter().find(is_unselected)).cloned()
}

pub(super) fn smallest_larger_range(
    candidates: impl IntoIterator<Item = Range<usize>>,
    selection: &Range<usize>,
) -> Option<Range<usize>> {
    candidates
        .into_iter()
        .filter(|c| c.start <= selection.start && c.end >= selection.end && c != selection)
        .min_by_key(|c| c.end - c.start)
}

pub fn expanded_selection(text: &str, tree: Option<&Tree>, selection: &Range<usize>) -> Option<Range<usize>> {
    let mut candidates = vec![0..text.len()];
    candidates.extend(word_at(text, selection.start));
    if let Some(tree) = tree {
        let mut node = tree.root_node().named_descendant_for_byte_range(selection.start, selection.end);
        while let Some(found) = node {
            if found.is_named() {
                candidates.push(found.byte_range());
            }
            node = found.parent();
        }
    } else {
        append_indented_ranges(text, selection, &mut candidates);
    }
    smallest_larger_range(candidates, selection)
}

fn append_indented_ranges(text: &str, selection: &Range<usize>, candidates: &mut Vec<Range<usize>>) {
    let lines = Lines::new(text);
    let (first, last) = lines.rows(selection);
    let span = |first: usize, last: usize| lines.starts[first] + indent_of(lines.body[first])..lines.starts[last] + lines.body[last].len();
    candidates.push(span(first, last));
    let blank = |row: usize| lines.body[row].trim().is_empty();
    let indent = |row: usize| indent_of(lines.body[row]);
    let (mut top, mut bottom) = (first, last);
    let Some(mut level) = (first..=last).filter(|row| !blank(*row)).map(indent).min() else {
        return;
    };
    while level > 0 {
        while top > 0 && (blank(top - 1) || indent(top - 1) >= level) {
            top -= 1;
        }
        while bottom + 1 < lines.body.len() && (blank(bottom + 1) || indent(bottom + 1) >= level) {
            bottom += 1;
        }
        candidates.push(span(top, bottom));
        if top == 0 {
            break;
        }
        top -= 1;
        level = indent(top);
        candidates.push(span(top, bottom));
    }
}
