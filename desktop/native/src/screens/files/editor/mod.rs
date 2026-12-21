use std::rc::Rc;
use crate::conversation::media::{ImageViewer, Media};
use std::time::Duration;

use gpui_kit::component::input::{
    GutterColumn,
    EditorState, InputEvent, InputState, Position, RopeExt as _, TabSize,
};
use gpui_kit::*;
use serde::Deserialize;
use serde_json::{Value, json};

use super::blame::GitLines;
use super::test_gutter::TestGutter;
use super::lsp::Client;
use super::symbols::{self, Symbol};
use super::decorations::{self, EditorDecorations};
use super::sticky::{self, Sticky};
use super::model::{Indent, TidyRules, basename, detect_indent, detect_tidy_rules, language};
use super::storage::{Base, Draft, Storage, TextFormat};
use super::ui::base64;
use super::{EditorPreferences, Fold, FoldAll, Unfold, UnfoldAll, text};
use crate::conversation::chat::markdown::MarkdownDocument;
use crate::screens::whiteboard::board::Board;
use crate::host::model::Model;
use crate::design::theme::Theme;

mod annotations;
pub(crate) mod ask;
mod code_intelligence;
mod diagnostic_card;
mod drafts;
mod file_kind;
mod header_actions;
mod history_restore;
mod loading;
pub(super) mod options;
mod saving;
mod save_actions;
mod syntax_errors;
mod view;

use self::file_kind::{has_external_preview, is_markdown};
use self::syntax_errors::SyntaxError;

const CONFIRMATION_FLASH: Duration = Duration::from_millis(2500);

