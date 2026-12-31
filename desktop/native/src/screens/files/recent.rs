use crate::design::WindowScope;
use std::collections::HashMap;
use std::ops::Range;

use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::highlighter::SyntaxHighlighter;
use gpui_kit::component::input::{InputEvent, InputState, MoveDown, MoveUp, Rope};
use gpui_kit::component::{Selectable as _, Sizable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::model::{basename, dirname, language, path_after_move, relative, abbreviate_home};
use super::navigation::Location;
use super::ui::{file_icon, frame};
use super::{Files, RecentFiles, RecentPlaces};
use crate::design::kit;
use crate::host::model::Model;
use crate::design::fuzzy::fuzzy;
use crate::design::theme::Theme;

const MAX_RECENT_FILES: usize = 50;
const MAX_RECENT_PLACES: usize = 30;
const SNIPPET_CONTEXT_LINES: u32 = 2;
const MAX_SNIPPET_LINE_CHARS: usize = 160;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Place {
    #[serde(flatten)]
    pub at: Location,
    #[serde(default)]
    pub edited: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct Recent {
    pub files: Vec<String>,
    pub places: Vec<Place>,
}

impl Recent {
    pub fn record_file(&mut self, path: &str) -> bool {
        if self.files.first().is_some_and(|first| first == path) {
            return false;
        }
        self.files.retain(|file| file != path);
        self.files.insert(0, path.to_owned());
        self.files.truncate(MAX_RECENT_FILES);
        true
    }

    pub fn record_place(&mut self, at: Location, edited: bool) -> bool {
        let mut was_edited_nearby = false;
        self.places.retain(|place| {
            let is_near = place.at.is_near(&at);
            was_edited_nearby |= is_near && place.edited;
            !is_near
        });
        self.places.insert(0, Place { at, edited: edited || was_edited_nearby });
        self.places.truncate(MAX_RECENT_PLACES);
        edited && !was_edited_nearby
    }

    pub fn renamed(&mut self, from: &str, to: &str) {
        for path in self.files.iter_mut().chain(self.places.iter_mut().map(|place| &mut place.at.path)) {
            *path = path_after_move(path, from, to);
        }
    }
}

fn snippet(text: &str, line: u32) -> (u32, String) {
    let first = line.saturating_sub(SNIPPET_CONTEXT_LINES).max(1);
    let lines: Vec<&str> = text.lines().skip(first as usize - 1).take((line + SNIPPET_CONTEXT_LINES + 1).saturating_sub(first) as usize).collect();
    let indent = lines
        .iter()
        .filter(|line| !line.trim().is_empty())
        .map(|line| line.len() - line.trim_start_matches([' ', '\t']).len())
        .min()
        .unwrap_or(0);
    let trimmed_lines: Vec<String> = lines.iter().map(|line| line.get(indent..).unwrap_or("").trim_end().chars().take(MAX_SNIPPET_LINE_CHARS).collect()).collect();
    (first, trimmed_lines.join("\n"))
}

struct Snippet {
    first: u32,
    text: SharedString,
    styles: Vec<(Range<usize>, HighlightStyle)>,
}

fn highlighted_snippet(path: &str, text: &str, line: u32, cx: &App) -> Snippet {
    let (first, text) = snippet(text, line);
    let styles = language(basename(path)).map_or_else(Vec::new, |language| {
        let rope = Rope::from_str(&text);
        let mut highlighter = SyntaxHighlighter::new(language);
        highlighter.update(None, &rope, None);
        highlighter.styles(&(0..text.len()), &*gpui_kit::component::Theme::global(cx).highlight_theme)
    });
    Snippet { first, text: text.into(), styles }
}

#[derive(Default)]
pub struct RecentRequest(pub Option<bool>);

impl Global for RecentRequest {}

struct PopupLocations {
    places: Vec<Place>,
    snippets: Vec<Option<Snippet>>,
    missing_paths: Vec<String>,
}

struct RecentFileList {
    files: Vec<String>,
    locations: PopupLocations,
    has_active_file: bool,
    show_locations: bool,
    input: Entity<InputState>,
}

impl Files {
    fn recent_key(&self) -> String {
        format!("codebun.files.recent.{}", self.workspace)
    }

    pub(super) fn load_recent(&mut self) {
        self.navigation = Default::default();
        self.navigation.recent = serde_json::from_value(self.storage.get(&self.recent_key())).unwrap_or_default();
    }

    pub(super) fn save_recent(&self) {
        self.storage.set_best_effort(&self.recent_key(), &serde_json::to_value(&self.navigation.recent).unwrap_or_default());
    }

    pub(super) fn take_recent_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if cx.global::<RecentRequest>().0.is_none() {
            return;
        }
        if let Some(places) = cx.global_mut::<RecentRequest>().0.take() {
            cx.defer_in(window, move |this, window, cx| this.show_popup(places, window, cx));
        }
    }

    pub(super) fn show_popup(&mut self, show_locations: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.record_cursor(false, cx);
        self.save_recent();
        let ui_locale = self.ui_locale(cx);
        let active_path = self.panes.active_tab();
        let files = self.recent_popup_files(active_path);
        let locations = self.recent_popup_places(cx);
        let input = cx.new(|cx| {
            InputState::new(window, cx).placeholder(crate::design::i18n::pick(ui_locale, "Filtrar por nome ou código", "Filter by name or code"))
        });
        let popup = self.create_recent_popup(
            RecentFileList { files, locations, has_active_file: active_path.is_some(), show_locations, input: input.clone() },
            ui_locale,
            cx,
        );
        open_recent_dialog(popup, input, ui_locale, WindowScope { window, cx });
    }

    fn recent_popup_files(&self, active_path: Option<&str>) -> Vec<String> {
        let mut files: Vec<String> = self.navigation.recent.files.iter().filter(|path| self.exists(path)).cloned().collect();
        if let Some(active_path) = active_path {
            files.retain(|path| path != active_path);
            files.insert(0, active_path.to_owned());
        }
        files
    }

    fn recent_popup_places(&self, cx: &App) -> PopupLocations {
        let existing_places: Vec<Place> = self.navigation.recent.places.iter().filter(|place| self.exists(&place.at.path)).cloned().collect();
        let open_texts: HashMap<String, String> = existing_places
            .iter()
            .filter_map(|place| Some((place.at.path.clone(), self.tabs.get(&place.at.path)?.read(cx).text(cx)?)))
            .collect();
        let missing_paths: Vec<String> = {
            let mut paths: Vec<String> = existing_places.iter().map(|place| place.at.path.clone()).filter(|path| !open_texts.contains_key(path)).collect();
            paths.sort();
            paths.dedup();
            paths
        };
        let snippets = existing_places.iter().map(|place| open_texts.get(&place.at.path).map(|text| highlighted_snippet(&place.at.path, text, place.at.line, cx))).collect();
        PopupLocations { places: existing_places, snippets, missing_paths }
    }

    fn create_recent_popup(
        &self,
        RecentFileList { files, locations, has_active_file, show_locations, input }: RecentFileList,
        ui_locale: &'static str,
        cx: &mut Context<Self>,
    ) -> Entity<Popup> {
        let PopupLocations { places, snippets, missing_paths } = locations;
        let owner = cx.entity();
        let model = self.model.clone();
        let root = self.active_root.clone();
        cx.new(|cx| {
            let subscription = cx.subscribe(&input, |this: &mut Popup, _, event: &InputEvent, cx| match event {
                InputEvent::Change => {
                    this.selected = this.initial_selection(cx);
                    this.scroll.scroll_to_item(this.selected);
                    cx.notify();
                }
                _ => {}
            });
            let mut popup = Popup {
                owner: owner.clone(),
                input: input.clone(),
                files,
                places,
                snippets,
                has_active_file,
                locations: show_locations,
                only_edited: false,
                selected: 0,
                root,
                ui_locale,
                scroll: ScrollHandle::new(),
                _subscription: subscription,
            };
            popup.selected = popup.initial_selection(cx);
            popup.read_missing(missing_paths, &model, cx);
            popup
        })
    }
}

fn open_recent_dialog(
    popup: Entity<Popup>,
    input: Entity<InputState>,
    ui_locale: &'static str,
    WindowScope { window, cx }: WindowScope<'_, App>,
) {
    let theme = Theme::global(cx).clone();
    window.open_dialog(cx, move |dialog, window, cx| {
        let focus = input.focus_handle(cx);
        window.defer(cx, move |window, cx| focus.focus(window, cx));
        let title = if popup.read(cx).locations {
            crate::design::i18n::pick(ui_locale, "Lugares recentes", "Recent locations")
        } else {
            crate::design::i18n::pick(ui_locale, "Arquivos recentes", "Recent files")
        };
        let popup_on_enter = popup.clone();
        frame(dialog, title, if popup.read(cx).locations { 640. } else { 480. }, &theme)
            .on_ok(move |_, window, cx| {
                popup_on_enter.update(cx, |popup, cx| popup.choose(popup.selected, window, cx));
                false
            })
            .child(popup.clone())
    });
}

struct Popup {
    owner: Entity<Files>,
    input: Entity<InputState>,
    files: Vec<String>,
    places: Vec<Place>,
    snippets: Vec<Option<Snippet>>,
    has_active_file: bool,
    locations: bool,
    only_edited: bool,
    selected: usize,
    root: String,
    ui_locale: &'static str,
    scroll: ScrollHandle,
    _subscription: Subscription,
}

struct RecentPosition {
    at: usize,
    index: usize,
    selected: bool,
}

impl Popup {
    fn read_missing(&mut self, paths: Vec<String>, model: &Entity<Model>, cx: &mut Context<Self>) {
        for path in paths {
            let read = model.read(cx).call("fileRead", json!({ "path": path }), cx);
            cx.spawn(async move |this, cx| {
                let Ok(disk) = read.await else { return };
                let Some(text) = disk.get("text").and_then(Value::as_str).filter(|_| disk["binary"] != true) else { return };
                this.update(cx, |this, cx| {
                    for (index, place) in this.places.iter().enumerate() {
                        if place.at.path == path {
                            this.snippets[index] = Some(highlighted_snippet(&path, text, place.at.line, cx));
                        }
                    }
                    cx.notify();
                })
                .ok();
            })
            .detach();
        }
    }

    fn visible_rows(&self, cx: &App) -> Vec<usize> {
        let query = self.input.read(cx).value().trim().to_owned();
        if self.locations {
            let lowercase_query = query.to_lowercase();
            return (0..self.places.len())
                .filter(|&index| !self.only_edited || self.places[index].edited)
                .filter(|&index| {
                    fuzzy(&query, relative(&self.places[index].at.path, &self.root)) > 0
                        || self.snippets[index].as_ref().is_some_and(|snippet| snippet.text.to_lowercase().contains(&lowercase_query))
                })
                .collect();
        }
        let mut found: Vec<(usize, usize)> = (0..self.files.len())
            .map(|index| (fuzzy(&query, relative(&self.files[index], &self.root)) + fuzzy(&query, basename(&self.files[index])), index))
            .filter(|(score, _)| *score > 0)
            .collect();
        if !query.is_empty() {
            found.sort_by_key(|(score, _)| std::cmp::Reverse(*score));
        }
        found.into_iter().map(|(_, index)| index).collect()
    }

    fn initial_selection(&self, cx: &App) -> usize {
        usize::from(!self.locations && self.has_active_file && self.input.read(cx).value().trim().is_empty() && self.files.len() > 1)
    }

    fn step(&mut self, by: isize, cx: &mut Context<Self>) {
        let count = self.visible_rows(cx).len() as isize;
        if count > 0 {
            self.selected = (self.selected as isize + by).rem_euclid(count) as usize;
            self.scroll.scroll_to_item(self.selected);
            cx.notify();
        }
    }

    fn show(&mut self, locations: bool, only_edited: bool, cx: &mut Context<Self>) {
        self.locations = locations;
        self.only_edited = only_edited;
        self.selected = self.initial_selection(cx);
        self.scroll.scroll_to_item(self.selected);
        cx.notify();
    }

    fn choose(&mut self, at: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(&index) = self.visible_rows(cx).get(at) else { return };
        let (path, position) = if self.locations {
            let place = &self.places[index].at;
            (place.path.clone(), Some((place.line, place.column)))
        } else {
            (self.files[index].clone(), None)
        };
        window.close_dialog(cx);
        let owner = self.owner.clone();
        window.defer(cx, move |window, cx| owner.update(cx, |files, cx| files.jump(path, position, window, cx)));
    }

    fn folder(&self, path: &str) -> String {
        let folder = dirname(path);
        if folder == self.root { String::new() } else { abbreviate_home(relative(folder, &self.root)) }
    }

    fn row(
        &self,
        RecentPosition { at, index, selected }: RecentPosition,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let path = if self.locations { &self.places[index].at.path } else { &self.files[index] };
        let name = basename(path).to_owned();
        let head = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .h(theme.control.sm)
            .child(file_icon(&name, theme.icon.sm, theme))
            .child(div().flex_shrink_0().max_w(px(280.)).truncate().font_family(theme.mono.clone()).child(match self.locations {
                true => format!("{name}:{}", self.places[index].at.line),
                false => name.clone(),
            }))
            .child(div().flex_1().min_w_0().truncate().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(self.folder(path)))
            .when(self.locations && self.places[index].edited, |this| this.child(kit::icon("Pencil", theme.icon.xs, theme.warning)));
        let code = self.locations.then(|| self.snippets[index].as_ref()).flatten().map(|snippet| snippet_preview(snippet, theme));
        div()
            .id(("recent-row", at))
            .relative()
            .role(Role::Button)
            .aria_label(abbreviate_home(path))
            .flex()
            .flex_col()
            .flex_shrink_0()
            .px(px(8.))
            .rounded(theme.radius_md)
            .cursor_pointer()
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .hover(|style| style.bg(theme.hover))
            .when(selected, |this| this.bg(theme.chrome).child(super::ui::selection_marker(theme)))
            .active(|style| style.bg(theme.active))
            .child(head)
            .children(code)
            .on_click(cx.listener(move |this, _, window, cx| this.choose(at, window, cx)))
    }
}

fn snippet_preview(snippet: &Snippet, theme: &Theme) -> Div {
    let lines = snippet.text.split('\n').count() as u32;
    div()
        .flex()
        .gap(px(8.))
        .px(px(8.))
        .py(px(4.))
        .mb(px(6.))
        .overflow_hidden()
        .rounded(theme.radius_sm)
        .bg(theme.surface)
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .whitespace_nowrap()
        .child(div().flex().flex_col().items_end().flex_shrink_0().min_w(px(28.)).text_color(theme.subtle).children(
            (snippet.first..snippet.first + lines).map(|line| div().child(line.to_string())),
        ))
        .child(div().min_w_0().child(StyledText::new(snippet.text.clone()).with_highlights(snippet.styles.clone())))
}

fn mode_chip(id: &'static str, label: &'static str, is_active: bool, theme: &Theme) -> Button {
    Button::new(id)
        .label(label)
        .ghost()
        .small()
        .h(theme.control.xs)
        .selected(is_active)
        .toggled(is_active)
}

impl Popup {
    fn mode_filters(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let ui_locale = self.ui_locale;
        let (locations, only_edited) = (self.locations, self.only_edited);
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(
                mode_chip("recent-files", crate::design::i18n::pick(ui_locale, "Arquivos", "Files"), !locations, theme)
                    .on_click(cx.listener(move |this, _, _, cx| this.show(false, only_edited, cx))),
            )
            .child(
                mode_chip("recent-places", crate::design::i18n::pick(ui_locale, "Lugares", "Locations"), locations, theme)
                    .on_click(cx.listener(move |this, _, _, cx| this.show(true, only_edited, cx))),
            )
            .child(div().flex_1())
            .when(locations, |this| {
                this.child(
                    mode_chip("recent-edited", crate::design::i18n::pick(ui_locale, "Só editados", "Edited only"), only_edited, theme)
                        .on_click(cx.listener(move |this, _, _, cx| this.show(true, !only_edited, cx))),
                )
            })
    }

    fn empty_message(&self, cx: &App) -> &'static str {
        let ui_locale = self.ui_locale;
        if !self.input.read(cx).value().trim().is_empty() {
            crate::design::i18n::pick(ui_locale, "Nada encontrado.", "Nothing found.")
        } else if self.only_edited && self.locations {
            crate::design::i18n::pick(ui_locale, "Nenhum lugar editado ainda.", "No edited places yet.")
        } else {
            crate::design::i18n::pick(ui_locale, "Nada recente ainda.", "Nothing recent yet.")
        }
    }
}

