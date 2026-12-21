use gpui_kit::component::input::{Escape, Redo};
use gpui_kit::*;
use serde_json::{Value, json};

use super::storage::Storage;
use super::*;

pub(super) fn init(cx: &mut App) {
    if cx.has_global::<EditorPreferences>() {
        return;
    }
    super::highlights::register_tsx_highlights();
    load_preferences(cx);
    cx.set_global(OpenRequests::default());
    cx.set_global(TestRuns::default());
    cx.bind_keys(commands::bindings());
    cx.set_global(recent::RecentRequest::default());
    review::init(cx);
    cx.bind_keys(screen_key_bindings());
    references::bind(cx);
    call_hierarchy::bind(cx);
    rename::bind(cx);
}

fn load_preferences(cx: &mut App) {
    let storage = Storage::default();
    let saved_editor_preferences = storage.get("codebun.editor");
    let flag = |saved_preferences: &Value, key: &str| saved_preferences.get(key).and_then(Value::as_bool).unwrap_or(false);
    cx.set_global(EditorPreferences {
        scopes: Rc::new(serde_json::from_value(saved_editor_preferences["scopes"].clone()).unwrap_or_default()),
        wrap: flag(&saved_editor_preferences, "wrap"),
        whitespace: flag(&saved_editor_preferences, "whitespace"),
        format_on_save: flag(&saved_editor_preferences, "formatOnSave"),
        hide_sticky: flag(&saved_editor_preferences, "hideSticky"),
        hide_blame: flag(&saved_editor_preferences, "hideBlame"),
        hide_error_lens: flag(&saved_editor_preferences, "hideErrorLens"),
        code_lens: flag(&saved_editor_preferences, "codeLens"),
        inlay_hints: flag(&saved_editor_preferences, "inlayHints"),
    });
    let saved_explorer_preferences = storage.get("codebun.explorer");
    cx.set_global(ExplorerPreferences { follow_active: flag(&saved_explorer_preferences, "followActive"), preview_tabs: flag(&saved_explorer_preferences, "previewTabs") });
}

fn screen_key_bindings() -> Vec<KeyBinding> {
    vec![
        KeyBinding::new("ctrl-s", Save, Some("Files")),
        KeyBinding::new("ctrl-shift-s", SaveAs, Some("Files")),
        KeyBinding::new("ctrl-w", CloseTab, Some("Files")),
        KeyBinding::new("escape", Escape, Some("CloseQuestion")),
        KeyBinding::new("alt-z", ToggleWrap, Some("Files")),
        KeyBinding::new("ctrl-shift-t", ReopenTab, Some("Files")),
        KeyBinding::new("ctrl-tab", NextTab, Some("Files")),
        KeyBinding::new("ctrl-pagedown", NextTab, Some("Files")),
        KeyBinding::new("ctrl-shift-tab", PreviousTab, Some("Files")),
        KeyBinding::new("ctrl-pageup", PreviousTab, Some("Files")),
        KeyBinding::new("ctrl-\\", SplitEditor, Some("Files")),
        KeyBinding::new("ctrl-g", GotoLine, Some("Files")),
        KeyBinding::new("ctrl-alt-o", GotoSymbol, Some("Files")),
        KeyBinding::new("ctrl-shift-f", SearchProject, Some("Files")),
        KeyBinding::new("alt-r", search::ToggleRegex, Some("ProjectSearch")),
        KeyBinding::new("alt-c", search::ToggleCase, Some("ProjectSearch")),
        KeyBinding::new("f12", GoDefinition, Some("Files")),
        KeyBinding::new("ctrl-space", Complete, Some("Files")),
        KeyBinding::new("ctrl-k ctrl-i", Hover, Some("Files")),
        KeyBinding::new("shift-alt-f", FormatDocument, Some("Files")),
        KeyBinding::new("ctrl-shift-[", Fold, Some("Files")),
        KeyBinding::new("ctrl-shift-]", Unfold, Some("Files")),
        KeyBinding::new("ctrl-{", Fold, Some("Files")),
        KeyBinding::new("ctrl-}", Unfold, Some("Files")),
        KeyBinding::new("ctrl-alt-[", FoldAll, Some("Files")),
        KeyBinding::new("ctrl-alt-]", UnfoldAll, Some("Files")),
        KeyBinding::new("ctrl-alt--", GoBack, Some("Files")),
        KeyBinding::new("ctrl-shift--", GoForward, Some("Files")),
        KeyBinding::new("ctrl-_", GoForward, Some("Files")),
        KeyBinding::new("ctrl-e", RecentFiles, Some("Files")),
        KeyBinding::new("ctrl-e", RecentFiles, Some("Files > Input")),
        KeyBinding::new("ctrl-shift-e", RecentPlaces, Some("Files")),
        KeyBinding::new("ctrl-shift-e", RecentPlaces, Some("Files > Input")),
        KeyBinding::new("ctrl-e", RecentFiles, Some("Recent > Input")),
        KeyBinding::new("ctrl-shift-e", RecentPlaces, Some("Recent > Input")),
        KeyBinding::new("ctrl-shift-z", Redo, Some("Input")),
    ]
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct EditorPreferences {
    pub(super) scopes: Rc<std::collections::BTreeMap<String, super::editor::options::Overrides>>,
    pub wrap: bool,
    pub whitespace: bool,
    pub format_on_save: bool,
    pub hide_sticky: bool,
    pub hide_blame: bool,
    pub hide_error_lens: bool,
    pub code_lens: bool,
    pub inlay_hints: bool,
}

impl Global for EditorPreferences {}

pub fn set_editor_preferences(cx: &mut App, change: impl FnOnce(&mut EditorPreferences)) {
    init(cx);
    let mut preferences = cx.global::<EditorPreferences>().clone();
    change(&mut preferences);
    Storage::default().set_best_effort(
        "codebun.editor",
        &json!({
            "wrap": preferences.wrap,
            "scopes": preferences.scopes.as_ref(),
            "whitespace": preferences.whitespace,
            "formatOnSave": preferences.format_on_save,
            "hideSticky": preferences.hide_sticky,
            "hideBlame": preferences.hide_blame,
            "hideErrorLens": preferences.hide_error_lens,
            "codeLens": preferences.code_lens,
            "inlayHints": preferences.inlay_hints,
        }),
    );
    cx.set_global(preferences);
}

pub(super) fn toggle_wrap(cx: &mut App) {
    set_editor_preferences(cx, |preferences| preferences.wrap = !preferences.wrap);
}

#[derive(Clone, Debug, Default, PartialEq)]
pub struct ExplorerPreferences {
    pub follow_active: bool,
    pub preview_tabs: bool,
}

impl Global for ExplorerPreferences {}

pub(super) fn set_explorer_preferences(cx: &mut App, change: fn(&mut ExplorerPreferences)) {
    let mut preferences = cx.global::<ExplorerPreferences>().clone();
    change(&mut preferences);
    Storage::default().set_best_effort("codebun.explorer", &json!({ "followActive": preferences.follow_active, "previewTabs": preferences.preview_tabs }));
    cx.set_global(preferences);
}
