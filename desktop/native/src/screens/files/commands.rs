use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;

use gpui_kit::component::highlighter::LanguageRegistry;
use gpui_kit::base::input::{AddCursorAbove, AddCursorBelow};
use gpui_kit::component::input::{EditorState, Escape, Position, RopeExt as _};
use gpui_kit::*;
use lsp_types::TextEdit;
use tree_sitter::{Parser, Tree};

use super::model::language;

actions!(
    files,
    [
        SelectNextOccurrence,
        SelectAllOccurrences,
        ToggleComment,
        MoveLineUp,
        MoveLineDown,
        CopyLineUp,
        CopyLineDown,
        ExpandSelection,
        ShrinkSelection
    ]
);

const CODE_EDITOR_KEY_CONTEXT: &str = "Files > Input && mode == editor";

pub fn bindings() -> Vec<KeyBinding> {
    let context = Some(CODE_EDITOR_KEY_CONTEXT);
    vec![
        KeyBinding::new("ctrl-d", SelectNextOccurrence, context),
        KeyBinding::new("ctrl-shift-l", SelectAllOccurrences, context),
        KeyBinding::new("ctrl-/", ToggleComment, context),
        KeyBinding::new("alt-up", MoveLineUp, context),
        KeyBinding::new("alt-down", MoveLineDown, context),
        KeyBinding::new("shift-alt-up", CopyLineUp, context),
        KeyBinding::new("shift-alt-down", CopyLineDown, context),
        KeyBinding::new("shift-alt-right", ExpandSelection, context),
        KeyBinding::new("shift-alt-left", ShrinkSelection, context),
        KeyBinding::new("ctrl-alt-up", AddCursorAbove, context),
        KeyBinding::new("ctrl-alt-down", AddCursorBelow, context),
    ]
}

struct Lines<'a> {
    starts: Vec<usize>,
    body: Vec<&'a str>,
    end: Vec<&'a str>,
}

impl<'a> Lines<'a> {
    fn new(text: &'a str) -> Self {
        let mut lines = Lines { starts: Vec::new(), body: Vec::new(), end: Vec::new() };
        let mut position = 0;
        for piece in text.split('\n') {
            let ended = position + piece.len() < text.len();
            let body = if ended { piece.strip_suffix('\r').unwrap_or(piece) } else { piece };
            lines.starts.push(position);
            lines.body.push(body);
            lines.end.push(if !ended { "" } else if body.len() < piece.len() { "\r\n" } else { "\n" });
            position += piece.len() + 1;
        }
        lines
    }

    fn place(&self, offset: usize) -> (usize, usize) {
        let row = self.starts.partition_point(|start| *start <= offset) - 1;
        (row, (offset - self.starts[row]).min(self.body[row].len()))
    }

    fn rows(&self, selection: &Range<usize>) -> (usize, usize) {
        let first = self.place(selection.start).0;
        let (mut last, column) = self.place(selection.end);
        if column == 0 && last > first {
            last -= 1;
        }
        (first, last)
    }

    fn blocks(&self, selections: &[Range<usize>]) -> Vec<(usize, usize)> {
        let mut rows: Vec<_> = selections.iter().map(|selection| self.rows(selection)).collect();
        rows.sort_unstable();
        let mut blocks: Vec<(usize, usize)> = Vec::new();
        for (first, last) in rows {
            match blocks.last_mut() {
                Some(block) if first <= block.1 + 1 => block.1 = block.1.max(last),
                _ => blocks.push((first, last)),
            }
        }
        blocks
    }

    fn line_ending(&self) -> &'a str {
        self.end.iter().copied().find(|end| !end.is_empty()).unwrap_or("\n")
    }

    fn remap(&self, new: &str, selections: &[Range<usize>], place: impl Fn(usize, usize) -> (usize, usize)) -> Vec<Range<usize>> {
        let lines = Lines::new(new);
        let map = |offset: usize| {
            let (row, column) = self.place(offset);
            let (row, mut column) = place(row, column);
            let Some(body) = lines.body.get(row) else { return new.len() };
            column = column.min(body.len());
            while !body.is_char_boundary(column) {
                column -= 1;
            }
            lines.starts[row] + column
        };
        selections.iter().map(|selection| map(selection.start)..map(selection.end)).collect()
    }
}