impl Render for Popup {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let shown = self.visible_rows(cx);
        let active = self.selected.min(shown.len().saturating_sub(1));
        let chips = self.mode_filters(&theme, cx);
        let empty = shown.is_empty().then(|| self.empty_message(cx));
        let rows: Vec<Stateful<Div>> = shown
            .into_iter()
            .enumerate()
            .map(|(at, index)| self.row(RecentPosition { at, index, selected: at == active }, &theme, cx))
            .collect();
        div()
            .key_context("Recent")
            .flex()
            .flex_col()
            .gap(px(8.))
            .capture_action(cx.listener(|this, _: &MoveUp, _, cx| this.step(-1, cx)))
            .capture_action(cx.listener(|this, _: &MoveDown, _, cx| this.step(1, cx)))
            .on_action(cx.listener(|this, _: &RecentFiles, _, cx| this.step(1, cx)))
            .on_action(cx.listener(|this, _: &RecentPlaces, _, cx| this.show(!this.locations, this.only_edited, cx)))
            .child(kit::search_input(&self.input, &theme))
            .child(chips)
            .child(
                div()
                    .id("recent-results")
                    .flex()
                    .flex_col()
                    .max_h(px(if self.locations { 420. } else { 320. }))
                    .overflow_y_scroll()
                    .track_scroll(&self.scroll)
                    .children(rows),
            )
            .when_some(empty, |this, message| this.child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(message)))
    }
}

