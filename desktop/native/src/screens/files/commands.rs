mod line_edits;
pub use line_edits::{move_lines, duplicate_lines, comment_marks, toggle_comment};
use line_edits::indent_of;
mod selection;

pub use selection::{word_at, occurrences, next_occurrence, expanded_selection};

use crate::design::WindowScope;
use std::cell::RefCell;
use std::ops::Range;
use std::rc::Rc;

pub use crate::design::symbols::parse;
use gpui_kit::base::input::{AddCursorAbove, AddCursorBelow};
use gpui_kit::component::input::{EditorState, Escape, Position, RopeExt as _};
use gpui_kit::*;
use lsp_types::TextEdit;
use tree_sitter::Tree;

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

const OCCURRENCE_LIMIT: usize = 1_000;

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

fn apply(
    editor: &mut EditorState,
    old: &str,
    change: &Change,
    WindowScope { window, cx }: WindowScope<'_, Context<'_, EditorState>>,
) {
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

struct EditorCommand<'a> {
    command: Command,
    editor: &'a mut EditorState,
    command_state: &'a mut CommandState,
    filename: &'a str,
}

fn run(
    EditorCommand { command, editor, command_state, filename }: EditorCommand<'_>,
    window: &mut Window,
    cx: &mut Context<EditorState>,
) {
    let text = editor.text().to_string();
    let selection = editor.selected_range();
    match command {
        Command::Next | Command::All => command_state.select_occurrences(command, ActiveText { text, active: selection }, editor, cx),
        Command::Comment | Command::Move(_) | Command::Copy(_) => {
            command_state.edit_lines(LineEdit { command, text: &text, active: selection, filename }, editor, window, cx)
        }
        Command::Expand => command_state.expand_selection(SelectionSource { text, active: selection, filename }, editor, cx),
        Command::Shrink => command_state.shrink_selection(text, selection, editor, cx),
    }
}

struct ActiveText {
    text: String,
    active: Range<usize>,
}

struct LineEdit<'a> {
    command: Command,
    text: &'a str,
    active: Range<usize>,
    filename: &'a str,
}

struct SelectionSource<'a> {
    text: String,
    active: Range<usize>,
    filename: &'a str,
}

impl CommandState {
    fn select_occurrences(
        &mut self,
        command: Command,
        ActiveText { text, active }: ActiveText,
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
        LineEdit { command, text, active, filename }: LineEdit<'_>,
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
        apply(editor, text, &change, WindowScope { window, cx });
        self.added_cursors = (change.selections.len() > 1).then(|| (editor.text().to_string(), change.selections, false));
    }

    fn expand_selection(
        &mut self,
        SelectionSource { text, active, filename }: SelectionSource<'_>,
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
    struct CommandBinding<'a> {
        command: Command,
        editor: &'a Entity<EditorState>,
        name: &'a str,
        state: &'a Rc<RefCell<CommandState>>,
    }

    fn on<A: Action>(element: Div, CommandBinding { command, editor, name, state }: CommandBinding<'_>) -> Div {
        let (editor, name, state) = (editor.clone(), name.to_owned(), state.clone());
        element.on_action(move |_: &A, window, cx| {
            editor.update(cx, |editor, cx| run(EditorCommand { command, editor, command_state: &mut state.borrow_mut(), filename: &name }, window, cx))
        })
    }
    let element = on::<SelectNextOccurrence>(element, CommandBinding { command: Command::Next, editor, name, state });
    let element = on::<SelectAllOccurrences>(element, CommandBinding { command: Command::All, editor, name, state });
    let element = on::<ToggleComment>(element, CommandBinding { command: Command::Comment, editor, name, state });
    let element = on::<MoveLineUp>(element, CommandBinding { command: Command::Move(false), editor, name, state });
    let element = on::<MoveLineDown>(element, CommandBinding { command: Command::Move(true), editor, name, state });
    let element = on::<CopyLineUp>(element, CommandBinding { command: Command::Copy(false), editor, name, state });
    let element = on::<CopyLineDown>(element, CommandBinding { command: Command::Copy(true), editor, name, state });
    let element = on::<ExpandSelection>(element, CommandBinding { command: Command::Expand, editor, name, state });
    let element = on::<ShrinkSelection>(element, CommandBinding { command: Command::Shrink, editor, name, state });
    let (escape, click) = (state.clone(), state.clone());
    element
        .capture_action(move |_: &Escape, _, _| escape.borrow_mut().added_cursors = None)
        .capture_any_mouse_down(move |_, _, _| click.borrow_mut().added_cursors = None)
}

#[cfg(test)]
mod tests;