#[derive(Debug, PartialEq)]
pub struct Change {
    pub text: String,
    pub selections: Vec<Range<usize>>,
}

pub fn move_lines(text: &str, selections: &[Range<usize>], down: bool) -> Option<Change> {
    let lines = Lines::new(text);
    let blocks = lines.blocks(selections);
    let count = lines.body.len() - usize::from(lines.body.len() > 1 && lines.body.last() == Some(&""));
    if blocks.iter().any(|(first, last)| if down { *last + 1 >= count } else { *first == 0 }) {
        return None;
    }
    let mut body = lines.body.clone();
    for &(first, last) in &blocks {
        if down {
            body[first..=last + 1].rotate_right(1);
        } else {
            body[first - 1..=last].rotate_left(1);
        }
    }
    let new: String = body.iter().zip(&lines.end).flat_map(|(body, end)| [*body, *end]).collect();
    let selections = lines.remap(&new, selections, |row, column| (if down { row + 1 } else { row - 1 }, column));
    Some(Change { text: new, selections })
}

pub fn duplicate_lines(text: &str, selections: &[Range<usize>], down: bool) -> Change {
    let lines = Lines::new(text);
    let blocks = lines.blocks(selections);
    let mut new = String::with_capacity(text.len() * 2);
    for row in 0..lines.body.len() {
        new.push_str(lines.body[row]);
        new.push_str(lines.end[row]);
        if let Some(&(first, last)) = blocks.iter().find(|block| block.1 == row) {
            if lines.end[row].is_empty() {
                new.push_str(lines.line_ending());
            }
            for copy in first..=last {
                new.push_str(lines.body[copy]);
                new.push_str(if copy == last { lines.end[last] } else { lines.end[copy] });
            }
        }
    }
    let selections = lines.remap(&new, selections, |row, column| {
        let before: usize = blocks.iter().filter(|block| block.1 < row).map(|block| block.1 - block.0 + 1).sum();
        let own = blocks.iter().find(|block| block.0 <= row && row <= block.1 + usize::from(column == 0));
        let below = match own {
            Some(&(first, last)) if down => last - first + 1,
            _ => 0,
        };
        let taken = own.filter(|block| row > block.1).map_or(0, |block| block.1 - block.0 + 1);
        (row + before - taken + below, column)
    });
    Change { text: new, selections }
}

pub fn comment_marks(name: &str) -> Option<(&'static str, &'static str)> {
    let lower = name.to_lowercase();
    if matches!(lower.as_str(), "dockerfile" | "makefile" | ".gitignore" | ".env") {
        return Some(("#", ""));
    }
    Some(match lower.rsplit_once('.')?.1 {
        "ts" | "mts" | "cts" | "tsx" | "js" | "mjs" | "cjs" | "jsx" | "rs" | "go" | "jsonc" | "json" | "c" | "h" | "cpp" | "hpp"
        | "cc" | "java" | "kt" | "swift" | "scss" | "less" | "php" | "proto" | "zig" => ("//", ""),
        "py" | "sh" | "bash" | "zsh" | "fish" | "toml" | "yaml" | "yml" | "rb" | "pl" | "r" | "conf" | "ini" | "env" => ("#", ""),
        "sql" | "lua" | "hs" | "elm" => ("--", ""),
        "html" | "htm" | "xhtml" | "xml" | "svg" | "md" | "mdx" | "markdown" | "vue" => ("<!--", "-->"),
        "css" => ("/*", "*/"),
        _ => return None,
    })
}

fn indent_of(line: &str) -> usize {
    line.len() - line.trim_start_matches([' ', '\t']).len()
}

