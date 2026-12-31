use std::ops::Range;
use std::rc::Rc;

use gpui_kit::component::input::{
    EditorState, OverviewRulerDecoration, OverviewRulerDecorationCollection, OverviewRulerLane, RangeDecoration, RangeDecorationCollection,
    RangeDecorationStyle,
};
use gpui_kit::*;
use tree_sitter::Node;

use crate::design::theme::Theme;

const BRACKET_SEARCH_BYTES: usize = 20_000;
const MAX_PARSED_BYTES: usize = 400_000;
const MAX_SEARCH_MARKS: usize = 2_000;

pub fn string_and_comment_ranges(language: &str, text: &str) -> Vec<Range<usize>> {
    let mut ranges = Vec::new();
    if text.len() > MAX_PARSED_BYTES {
        return ranges;
    }
    let Some(tree) = super::commands::parse(language, text) else { return ranges };
    let mut stack: Vec<Node> = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        let kind = node.kind();
        let is_literal = node.is_named()
            && (["comment", "string", "char_lit"].iter().any(|part| kind.contains(part)) || kind == "rune_literal");
        let children = || (0..node.child_count()).filter_map(move |i| node.child(i as u32));
        let holds_code = || children().any(|child| child.kind().contains("substitution") || child.kind().contains("interpolation"));
        if is_literal && !holds_code() {
            ranges.push(node.byte_range());
        } else {
            let from = stack.len();
            stack.extend(children());
            stack[from..].reverse();
        }
    }
    ranges
}

fn partner(byte: u8) -> Option<(u8, bool)> {
    Some(match byte {
        b'(' => (b')', true),
        b'[' => (b']', true),
        b'{' => (b'}', true),
        b')' => (b'(', false),
        b']' => (b'[', false),
        b'}' => (b'{', false),
        _ => return None,
    })
}

pub fn matching_bracket_pair(window: &[u8], base: usize, cursor: usize, skip: &[Range<usize>]) -> Option<(usize, usize)> {
    let character_at = |at: usize| at.checked_sub(base).and_then(|index| window.get(index).copied());
    let bracket = [Some(cursor), cursor.checked_sub(1)].into_iter().flatten().find(|bracket| character_at(*bracket).and_then(partner).is_some())?;
    let open = character_at(bracket)?;
    let (close, forward) = partner(open)?;
    let region = |offset: usize| {
        let index = skip.partition_point(|range| range.end <= offset);
        skip.get(index).filter(|range| range.start <= offset)
    };
    let bracket_region = region(bracket);
    let mut depth = 0usize;
    let mut offset = bracket;
    for _ in 0..BRACKET_SEARCH_BYTES {
        offset = if forward { offset + 1 } else { offset.checked_sub(1)? };
        let byte = character_at(offset)?;
        if bracket_region.is_some_and(|range| !range.contains(&offset)) {
            return None;
        }
        if byte != open && byte != close || bracket_region.is_none() && region(offset).is_some() {
            continue;
        }
        if byte == open {
            depth += 1;
        } else if depth == 0 {
            return Some((bracket, offset));
        } else {
            depth -= 1;
        }
    }
    None
}

pub struct EditorDecorations {
    brackets: RangeDecorationCollection,
    git: OverviewRulerDecorationCollection,
    diagnostics: OverviewRulerDecorationCollection,
    search: OverviewRulerDecorationCollection,
    agent: OverviewRulerDecorationCollection,
    opaque: Vec<Range<usize>>,
    bracket_marks_input: Option<(usize, bool, usize, u64)>,
    matches: Option<Rc<Vec<Range<usize>>>>,
}

impl EditorDecorations {
    pub fn new(editor: &Entity<EditorState>, cx: &mut App) -> Self {
        editor.update(cx, |editor, cx| Self {
            brackets: editor.create_range_decorations_collection(Vec::new(), cx),
            git: editor.create_overview_ruler_decorations_collection(Vec::new(), cx),
            diagnostics: editor.create_overview_ruler_decorations_collection(Vec::new(), cx),
            search: editor.create_overview_ruler_decorations_collection(Vec::new(), cx),
            agent: editor.create_overview_ruler_decorations_collection(Vec::new(), cx),
            opaque: Vec::new(),
            bracket_marks_input: None,
            matches: None,
        })
    }

    pub fn set_string_and_comment_ranges(&mut self, opaque: Vec<Range<usize>>) {
        self.opaque = opaque;
        self.bracket_marks_input = None;
    }