#[cfg(test)]
mod tests {
    use super::{MAX_RECENT_FILES, MAX_RECENT_PLACES, Recent, snippet};
    use crate::screens::files::navigation::Location;

    fn at(path: &str, line: u32) -> Location {
        Location { path: path.into(), line, column: 1 }
    }

    #[test]
    fn files_are_newest_first_and_places_merge() {
        let mut recent = Recent::default();
        for index in 0..MAX_RECENT_FILES + 5 {
            assert!(recent.record_file(&format!("f{index}")));
        }
        assert!(recent.record_file("f10"));
        assert!(!recent.record_file("f10"));
        assert_eq!((recent.files.len(), recent.files[0].as_str()), (MAX_RECENT_FILES, "f10"));

        assert!(recent.record_place(at("a", 5), true));
        assert!(!recent.record_place(at("a", 100), false));
        assert!(!recent.record_place(at("a", 8), false));
        let lines: Vec<(u32, bool)> = recent.places.iter().map(|place| (place.at.line, place.edited)).collect();
        assert_eq!(lines, [(8, true), (100, false)]);
        for index in 0..MAX_RECENT_PLACES as u32 + 5 {
            recent.record_place(at("b", index * 100), false);
        }
        assert_eq!(recent.places.len(), MAX_RECENT_PLACES);
        recent.renamed("b", "c");
        assert_eq!(recent.places[0].at.path, "c");
        let restored: Recent = serde_json::from_value(serde_json::to_value(&recent).unwrap()).unwrap();
        assert_eq!(restored.places, recent.places);
    }

    #[test]
    fn a_snippet_is_the_lines_around_without_their_indent() {
        let text = "a\n    b\n      c\n\n    d\ne\nf\n";
        assert_eq!(snippet(text, 3), (1, "a\n    b\n      c\n\n    d".to_owned()));
        assert_eq!(snippet("x\n    y\n      z\n    w\n    v\n    u\n", 4), (2, "y\n  z\nw\nv\nu".to_owned()));
        assert_eq!(snippet(text, 1), (1, "a\n    b\n      c".to_owned()));
        assert_eq!(snippet(text, 99).1, "");
    }
}