pub fn toggle_comment(text: &str, selections: &[Range<usize>], (open, close): (&str, &str)) -> Change {
    let lines = Lines::new(text);
    let rows: Vec<usize> = lines.blocks(selections).into_iter().flat_map(|(first, last)| first..=last).collect();
    let mut chosen: Vec<usize> = rows.iter().copied().filter(|row| !lines.body[*row].trim().is_empty()).collect();
    let commented = !chosen.is_empty()
        && chosen.iter().all(|row| {
            let line = lines.body[*row].trim();
            line.starts_with(open) && line.ends_with(close) && line.len() >= open.len() + close.len()
        });
    if chosen.is_empty() {
        chosen = rows;
    }
    let indent = chosen.iter().map(|row| indent_of(lines.body[*row])).min().unwrap_or(0);

    let mut body: Vec<String> = lines.body.iter().map(|line| line.to_string()).collect();
    let mut moved = std::collections::HashMap::new();
    for &row in &chosen {
        let line = &mut body[row];
        if commented {
            let column = indent_of(line);
            let length = open.len() + usize::from(line[column + open.len()..].starts_with(' '));
            line.replace_range(column..column + length, "");
            if !close.is_empty() {
                let end = line.trim_end().len() - close.len();
                let start = if line[..end].ends_with(' ') && end > column { end - 1 } else { end };
                line.replace_range(start..end + close.len(), "");
            }
            moved.insert(row, (column, length));
        } else {
            let column = indent.min(indent_of(line));
            let mark = format!("{open} ");
            line.insert_str(column, &mark);
            if !close.is_empty() {
                line.push(' ');
                line.push_str(close);
            }
            moved.insert(row, (column, mark.len()));
        }
    }
    let new: String = body.iter().zip(&lines.end).flat_map(|(body, end)| [body.as_str(), *end]).collect();
    let selections = lines.remap(&new, selections, |row, column| {
        let column = match moved.get(&row) {
            Some(&(at, length)) if commented && column > at => at.max(column.saturating_sub(length)),
            Some(&(at, length)) if !commented && column >= at => column + length,
            _ => column,
        };
        (row, column)
    });
    Change { text: new, selections }
}

const OCCURRENCE_LIMIT: usize = 1_000;