pub(super) fn replace_keeping_view(editor: &Entity<EditorState>, text: String, window: &mut Window, cx: &mut App) {
    editor.update(cx, |editor, cx| {
        let cursor = editor.cursor_position();
        let scroll = editor.scroll_offset();
        editor.replace_all(text, window, cx);
        editor.set_cursor_position(cursor, window, cx);
        editor.set_scroll_offset(scroll, cx);
    });
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Disk {
    pub size: u64,
    pub mtime_ms: f64,
    pub binary: bool,
    pub truncated: bool,
    #[serde(default)]
    pub format: Option<TextFormat>,
    pub text: String,
}

impl Disk {
    fn from_draft(draft: &Draft) -> Self {
        Self { size: draft.base.text.len() as u64, mtime_ms: draft.base.mtime_ms, binary: false, truncated: false, text: draft.base.text.clone(), format: draft.base.format }
    }

    fn base(&self) -> Base {
        Base { text: self.text.clone(), mtime_ms: self.mtime_ms, format: self.format }
    }
}

enum Load {
    Loading,
    Error(Option<String>),
    Text { truncated: bool, size: u64 },
    Binary { size: u64 },
    Image { viewer: Entity<ImageViewer>, size: u64 },
    Document(Option<AnyView>),
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Code,
    Split,
    Preview,
}

pub enum TabEvent {
    Dirty(bool),
    Reveal(String),
    SavedCopy(String),
    Symbols,
    CodeAction(Value),
    WorkspaceEdits(Value),
    Moved { edited: bool },
}

impl EventEmitter<TabEvent> for FileTab {}

pub struct FileTab {
    model: Entity<Model>,
    storage: Storage,
    pub path: String,
    name: String,
    pub is_outside_workspace: bool,
    load: Load,
    pub(super) editor: Option<Entity<EditorState>>,
    commands: Rc<std::cell::RefCell<super::commands::CommandState>>,
    base: Base,
    tidy_rules: TidyRules,
    indent: Indent,
    detected_indent: Indent,
    project_key: String,
    options_scope: Option<options::Scope>,
    crlf: bool,
    pub dirty: bool,
    text_dirty: bool,
    board: Option<(Entity<Board>, Subscription)>,
    saving: bool,
    revision: u64,
    conflict: Option<Disk>,
    missing: bool,
    is_access_lost: bool,
    recovery: Option<Draft>,
    recovery_disk: Option<Disk>,
    has_draft_failure: bool,
    updated: bool,
    copied: bool,
    header_width: f32,
    saved_as: Option<String>,
    mode: Mode,
    preview: Option<Entity<MarkdownDocument>>,
    document: Option<Option<AnyView>>,
    go_to_line_input: Option<Entity<InputState>>,
    load_generation: u64,
    lsp: Option<Rc<Client>>,
    pub symbols: Vec<Symbol>,
    pub is_jump_pending: bool,
    last_cursor_position: Position,
    last_selected_range: std::ops::Range<usize>,
    symbols_timer: Option<Task<()>>,
    decorations: Option<EditorDecorations>,
    agent_marks: Vec<std::ops::Range<usize>>,
    sticky: Sticky,
    git: Option<(Entity<GitLines>, Subscription)>,
    test_gutter: Option<Entity<TestGutter>>,
    diagnostics: Vec<Value>,
    syntax_errors: Vec<SyntaxError>,
    lsp_timer: Option<Task<()>>,
    annotations: annotations::EditorAnnotations,
    draft_timer: Option<Task<()>>,
    focus_handle: FocusHandle,
    pub(super) review: super::review::TabReview,
    ask: ask::Inline,
    diagnostic_card: Option<diagnostic_card::DiagnosticCard>,
    _subscriptions: Vec<Subscription>,
}

impl FileTab {
    pub fn new(model: Entity<Model>, path: String, outside: bool, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let name = basename(&path).to_owned();
        let mode = if is_markdown(&name) || has_external_preview(&name) { Mode::Preview } else { Mode::Code };
        let preferences = cx.try_global::<EditorPreferences>().cloned().unwrap_or_default();
        let project_key = model.read(cx).store.snapshot.pointer("/conversation/workspace/id").and_then(Value::as_str).unwrap_or_default().to_owned();
        let preference_changes = cx.observe_global_in::<EditorPreferences>(window, Self::on_editor_preferences_changed);
        let mut this = Self {
            model,
            storage: Storage::default(),
            path,
            name,
            is_outside_workspace: outside,
            load: Load::Loading,
            editor: None,
            commands: Default::default(),
            base: Base { text: String::new(), mtime_ms: 0., format: None },
            tidy_rules: TidyRules::default(),
            indent: Indent { tabs: false, width: 2 },
            detected_indent: Indent { tabs: false, width: 2 },
            project_key,
            options_scope: None,
            crlf: false,
            dirty: false,
            text_dirty: false,
            board: None,
            saving: false,
            revision: 0,
            conflict: None,
            missing: false,
            is_access_lost: false,
            recovery: None,
            recovery_disk: None,
            has_draft_failure: false,
            updated: false,
            copied: false,
            header_width: 0.,
            saved_as: None,
            mode,
            preview: None,
            document: None,
            go_to_line_input: None,
            load_generation: 0,
            lsp: None,
            symbols: Vec::new(),
            is_jump_pending: false,
            last_cursor_position: Position::new(0, 0),
            last_selected_range: 0..0,
            symbols_timer: None,
            decorations: None,
            agent_marks: Vec::new(),
            sticky: Sticky::default(),
            git: None,
            test_gutter: None,
            diagnostics: Vec::new(),
            syntax_errors: Vec::new(),
            lsp_timer: None,
            annotations: annotations::EditorAnnotations::new(&preferences),
            draft_timer: None,
            focus_handle: cx.focus_handle(),
            review: Default::default(),
            ask: Default::default(),
            diagnostic_card: None,
            _subscriptions: vec![preference_changes],
        };
        super::review::register(&mut this, cx);
        this.start(window, cx);
        this
    }

    fn on_editor_preferences_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let preferences = cx.global::<EditorPreferences>().clone();
        self.indent = self.options(cx).indent;
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| {
                editor.set_tab_size(TabSize { tab_size: self.indent.width, hard_tabs: self.indent.tabs }, cx);
                editor.set_soft_wrap(preferences.wrap, window, cx);
                editor.set_show_whitespaces(preferences.whitespace, window, cx);
                editor.set_cursor_surrounding_lines((!preferences.hide_sticky).then_some(3), window, cx);
            });
        }
        self.sync_annotation_preferences(&preferences, cx);
        cx.notify();
    }

    pub(super) fn ui_locale(&self, cx: &App) -> &'static str {
        self.model.read(cx).store.locale()
    }

    fn call(&self, name: &str, input: Value, cx: &App) -> Task<Result<Value, String>> {
        self.model.read(cx).call(name, input, cx)
    }

    fn make_editor(&mut self, text: &str, readonly: bool, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| {
                editor.set_value(text.to_owned(), window, cx);
                editor.set_tab_size(TabSize { tab_size: self.indent.width, hard_tabs: self.indent.tabs }, cx);
                editor.set_readonly(readonly, cx);
            });
            super::review::changed(self, cx);
            self.refresh_preview(cx);
            return;
        }
        let editor = self.new_editor_state(text, readonly, window, cx);
        let changes = cx.subscribe(&editor, Self::on_editor_event);
        let cursor_moves = cx.observe(&editor, |this, editor, cx| {
            let cursor = editor.read(cx).cursor_position();
            let selected_range = editor.read(cx).selected_range();
            if cursor != this.last_cursor_position || selected_range != this.last_selected_range {
                this.last_cursor_position = cursor;
                this.last_selected_range = selected_range;
                cx.emit(TabEvent::Moved { edited: false });
            }
        });
        self._subscriptions.push(changes);
        self._subscriptions.push(cx.observe(&editor, |this, editor, cx| this.moved(&editor, cx)));
        self._subscriptions.push(cx.observe(&editor, |this, editor, cx| this.take_library_diagnostic_popover(&editor, cx)));
        let decorations = EditorDecorations::new(&editor, cx);
        decorations.set_agent(self.agent_marks.clone(), cx);
        self.decorations = Some(decorations);
        self._subscriptions.push(cursor_moves);
        self.watch_git_lines(&editor, cx);
        self.watch_runnable_tests(&editor, language(&self.name), cx);
        self.editor = Some(editor.clone());
        super::review::attach(self, &editor, cx);
        ask::attach(&editor, cx);
        self.refresh_preview(cx);
    }

    fn new_editor_state(&self, text: &str, readonly: bool, window: &mut Window, cx: &mut Context<Self>) -> Entity<EditorState> {
        let preferences = cx.try_global::<EditorPreferences>().cloned().unwrap_or_default();
        let indent = self.indent;
        let language = language(&self.name);
        cx.new(|cx| {
            let mut state = EditorState::new(window, cx)
                .line_number(true)
                .gutter_order([GutterColumn::FoldIcons, GutterColumn::LineNumbers, GutterColumn::Decorations, GutterColumn::Icons])
                .soft_wrap(preferences.wrap)
                .show_whitespaces(preferences.whitespace)
                .tab_size(TabSize { tab_size: indent.width, hard_tabs: indent.tabs })
                .default_value(text.to_owned())
                .cursor_surrounding_lines((!preferences.hide_sticky).then_some(3));
            if let Some(language) = language {
                state = state.language(language);
            }
            state.set_readonly(readonly, cx);
            state
        })
    }

    fn on_editor_event(&mut self, editor: Entity<EditorState>, event: &InputEvent, cx: &mut Context<Self>) {
        if let InputEvent::Change = event {
            self.revision += 1;
            let dirty = self.recovery.is_some() || editor.read(cx).value().as_ref() != self.base.text;
            self.set_dirty(dirty, cx);
            self.save_draft_later(cx);
            self.refresh_annotations_after_edit(cx);
            self.refresh_outline_later(Duration::from_millis(100), cx);
            self.refresh_preview(cx);
            super::review::changed(self, cx);
            cx.emit(TabEvent::Moved { edited: dirty });
        }
    }

    fn watch_git_lines(&mut self, editor: &Entity<EditorState>, cx: &mut Context<Self>) {
        let git = cx.new(|cx| GitLines::new(self.model.clone(), self.path.clone(), editor.clone(), cx));
        let repaint = cx.observe(&git, |this, git, cx| {
            if let Some(decor) = &this.decorations {
                decor.set_git(git.read(cx).ruler.clone().into_iter(), cx);
            }
            cx.notify();
        });
        self.git = Some((git, repaint));
    }

    fn watch_runnable_tests(&mut self, editor: &Entity<EditorState>, language: Option<&'static str>, cx: &mut Context<Self>) {
        let Some(language) = language else { return };
        let tab = cx.weak_entity();
        self.test_gutter = Some(cx.new(|cx| TestGutter::new(tab, self.model.clone(), self.path.clone(), language, editor.clone(), cx)));
    }

    pub(super) fn can_test_saved_file(&self, path: &str) -> bool {
        self.path == path && !self.dirty && !self.saving && !self.missing && self.conflict.is_none() && self.recovery.is_none()
            && matches!(self.load, Load::Text { truncated: false, .. })
    }

    fn fold(&mut self, folded: bool, cx: &mut Context<Self>) {
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| {
                let line = editor.cursor_position().line as usize;
                editor.set_folded(line, folded, cx);
            });
        }
    }

    fn fold_all(&mut self, folded: bool, cx: &mut Context<Self>) {
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| if folded { editor.fold_all(cx) } else { editor.unfold_all(cx) });
        }
    }

    fn moved(&mut self, editor: &Entity<EditorState>, cx: &mut Context<Self>) {
        if let Some(decor) = &mut self.decorations {
            decor.update(editor, self.revision, cx);
        }
        if self.sticky.caret(&self.symbols, editor, cx) {
            cx.notify();
        }
    }

    pub fn painted(&mut self, geometry: sticky::Geometry, cx: &mut Context<Self>) {
        let Some(editor) = self.editor.clone() else { return };
        let moved = self.sticky.set_geometry(geometry);
        if self.sticky.pick(&self.symbols, &editor, self.indent.width, cx) || moved {
            cx.notify();
        }
    }

    pub fn set_agent_marks(&mut self, ranges: Vec<std::ops::Range<usize>>, cx: &mut Context<Self>) {
        if let Some(decor) = &self.decorations {
            decor.set_agent(ranges.clone(), cx);
        }
        self.agent_marks = ranges;
    }

    fn set_dirty(&mut self, dirty: bool, cx: &mut Context<Self>) {
        self.text_dirty = dirty;
        self.refresh_dirty(cx);
    }

    fn board_dirty(&self, cx: &App) -> bool {
        self.board.as_ref().is_some_and(|(board, _)| board.read(cx).is_dirty())
    }

    fn update_read_only_locks(&mut self, cx: &mut Context<Self>) {
        let truncated = matches!(self.load, Load::Text { truncated: true, .. });
        let readonly = truncated || self.recovery.is_some() || self.board_dirty(cx);
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| editor.set_readonly(readonly, cx));
        }
        let stale = self.text_dirty || self.recovery.is_some();
        if let Some((board, _)) = &self.board {
            board.update(cx, |board, cx| board.set_read_only(stale, cx));
        }
    }

    fn refresh_dirty(&mut self, cx: &mut Context<Self>) {
        self.update_read_only_locks(cx);
        let dirty = self.text_dirty || self.board_dirty(cx);
        if self.dirty != dirty {
            self.dirty = dirty;
            cx.emit(TabEvent::Dirty(dirty));
            cx.notify();
        }
    }

    #[cfg(test)]
    pub fn text_locked(&self, cx: &App) -> bool {
        self.editor.as_ref().is_some_and(|editor| !editor.read(cx).is_editable())
    }

    #[cfg(test)]
    pub fn drawing(&self) -> Option<Entity<Board>> {
        self.board.as_ref().map(|(board, _)| board.clone())
    }

    fn drop_document(&mut self, cx: &mut Context<Self>) {
        self.document = None;
        self.board = None;
        self.refresh_dirty(cx);
    }

    fn watch_board(&mut self, view: Option<&AnyView>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(Ok(board)) = view.map(|view| view.clone().downcast::<Board>()) else { return };
        let mut was_dirty = false;
        let watch = cx.observe_in(&board, window, move |this, board, window, cx| {
            let dirty = board.read(cx).is_dirty();
            if dirty != was_dirty {
                was_dirty = dirty;
                this.refresh_dirty(cx);
                if !dirty {
                    this.adopt_saved_drawing(window, cx);
                }
            }
        });
        self.board = Some((board, watch));
        self.update_read_only_locks(cx);
    }

    fn adopt_saved_drawing(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let read = self.call("fileRead", json!({ "path": self.path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let Ok(disk) = read.await.and_then(parse::<Disk>) else { return };
            this.update_in(cx, |this, window, cx| {
                if this.text_dirty {
                    return;
                }
                this.base = disk.base();
                this.conflict = None;
                if let (false, Some(editor)) = (disk.binary, &this.editor) {
                    let text = disk.text.clone();
                    editor.update(cx, |editor, cx| editor.set_value(text, window, cx));
                    this.set_dirty(false, cx);
                }
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub fn text(&self, cx: &App) -> Option<String> {
        Some(self.editor.as_ref()?.read(cx).value().to_string())
    }

    pub fn editable(&self) -> bool {
        matches!(self.load, Load::Text { truncated: false, .. })
    }

    pub(super) fn editor_state(&self) -> Option<Entity<EditorState>> {
        self.editor.clone()
    }

    pub(super) fn language_server(&self) -> Option<(Entity<EditorState>, Rc<Client>)> {
        Some((self.editor.clone()?, self.lsp.clone()?))
    }

    pub(super) fn takes_edits(&self) -> bool {
        self.editable() && self.recovery.is_none() && self.conflict.is_none() && !self.missing
    }

    pub fn focus(&self, window: &mut Window, cx: &mut App) {
        match self.editor.as_ref().filter(|_| self.mode != Mode::Preview && matches!(self.load, Load::Text { .. })) {
            Some(editor) => editor.read(cx).focus_handle(cx).focus(window, cx),
            None => self.focus_handle.focus(window, cx),
        }
    }

    #[cfg(test)]
    pub fn diagnostic_count(&self, cx: &App) -> usize {
        self.editor.as_ref().and_then(|editor| editor.read(cx).diagnostics().map(|set| set.len())).unwrap_or(0)
    }

    #[cfg(test)]
    pub fn cursor_line(&self, cx: &App) -> Option<u32> {
        Some(self.editor.as_ref()?.read(cx).cursor_position().line + 1)
    }

    pub fn caret_report(&self, cx: &App) -> Option<super::editor_state_report::CaretReport> {
        let (line, column) = self.cursor_location(cx)?;
        let editor = self.editor.as_ref()?.read(cx);
        let selection = super::editor_state_report::selection_report(editor.text(), editor.selected_range(), &self.path);
        Some(super::editor_state_report::CaretReport { line, column, selection })
    }

    pub fn cursor_location(&self, cx: &App) -> Option<(u32, u32)> {
        let editor = self.editor.as_ref().filter(|_| !self.is_jump_pending && matches!(self.load, Load::Text { .. }))?;
        let cursor = editor.read(cx).cursor_position();
        Some((cursor.line + 1, cursor.character + 1))
    }

    pub fn go_to(&mut self, line: u32, column: u32, window: &mut Window, cx: &mut Context<Self>) {
        if self.mode == Mode::Preview {
            self.mode = Mode::Code;
        }
        if let Some(editor) = &self.editor {
            editor.update(cx, |editor, cx| {
                editor.set_cursor_position(Position::new(line.saturating_sub(1), column.saturating_sub(1)), window, cx)
            });
        }
        cx.notify();
    }

    pub fn open_go_to_line(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.editor.is_none() {
            return;
        }
        let ui_locale = self.ui_locale(cx);
        let input = cx.new(|cx| InputState::new(window, cx).placeholder(text::goto_placeholder(ui_locale)));
        let subscription = cx.subscribe_in(&input, window, |this, input, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => {
                if let Some((line, column)) = parse_line(&input.read(cx).value()) {
                    this.go_to_line_input = None;
                    this.go_to(line, column, window, cx);
                }
            }
            InputEvent::Blur => {
                this.go_to_line_input = None;
                cx.notify();
            }
            _ => {}
        });
        self._subscriptions.push(subscription);
        input.read(cx).focus_handle(cx).focus(window, cx);
        self.go_to_line_input = Some(input);
        cx.notify();
    }

    pub fn toggle_preview(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.previewable() {
            let mode = if self.mode == Mode::Preview { Mode::Code } else { Mode::Preview };
            self.set_mode(mode, window, cx);
        }
    }

    fn set_mode(&mut self, mode: Mode, window: &mut Window, cx: &mut Context<Self>) {
        self.mode = mode;
        self.refresh_preview(cx);
        self.focus(window, cx);
        cx.notify();
    }

    fn previewable(&self) -> bool {
        (is_markdown(&self.name) || has_external_preview(&self.name)) && matches!(self.load, Load::Text { .. })
    }

    pub(crate) fn refresh_preview(&mut self, cx: &mut Context<Self>) {
        if !is_markdown(&self.name) || (self.mode == Mode::Code && self.model.read(cx).store.ui.view != "agent") {
            return;
        }
        let Some(editor) = &self.editor else { return };
        let text = editor.read(cx).value();
        match &self.preview {
            Some(view) => view.update(cx, |view, cx| view.set_text(&text, cx)),
            None => self.preview = Some(MarkdownDocument::open(&self.path, editor.clone(), &self.model, cx)),
        }
    }

    fn refresh_git_marks(&mut self, cx: &mut Context<Self>) {
        let is_git_on = self.model.read(cx).store.snapshot.pointer("/features/git").and_then(Value::as_bool).unwrap_or(false);
        if !is_git_on || self.is_outside_workspace || !self.editable() {
            return;
        }
        if let Some((git, _)) = &self.git {
            git.update(cx, |git, cx| git.refresh(&self.path, cx));
        }
    }

}

fn parse<T: for<'a> Deserialize<'a>>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|error| error.to_string())
}

pub fn parse_line(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.trim().splitn(2, [':', ',']);
    let line = parts.next()?.trim().parse::<u32>().ok().filter(|line| *line > 0)?;
    let column = match parts.next() {
        Some(column) => column.trim().parse::<u32>().ok().filter(|column| *column > 0)?,
        None => 1,
    };
    Some((line, column))
}

#[cfg(test)]
mod tests {
    use super::file_kind::{has_external_preview, is_markdown};
    use crate::conversation::media::picture_format;
    use super::parse_line;

    #[test]
    fn line_numbers_and_kinds() {
        assert_eq!(parse_line("12"), Some((12, 1)));
        assert_eq!(parse_line(" 12:5 "), Some((12, 5)));
        assert_eq!(parse_line("3,2"), Some((3, 2)));
        assert_eq!(parse_line("0"), None);
        assert_eq!(parse_line("x"), None);
        assert!(is_markdown("README.MD") && !is_markdown("a.ts"));
        assert!(has_external_preview("flow.mmd") && has_external_preview("page.html") && has_external_preview("Plan.XLS") && !has_external_preview("a.rs"));
        assert!(picture_format("a.PNG").is_some() && picture_format("a.pdf").is_none());
    }
}