    pub fn update(&mut self, editor: &Entity<EditorState>, revision: u64, cx: &mut App) {
        let editor_state = editor.read(cx);
        let session = editor_state.search_session();
        let matches = session.is_active().then(|| session.matcher.matched_ranges());
        let key = (editor_state.cursor(), !editor_state.selected_range().is_empty(), editor_state.text().len(), revision);
        let brackets = (self.bracket_marks_input != Some(key)).then(|| {
            self.bracket_marks_input = Some(key);
            let (cursor, selecting, length, _) = key;
            if selecting {
                return None;
            }
            let text = editor_state.text();
            let start = text.floor_char_boundary(cursor.saturating_sub(BRACKET_SEARCH_BYTES + 1));
            let end = text.ceil_char_boundary((cursor + BRACKET_SEARCH_BYTES + 1).min(length));
            matching_bracket_pair(text.slice(start..end).to_string().as_bytes(), start, cursor, &self.opaque)
        });
        let are_search_matches_current = match (&self.matches, &matches) {
            (Some(old), Some(new)) => Rc::ptr_eq(old, new),
            (None, None) => true,
            _ => false,
        };
        let theme = Theme::global(cx);
        let (fill, frame, found) = (theme.active, theme.line_strong, theme.muted);
        if let Some(pair) = brackets {
            let marks = pair
                .into_iter()
                .flat_map(|(bracket, partner)| [bracket, partner])
                .flat_map(|at| {
                    [
                        RangeDecoration::new(at..at + 1).with_style(RangeDecorationStyle::Fill).with_color(fill),
                        RangeDecoration::new(at..at + 1).with_color(frame),
                    ]
                })
                .collect();
            self.brackets.set(marks, cx);
        }
        if !are_search_matches_current {
            let marks = matches
                .iter()
                .flat_map(|ranges| ranges.iter().take(MAX_SEARCH_MARKS))
                .map(|range| ruler_mark(range.clone(), OverviewRulerLane::Center, found))
                .collect();
            self.matches = matches;
            self.search.set(marks, cx);
        }
    }

    pub fn set_git(&self, marks: impl Iterator<Item = (Range<usize>, Hsla)>, cx: &mut App) {
        self.git.set(marks.map(|(range, color)| ruler_mark(range, OverviewRulerLane::Left, color)).collect(), cx);
    }

    pub fn set_diagnostics(&self, marks: impl Iterator<Item = (Range<usize>, bool)>, cx: &mut App) {
        let theme = Theme::global(cx);
        let (error, warning) = (theme.error, theme.warning);
        let marks = marks.map(|(range, is_error)| ruler_mark(range, OverviewRulerLane::Right, if is_error { error } else { warning })).collect();
        self.diagnostics.set(marks, cx);
    }

    pub fn set_agent(&self, ranges: Vec<Range<usize>>, cx: &mut App) {
        let color = Theme::global(cx).accent;
        self.agent.set(ranges.into_iter().map(|range| ruler_mark(range, OverviewRulerLane::Center, color)).collect(), cx);
    }
}

fn ruler_mark(range: Range<usize>, lane: OverviewRulerLane, color: Hsla) -> OverviewRulerDecoration {
    OverviewRulerDecoration::new(range).with_lane(lane).with_color(color)
}

#[cfg(test)]
mod tests {
    use super::{matching_bracket_pair, string_and_comment_ranges};

    fn find(text: &str, cursor: usize, language: &str) -> Option<(usize, usize)> {
        matching_bracket_pair(text.as_bytes(), 0, cursor, &string_and_comment_ranges(language, text))
    }

    #[test]
    fn pairs_both_ways_and_nested() {
        let text = "f(a[0], (b))";
        assert_eq!(find(text, 1, "text"), Some((1, 11)));
        assert_eq!(find(text, 12, "text"), Some((11, 1)));
        assert_eq!(find(text, 3, "text"), Some((3, 5)));
        assert_eq!(find(text, 0, "text"), None);
        assert_eq!(find("(()", 0, "text"), None);
        assert_eq!(matching_bracket_pair(b"{}", 100, 100, &[]), Some((100, 101)));
    }

    #[test]
    fn strings_and_comments_do_not_count() {
        let text = "fn a() { let s = \"}\"; /* } */ }";
        let open = text.find('{').unwrap();
        assert_eq!(find(text, open, "rust"), Some((open, text.len() - 1)));
        let text = "let s = \"(x)\"; )";
        assert_eq!(find(text, 9, "rust"), Some((9, 11)));
        let text = "let s = \"(\"; )";
        assert_eq!(find(text, 9, "rust"), None);
        let text = "const a = `x ${f(1)} y`;";
        let open = text.find('(').unwrap();
        assert_eq!(find(text, open, "typescript"), Some((open, open + 2)));
    }
}