fn word_char(c: char) -> bool {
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

fn smallest_larger_range(candidates: impl IntoIterator<Item = Range<usize>>, selection: &Range<usize>) -> Option<Range<usize>> {
    candidates
        .into_iter()
        .filter(|c| c.start <= selection.start && c.end >= selection.end && c != selection)
        .min_by_key(|c| c.end - c.start)
}

pub fn parse(language: &str, text: &str) -> Option<Tree> {
    let grammar = LanguageRegistry::singleton().language(language).and_then(|config| config.language)?;
    let mut parser = Parser::new();
    parser.set_language(&grammar).ok()?;
    parser.parse(text, None)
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
        let lines = Lines::new(text);
        let (first, last) = lines.rows(selection);
        let span = |first: usize, last: usize| lines.starts[first] + indent_of(lines.body[first])..lines.starts[last] + lines.body[last].len();
        candidates.push(span(first, last));
        let blank = |row: usize| lines.body[row].trim().is_empty();
        let indent = |row: usize| indent_of(lines.body[row]);
        let (mut top, mut bottom) = (first, last);
        let Some(mut level) = (first..=last).filter(|row| !blank(*row)).map(indent).min() else {
            return smallest_larger_range(candidates, selection);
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
    smallest_larger_range(candidates, selection)
}

#[derive(Default)]
pub struct CommandState {
    added_cursors: Option<(String, Vec<Range<usize>>, bool)>,
    expansion_history: Vec<Range<usize>>,
    last_expansion: Option<(String, Range<usize>)>,
    tree: Option<(String, Option<Tree>)>,
}

impl CommandState {
    fn added_cursors(&self, text: &str, active: &Range<usize>) -> Option<(Vec<Range<usize>>, bool)> {
        let (made_on, ranges, whole) = self.added_cursors.as_ref()?;
        (made_on == text && ranges.first() == Some(active)).then(|| (ranges.clone(), *whole))
    }

    fn selections(&self, text: &str, active: Range<usize>) -> Vec<Range<usize>> {
        self.added_cursors(text, &active).map_or_else(|| vec![active], |(ranges, _)| ranges)
    }
}

fn select(editor: &mut EditorState, selections: &[Range<usize>], reversed: bool, cx: &mut Context<EditorState>) {
    let Some((first, rest)) = selections.split_first() else { return };
    editor.set_selected_range_with_direction(first.clone(), reversed, cx);
    for range in rest {
        editor.add_selection(range.clone(), cx);
    }
}

fn apply(editor: &mut EditorState, old: &str, change: &Change, window: &mut Window, cx: &mut Context<EditorState>) {
    let new = change.text.as_str();
    if !editor.is_editable() || old == new {
        return;
    }
    let reversed = editor.is_selection_reversed();
    let same = old.bytes().zip(new.bytes()).take_while(|(a, b)| a == b).count();
    let start = old.as_bytes()[..same].iter().rposition(|b| *b == b'\n').map_or(0, |at| at + 1);
    let most = old.len().min(new.len()) - start;
    let tail = old.bytes().rev().zip(new.bytes().rev()).take(most).take_while(|(a, b)| a == b).count();
    let tail = old[old.len() - tail..].find('\n').map_or(0, |at| tail - at);
    let position = |offset: usize| -> Position { editor.text().offset_to_position(offset) };
    let edit = TextEdit {
        range: lsp_types::Range { start: position(start), end: position(old.len() - tail) },
        new_text: new[start..new.len() - tail].to_owned(),
    };
    editor.apply_lsp_edits(&vec![edit], window, cx);
    select(editor, &change.selections, reversed, cx);
}

#[derive(Clone, Copy)]
enum Command {
    Next,
    All,
    Comment,
    Move(bool),
    Copy(bool),
    Expand,
    Shrink,
}

fn run(command: Command, editor: &mut EditorState, command_state: &mut CommandState, filename: &str, window: &mut Window, cx: &mut Context<EditorState>) {
    let text = editor.text().to_string();
    let selection = editor.selected_range();
    match command {
        Command::Next | Command::All => command_state.select_occurrences(command, text, selection, editor, cx),
        Command::Comment | Command::Move(_) | Command::Copy(_) => {
            command_state.edit_lines(command, &text, selection, filename, editor, window, cx)
        }
        Command::Expand => command_state.expand_selection(text, selection, filename, editor, cx),
        Command::Shrink => command_state.shrink_selection(text, selection, editor, cx),
    }
}

impl CommandState {
    fn select_occurrences(
        &mut self,
        command: Command,
        text: String,
        active: Range<usize>,
        editor: &mut EditorState,
        cx: &mut Context<EditorState>,
    ) {
        let picked = self.added_cursors(&text, &active);
        let (mut ranges, whole) = match picked {
            Some(picked) => picked,
            None if active.is_empty() => {
                let Some(word) = word_at(&text, active.start) else { return };
                select(editor, std::slice::from_ref(&word), false, cx);
                if matches!(command, Command::Next) {
                    self.added_cursors = Some((text, vec![word], true));
                    return;
                }
                (vec![word], true)
            }
            None => (vec![active], false),
        };
        let needle = &text[ranges[0].clone()];
        let matches = occurrences(&text, needle, whole);
        if matches!(command, Command::Next) {
            let Some(next) = next_occurrence(&matches, &ranges, ranges.last().map_or(0, |last| last.end)) else { return };
            editor.add_selection(next.clone(), cx);
            ranges.push(next);
        } else {
            let split = matches.partition_point(|at| at.start < ranges[0].end);
            for next in matches[split..].iter().chain(&matches[..split]).take(OCCURRENCE_LIMIT) {
                if !ranges.iter().any(|selected| selected.start < next.end && next.start < selected.end) {
                    editor.add_selection(next.clone(), cx);
                    ranges.push(next.clone());
                }
            }
        }
        self.added_cursors = Some((text, ranges, whole));
    }

    fn edit_lines(
        &mut self,
        command: Command,
        text: &str,
        active: Range<usize>,
        filename: &str,
        editor: &mut EditorState,
        window: &mut Window,
        cx: &mut Context<EditorState>,
    ) {
        let selections = self.selections(text, active);
        let change = match command {
            Command::Comment => comment_marks(filename).map(|marks| toggle_comment(text, &selections, marks)),
            Command::Move(down) => move_lines(text, &selections, down),
            Command::Copy(down) => Some(duplicate_lines(text, &selections, down)),
            _ => None,
        };
        let Some(change) = change else { return };
        apply(editor, text, &change, window, cx);
        self.added_cursors = (change.selections.len() > 1).then(|| (editor.text().to_string(), change.selections, false));
    }

    fn expand_selection(
        &mut self,
        text: String,
        active: Range<usize>,
        filename: &str,
        editor: &mut EditorState,
        cx: &mut Context<EditorState>,
    ) {
        if !self.is_current_expansion(&text, &active) {
            self.expansion_history.clear();
        }
        if self.tree.as_ref().is_none_or(|(parsed_text, _)| *parsed_text != text) {
            self.tree = Some((text.clone(), language(filename).and_then(|language| parse(language, &text))));
        }
        let tree = self.tree.as_ref().and_then(|(_, tree)| tree.as_ref());
        let Some(next) = expanded_selection(&text, tree, &active) else { return };
        select(editor, std::slice::from_ref(&next), false, cx);
        self.expansion_history.push(active);
        self.last_expansion = Some((text, editor.selected_range()));
    }

    fn shrink_selection(
        &mut self,
        text: String,
        active: Range<usize>,
        editor: &mut EditorState,
        cx: &mut Context<EditorState>,
    ) {
        if !self.is_current_expansion(&text, &active) {
            self.expansion_history.clear();
            return;
        }
        let Some(previous) = self.expansion_history.pop() else { return };
        select(editor, std::slice::from_ref(&previous), false, cx);
        self.last_expansion = Some((text, editor.selected_range()));
    }

    fn is_current_expansion(&self, text: &str, active: &Range<usize>) -> bool {
        self.last_expansion.as_ref().is_some_and(|(expanded_text, range)| expanded_text == text && range == active)
    }
}

pub fn attach_commands(element: Div, editor: &Entity<EditorState>, name: &str, state: &Rc<RefCell<CommandState>>) -> Div {
    fn on<A: Action>(element: Div, command: Command, editor: &Entity<EditorState>, name: &str, state: &Rc<RefCell<CommandState>>) -> Div {
        let (editor, name, state) = (editor.clone(), name.to_owned(), state.clone());
        element.on_action(move |_: &A, window, cx| {
            editor.update(cx, |editor, cx| run(command, editor, &mut state.borrow_mut(), &name, window, cx))
        })
    }
    let element = on::<SelectNextOccurrence>(element, Command::Next, editor, name, state);
    let element = on::<SelectAllOccurrences>(element, Command::All, editor, name, state);
    let element = on::<ToggleComment>(element, Command::Comment, editor, name, state);
    let element = on::<MoveLineUp>(element, Command::Move(false), editor, name, state);
    let element = on::<MoveLineDown>(element, Command::Move(true), editor, name, state);
    let element = on::<CopyLineUp>(element, Command::Copy(false), editor, name, state);
    let element = on::<CopyLineDown>(element, Command::Copy(true), editor, name, state);
    let element = on::<ExpandSelection>(element, Command::Expand, editor, name, state);
    let element = on::<ShrinkSelection>(element, Command::Shrink, editor, name, state);
    let (escape, click) = (state.clone(), state.clone());
    element
        .capture_action(move |_: &Escape, _, _| escape.borrow_mut().added_cursors = None)
        .capture_any_mouse_down(move |_, _, _| click.borrow_mut().added_cursors = None)
}

#[cfg(test)]
mod tests {
    use std::ops::Range;

    use super::{
        Change, bindings, comment_marks, duplicate_lines, expanded_selection, language, move_lines, next_occurrence, occurrences, parse, toggle_comment,
        word_at,
    };

    fn marked(source: &str) -> (String, Vec<Range<usize>>) {
        let (mut text, mut selections, mut open) = (String::new(), Vec::new(), None);
        for c in source.chars() {
            match c {
                '^' => selections.push(text.len()..text.len()),
                '|' => match open.take() {
                    Some(start) => selections.push(start..text.len()),
                    None => open = Some(text.len()),
                },
                c => text.push(c),
            }
        }
        (text, selections)
    }

    fn change(source: &str) -> Change {
        let (text, selections) = marked(source);
        Change { text, selections }
    }

    #[test]
    fn comments_at_the_smallest_indent_and_back() {
        let (text, selections) = marked("|  if a {\n\n      b();\n  }|\n");
        let commented = toggle_comment(&text, &selections, ("//", ""));
        assert_eq!(commented.text, "  // if a {\n\n  //     b();\n  // }\n");
        assert_eq!(toggle_comment(&commented.text, &commented.selections, ("//", "")).text, text);
        let (text, selections) = marked("\tx = ^1\n");
        assert_eq!(toggle_comment(&text, &selections, ("#", "")), change("\t# x = ^1\n"));
        assert_eq!(toggle_comment("\t#x = 1\n", &[3..3], ("#", "")).text, "\tx = 1\n");
    }

    #[test]
    fn comments_mixed_crlf_and_blocks() {
        let (text, selections) = marked("|// a\r\nb|\r\nc\r\n");
        assert_eq!(toggle_comment(&text, &selections, ("//", "")).text, "// // a\r\n// b\r\nc\r\n");
        let css = toggle_comment("a {}\r\n  b {}", &[0..13], ("/*", "*/"));
        assert_eq!(css.text, "/* a {} */\r\n/*   b {} */");
        assert_eq!(toggle_comment(&css.text, &css.selections, ("/*", "*/")).text, "a {}\r\n  b {}");
        assert_eq!(toggle_comment("", &[0..0], ("<!--", "-->")).text, "<!--  -->");
        assert_eq!(toggle_comment("a\nb\n", &[0..2], ("--", "")).text, "-- a\nb\n");
        assert_eq!(comment_marks("a.RS"), Some(("//", "")));
        assert_eq!(comment_marks("q.sql"), Some(("--", "")));
        assert_eq!(comment_marks("Dockerfile"), Some(("#", "")));
        assert_eq!(comment_marks("a.bin"), None);
    }

    #[test]
    fn moves_lines_and_stops_at_the_ends() {
        let (text, selections) = marked("one\nt^wo\nthree");
        assert_eq!(move_lines(&text, &selections, false), Some(change("t^wo\none\nthree")));
        assert_eq!(move_lines(&text, &selections, true), Some(change("one\nthree\nt^wo")));
        assert_eq!(move_lines("one\ntwo", &[0..0], false), None);
        assert_eq!(move_lines("one\ntwo", &[5..5], true), None);
        assert_eq!(move_lines("one\ntwo\n", &[5..5], true), None);
        let (text, selections) = marked("|a\r\nb\r\n|c\r\n");
        assert_eq!(move_lines(&text, &selections, true), Some(change("c\r\n|a\r\nb\r\n|")));
        let (text, selections) = marked("a\n^b\nc\n^d\n");
        assert_eq!(move_lines(&text, &selections, false), Some(change("^b\na\n^d\nc\n")));
    }

    #[test]
    fn duplicates_lines() {
        let (text, selections) = marked("a\nb^b");
        assert_eq!(duplicate_lines(&text, &selections, true), change("a\nbb\nb^b"));
        assert_eq!(duplicate_lines(&text, &selections, false), change("a\nb^b\nbb"));
        let (text, selections) = marked("|a\r\nb\r\n|c\r\n");
        assert_eq!(duplicate_lines(&text, &selections, true), change("a\r\nb\r\n|a\r\nb\r\n|c\r\n"));
        assert_eq!(duplicate_lines(&text, &selections, false), change("|a\r\nb\r\n|a\r\nb\r\nc\r\n"));
        let (text, selections) = marked("^a\nb\n^c\n");
        assert_eq!(duplicate_lines(&text, &selections, true), change("a\n^a\nb\nc\n^c\n"));
    }

    #[test]
    fn next_occurrence_goes_around() {
        let text = "ab abc ab ab_ ab";
        assert_eq!(word_at(text, 2), Some(0..2));
        assert_eq!(word_at("a  b", 2), None);
        let words = occurrences(text, "ab", true);
        assert_eq!(words, [0..2, 7..9, 14..16]);
        assert_eq!(occurrences(text, "ab", false).len(), 5);
        assert_eq!(next_occurrence(&words, &[7..9], 9), Some(14..16));
        assert_eq!(next_occurrence(&words, &[7..9, 14..16], 16), Some(0..2));
        assert_eq!(next_occurrence(&words, &words, 16), None);
    }

    fn steps(name: &str, source: &str, count: usize) -> Vec<String> {
        let (text, selections) = marked(source);
        let tree = language(name).and_then(|language| parse(language, &text));
        let mut selection = selections[0].clone();
        (0..count)
            .map_while(|_| {
                selection = expanded_selection(&text, tree.as_ref(), &selection)?;
                Some(text[selection.clone()].to_owned())
            })
            .collect()
    }

    #[test]
    fn expands_along_the_syntax_tree() {
        let rust = "fn main() {\n    let x = add(on^e, 2);\n}\n";
        assert_eq!(
            steps("a.rs", rust, 6),
            ["one", "(one, 2)", "add(one, 2)", "let x = add(one, 2);", "{\n    let x = add(one, 2);\n}", rust.replace('^', "").trim_end()]
        );
        let ts = "const a = { b: [fi^rst, 2] };";
        assert_eq!(steps("a.ts", ts, 5), ["first", "[first, 2]", "b: [first, 2]", "{ b: [first, 2] }", "a = { b: [first, 2] }"]);
    }

    #[test]
    fn expands_without_a_grammar() {
        let text = "a:\n  b:\n    c d^d\n    e\nf\n";
        assert_eq!(
            steps("a.yaml", text, 9),
            ["dd", "c dd", "c dd\n    e", "b:\n    c dd\n    e", "a:\n  b:\n    c dd\n    e", "a:\n  b:\n    c dd\n    e\nf\n"]
        );
    }

    #[test]
    fn the_bindings_parse() {
        assert_eq!(bindings().len(), 11);
    }

    #[test]
    fn editor_shortcuts_apply_and_undo_line_and_selection_edits() {
        use std::time::Duration;

        use gpui_kit::{AppContext as _, Keystroke, WindowOptions, platform};

        use super::super::{DocumentRef, Files};

        let original = "one\nfoo\nfoo\n";
        let replay_answers = serde_json::json!({"answers": {"fileRead": {"size": 12, "mtimeMs": 1, "binary": false, "truncated": false, "text": original}}});
        let path = "/nowhere/a.ts".to_owned();
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            crate::design::theme::Theme::default().install(cx);
            let (bridge, _) = crate::host::bridge::Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| crate::host::model::Model::new(bridge, inbound, cx));
            super::super::init(cx);
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Files::new(model.clone(), window, cx))
            })
            .unwrap();
            cx.spawn(async move |cx| {
                let executor = cx.background_executor().clone();
                let pause = || executor.timer(Duration::from_millis(100));
                let draw = |cx: &mut gpui_kit::AsyncApp| {
                    cx.update(|cx| {
                        let _ = window.update(cx, |_, window, cx| window.draw(cx).clear(cx));
                    })
                };
                let steps: [(Option<u32>, &str, &str); 12] = [
                    (Some(1), "ctrl-/", "// one\nfoo\nfoo\n"),
                    (None, "ctrl-z", original),
                    (None, "alt-down", "foo\none\nfoo\n"),
                    (None, "shift-alt-down", "foo\none\none\nfoo\n"),
                    (None, "ctrl-z", "foo\none\nfoo\n"),
                    (None, "ctrl-z", original),
                    (Some(2), "ctrl-d ctrl-d x", "one\nx\nx\n"),
                    (None, "ctrl-z", original),
                    (Some(2), "ctrl-shift-l ctrl-/", "one\n// foo\n// foo\n"),
                    (None, "ctrl-z", original),
                    (Some(2), "shift-alt-right shift-alt-right shift-alt-left y", "one\ny\nfoo\n"),
                    (None, "ctrl-z", original),
                ];
                for (line, keys, expected) in steps {
                    if let Some(line) = line {
                        cx.update(|cx| {
                            super::super::open_document(DocumentRef { path: path.clone(), line: Some(line), reveal: false }, &model, cx)
                        });
                        pause().await;
                        draw(cx);
                        pause().await;
                    }
                    for key in keys.split(' ') {
                        cx.update(|cx| {
                            let key = Keystroke::parse(key).unwrap().with_simulated_ime();
                            window.update(cx, |_, window, cx| window.dispatch_keystroke(key, cx)).unwrap();
                        });
                        pause().await;
                        draw(cx);
                    }
                    cx.update(|cx| assert_eq!(files.read(cx).tabs[&path].read(cx).text(cx).as_deref(), Some(expected), "{keys}"));
                }
                done.send(()).unwrap();
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }
}
