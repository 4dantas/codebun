use crate::design::WindowScope;
use std::collections::HashMap;
use std::ops::Range;
use std::time::Duration;

use gpui_kit::component::input::{Rope, RopeExt as _};
use gpui_kit::component::notification::Notification;
use gpui_kit::component::WindowExt as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use lsp_types::Position;
use serde_json::{Value, json};

use super::lsp::{lsp_position, offset_of_lsp_position, uri_path};
use super::model::{basename, relative};
use super::ui::file_icon;
use super::{FileTab, Files};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

actions!(references, [Previous, Next, Confirm, Dismiss, FindReferences]);

#[derive(Action, Clone, PartialEq)]
#[action(namespace = references, no_json)]
pub(super) struct LensReferences {
    path: String,
    position: Position,
    locations: Option<Vec<Value>>,
}

impl LensReferences {
    pub(super) fn new(path: String, position: Position, command: &Value) -> Self {
        let locations = command["arguments"][2].as_array().map(|locations| {
            locations.iter().filter_map(|location| {
                let path = uri_path(location["uri"].as_str()?)?;
                Some(json!({"path": path, "range": location["range"]}))
            }).collect()
        });
        Self { path, position, locations }
    }
}

pub(super) fn bind(cx: &mut App) {
    cx.bind_keys([
        KeyBinding::new("shift-f12", FindReferences, Some("Files")),
        KeyBinding::new("up", Previous, Some("References")),
        KeyBinding::new("down", Next, Some("References")),
        KeyBinding::new("enter", Confirm, Some("References")),
        KeyBinding::new("escape", Dismiss, Some("References")),
    ]);
}

#[derive(Clone, Debug, PartialEq)]
pub struct Place {
    pub path: String,
    line: u32,
    start: u32,
    end: u32,
    text: String,
}

fn places(found: &[Value]) -> Vec<Place> {
    let number = |coordinate: &Value| coordinate.as_u64().unwrap_or(0) as u32;
    let mut sorted: Vec<Place> = found
        .iter()
        .filter_map(|location| {
            let range = &location["range"];
            let (line, start) = (number(&range["start"]["line"]), number(&range["start"]["character"]));
            let end = match number(&range["end"]["line"]) == line {
                true => number(&range["end"]["character"]),
                false => u32::MAX,
            };
            Some(Place { path: location["path"].as_str()?.to_owned(), line, start, end, text: String::new() })
        })
        .collect();
    let mut order: HashMap<String, usize> = HashMap::new();
    for place in &sorted {
        let next = order.len();
        order.entry(place.path.clone()).or_insert(next);
    }
    sorted.sort_by_key(|place| (order[&place.path], place.line, place.start));
    sorted.dedup();
    sorted
}

pub(super) fn byte_of_utf16_column(line: &str, column: u32) -> usize {
    let mut units = 0;
    line.char_indices()
        .find(|(_, c)| {
            let here = units >= column;
            units += c.len_utf16() as u32;
            here
        })
        .map_or(line.len(), |(at, _)| at)
}

pub(super) fn snippet(line: &str, start: u32, end: u32) -> (String, Range<usize>) {
    let indent = line.len() - line.trim_start().len();
    let shown = line.trim().to_owned();
    let clamp = |column| byte_of_utf16_column(line, column).saturating_sub(indent).min(shown.len());
    let range = clamp(start)..clamp(end);
    (shown, range)
}

fn fill_reference_lines(places: Vec<Place>, texts: HashMap<String, String>) -> Vec<Place> {
    let ropes: HashMap<&String, Rope> = texts.iter().map(|(path, text)| (path, Rope::from(text.as_str()))).collect();
    places
        .into_iter()
        .map(|mut place| {
            if let Some(rope) = ropes.get(&place.path).filter(|rope| (place.line as usize) < rope.lines_len()) {
                place.text = rope.slice_line(place.line as usize).to_string();
            }
            place
        })
        .collect::<Vec<_>>()
}

pub(super) fn notify_no_language_server(ui_locale: &'static str, window: &mut Window, cx: &mut App) {
    let message = pick(
        ui_locale,
        "Sem servidor de linguagem neste arquivo. Use Ctrl+D ou a busca (Ctrl+Shift+F).",
        "No language server for this file. Use Ctrl+D or search (Ctrl+Shift+F).",
    );
    window.push_notification(crate::design::key_badge::key_notice(message), cx);
}

pub struct References {
    symbol: String,
    places: Option<Vec<Place>>,
    selected: usize,
    origin: (String, u32, u32),
    focus: FocusHandle,
    scroll: ScrollHandle,
    pending_preview: Option<Task<()>>,
    lookup_task: Option<Task<()>>,
}

struct ReferenceEntry<'a> {
    index: usize,
    place: &'a Place,
    is_selected: bool,
}

impl Files {
    pub(super) fn find_references(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.active() else { return };
        self.show_references(tab, None, window, cx);
    }

    pub(super) fn find_lens_references(&mut self, lens: &LensReferences, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tabs.get(&lens.path).cloned() else { return };
        self.show_references(tab, Some(lens), window, cx);
    }

    fn show_references(&mut self, tab: Entity<FileTab>, lens: Option<&LensReferences>, window: &mut Window, cx: &mut Context<Self>) {
        let locale = self.model.read(cx).store.locale();
        let Some((editor, client)) = tab.read(cx).language_server() else {
            notify_no_language_server(locale, window, cx);
            return;
        };
        let editor_state = editor.read(cx);
        let text = editor_state.text();
        let at = lens.map_or_else(|| editor_state.cursor(), |lens| {
            offset_of_lsp_position(text, u64::from(lens.position.line), u64::from(lens.position.character))
        });
        let position = text.offset_to_position(at);
        let (line, character) = lsp_position(text, at);
        let text = text.to_string();
        let symbol = super::rename::word_at(&text, at).map(|(_, word)| word).unwrap_or_default();
        let path = tab.read(cx).path.clone();
        let reply = match lens.and_then(|lens| lens.locations.clone()) {
            Some(locations) => Task::ready(Ok(Value::Array(locations))),
            None => {
                client.sync(&text, cx);
                client.request("references", json!({ "path": path, "line": line, "character": character, "includeDeclaration": lens.is_none() }), cx)
            }
        };
        self.open_references(symbol, (path, position.line + 1, position.character + 1), reply, WindowScope { window, cx });
    }

    fn open_references(
        &mut self,
        symbol: String,
        origin: (String, u32, u32),
        reply: Task<Result<Value, String>>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        let focus = cx.focus_handle();
        focus.focus(window, cx);
        let lookup_task = self.load_references(reply, window, cx);
        self.call_hierarchy = None;
        self.references = Some(References {
            symbol,
            places: None,
            selected: 0,
            origin,
            focus,
            scroll: ScrollHandle::new(),
            pending_preview: None,
            lookup_task: Some(lookup_task),
        });
        cx.notify();
    }

    fn load_references(
        &self,
        reply: Task<Result<Value, String>>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) -> Task<()> {
        let open_texts = self.open_tab_texts(cx);
        let model = self.model.clone();
        cx.spawn_in(window, async move |this, cx| {
            let found = match reply.await {
                Ok(locations_json) => places(locations_json.as_array().map_or(&[][..], Vec::as_slice)),
                Err(error) => {
                    this.update_in(cx, |this, window, cx| {
                        window.push_notification(Notification::error(error), cx);
                        this.close_references(false, window, cx);
                    })
                    .ok();
                    return;
                }
            };
            let mut texts = open_texts;
            for place in &found {
                if texts.contains_key(&place.path) {
                    continue;
                }
                let Ok(read) = cx.update(|_, cx| model.read(cx).call("fileRead", json!({ "path": place.path }), cx)) else { return };
                let text = read.await.ok().and_then(|disk| disk["text"].as_str().map(str::to_owned)).unwrap_or_default();
                texts.insert(place.path.clone(), text);
            }
            let found = cx
                .background_executor()
                .spawn(async move { fill_reference_lines(found, texts) })
                .await;
            this.update(cx, |this, cx| {
                if let Some(references) = &mut this.references {
                    references.places = Some(found);
                    cx.notify();
                }
            })
            .ok();
        })
    }

    pub(super) fn show_place(
        &mut self,
        (path, line, column): (String, u32, u32),
        preview: bool,
        keys: Option<FocusHandle>,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) -> Task<()> {
        self.open(vec![path.clone()], preview, window, cx);
        let Some(tab) = self.tabs.get(&path).cloned() else { return Task::ready(()) };
        cx.spawn_in(window, async move |_, cx| {
            for _ in 0..50 {
                if cx.update(|_, cx| tab.read(cx).text(cx).is_some()).unwrap_or(false) {
                    tab.update_in(cx, |tab, window, cx| {
                        tab.go_to(line, column, window, cx);
                        match &keys {
                            Some(keys) => keys.focus(window, cx),
                            None => tab.focus(window, cx),
                        }
                    })
                    .ok();
                    return;
                }
                cx.background_executor().timer(Duration::from_millis(100)).await;
            }
        })
    }

    fn place_target(&self, index: usize) -> Option<(String, u32, u32)> {
        let place = self.references.as_ref()?.places.as_ref()?.get(index)?;
        let column = place.text[..byte_of_utf16_column(&place.text, place.start)].chars().count() as u32 + 1;
        Some((place.path.clone(), place.line + 1, column))
    }

    fn step_reference(&mut self, by: isize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(references) = &mut self.references else { return };
        let count = references.places.as_ref().map_or(0, Vec::len) as isize;
        if count == 0 {
            return;
        }
        let next = (references.selected as isize + by).rem_euclid(count) as usize;
        self.preview_reference(next, window, cx);
    }

    fn preview_reference(&mut self, index: usize, window: &mut Window, cx: &mut Context<Self>) {
        let Some(target) = self.place_target(index) else { return };
        let Some(references) = &mut self.references else { return };
        references.selected = index;
        let keys = references.focus.clone();
        let places = references.places.as_deref().unwrap_or_default();
        let headings = 1 + places[..=index].windows(2).filter(|pair| pair[0].path != pair[1].path).count();
        references.scroll.scroll_to_item(index + headings);
        keys.focus(window, cx);
        let wait = self.show_place(target, true, Some(keys.clone()), WindowScope { window, cx });
        window.defer(cx, move |window, cx| keys.focus(window, cx));
        if let Some(references) = &mut self.references {
            references.pending_preview = Some(wait);
        }
        cx.notify();
    }

    fn keep_reference(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(selected) = self.references.as_ref().map(|references| references.selected) else { return };
        let Some(target) = self.place_target(selected) else { return };
        self.references = None;
        let path = target.0.clone();
        self.show_place(target, false, None, WindowScope { window, cx }).detach();
        let panes = self.panes.pin(&path);
        self.set_panes(panes, cx);
        cx.notify();
    }

    pub(super) fn close_references(&mut self, back: bool, window: &mut Window, cx: &mut Context<Self>) {
        let Some(references) = self.references.take() else { return };
        drop(references.lookup_task);
        if back {
            let keep = self.panes.pane_of(&references.origin.0).is_none();
            self.show_place(references.origin, keep, None, WindowScope { window, cx }).detach();
        } else {
            self.focus_active(window, cx);
        }
        cx.notify();
    }

    pub(super) fn references_panel(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        let references = self.references.as_ref()?;
        let theme = Theme::global(cx).clone();
        let locale = self.model.read(cx).store.locale().to_owned();
        let places = references.places.as_deref();
        let mut files: Vec<&str> = places.unwrap_or_default().iter().map(|place| place.path.as_str()).collect();
        files.dedup();
        let title = match places {
            None => pick(&locale, "Procurando referências…", "Finding references…").to_owned(),
            Some(found) => pick(&locale, "Referências a {symbol} · {count} em {files} arquivos", "References to {symbol} · {count} in {files} files")
                .replace("{symbol}", &references.symbol)
                .replace("{count}", &found.len().to_string())
                .replace("{files}", &files.len().to_string()),
        };
        let list = self.reference_list(references, &locale, &theme, cx);
        let header = self.references_header(title, &locale, &theme, cx);
        Some(
            div()
                .id("references")
                .key_context("References")
                .track_focus(&references.focus)
                .flex()
                .flex_col()
                .flex_shrink_0()
                .h(relative_height())
                .border_t_1()
                .border_color(theme.line_subtle)
                .bg(theme.surface)
                .on_action(cx.listener(|this, _: &Previous, window, cx| this.step_reference(-1, window, cx)))
                .on_action(cx.listener(|this, _: &Next, window, cx| this.step_reference(1, window, cx)))
                .on_action(cx.listener(|this, _: &Confirm, window, cx| this.keep_reference(window, cx)))
                .on_action(cx.listener(|this, _: &Dismiss, window, cx| this.close_references(true, window, cx)))
                .child(header)
                .child(list)
                .into_any_element(),
        )
    }

    fn reference_list(&self, references: &References, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let places = references.places.as_deref();
        let note = |message: &'static str| div().px(px(12.)).py(px(8.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.subtle).child(message);
        let mut list = div()
            .id("reference-list")
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .overflow_y_scroll()
            .track_scroll(&references.scroll)
            .px(px(6.))
            .pb(px(4.));
        if places.is_some_and(<[Place]>::is_empty) {
            list = list.child(note(pick(locale, "Nenhuma referência encontrada.", "No references found.")));
        }
        let mut previous_path = "";
        let found = places.unwrap_or_default();
        for (index, place) in found.iter().enumerate() {
            if place.path != previous_path {
                previous_path = &place.path;
                list = list.child(self.reference_heading(&place.path, found, theme));
            }
            list = list.child(self.reference_row(
                ReferenceEntry { index, place, is_selected: index == references.selected },
                theme,
                cx,
            ));
        }
        list
    }

    fn reference_heading(&self, path: &str, places: &[Place], theme: &Theme) -> Div {
        let relative_path = relative(path, &self.active_root);
        let count = places.iter().filter(|other| other.path == path).count();
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(6.))
            .h(theme.control.sm)
            .px(px(12.))
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.muted)
            .child(file_icon(basename(path), theme.icon.sm, theme))
            .child(div().flex_1().min_w_0().truncate().child(relative_path.to_owned()))
            .child(crate::screens::settings::ui::badge(count.to_string(), theme.muted, theme))
    }

    fn reference_row(
        &self,
        ReferenceEntry { index, place, is_selected }: ReferenceEntry<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let (line, range) = snippet(&place.text, place.start, place.end);
        let highlight = (!range.is_empty())
            .then(|| (range, HighlightStyle { background_color: Some(theme.warning.opacity(0.25)), ..Default::default() }));
        div()
            .id(("reference", index))
            .relative()
            .role(Role::Button)
            .aria_label(format!("{}:{} {line}", place.path, place.line + 1))
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .h(theme.control.sm)
            .pl(px(16.))
            .pr(px(8.))
            .rounded(theme.radius_md)
            .cursor_pointer()
            .hover(|style| style.bg(theme.hover))
            .when(is_selected, |this| this.bg(theme.chrome).child(super::ui::selection_marker(theme)))
            .active(|style| style.bg(theme.active))
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(
                div()
                    .w(px(32.))
                    .flex()
                    .flex_shrink_0()
                    .justify_end()
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.subtle)
                    .child((place.line + 1).to_string()),
            )
            .child(div().flex_1().min_w_0().truncate().child(StyledText::new(line).with_highlights(highlight)))
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                this.preview_reference(index, window, cx);
                if event.click_count() >= 2 {
                    this.keep_reference(window, cx);
                }
            }))
    }

    fn references_header(&self, title: String, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .h(theme.control.lg)
            .pl(px(12.))
            .pr(px(6.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(div().flex_1().min_w_0().truncate().font_weight(FontWeight::MEDIUM).child(title))
            .child(
                div()
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.subtle)
                    .flex()
                    .flex_shrink_0()
                    .gap(px(12.))
                    .children([
                        crate::design::key_badge::key_hint("↑ ↓", pick(locale, "ver", "preview"), theme),
                        crate::design::key_badge::key_hint("Enter", pick(locale, "abrir", "open"), theme),
                        crate::design::key_badge::key_hint("Esc", pick(locale, "fechar", "close"), theme),
                    ]),
            )
            .child(
                kit::icon_button("references-close", "X", pick(locale, "Fechar (Esc)", "Close (Esc)"), theme)
                    .role(Role::Button)
                    .aria_label(pick(locale, "Fechar", "Close"))
                    .on_click(cx.listener(|this, _, window, cx| this.close_references(false, window, cx))),
            )
    }
}

pub(super) fn relative_height() -> DefiniteLength {
    gpui_kit::relative(0.34)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use gpui_kit::{AppContext as _, WindowOptions, platform};
    use serde_json::json;

    use super::super::Files;
    use super::{places, snippet};
    use crate::host::bridge::Bridge;
    use crate::host::model::Model;
    use crate::design::theme::Theme;

    #[test]
    fn preview_keeps_panel_focus_until_reference_is_pinned() {
        let at = |path: &str| json!({ "path": path, "range": { "start": { "line": 1, "character": 0 }, "end": { "line": 1, "character": 1 } } });
        let replay_answers = json!({"answers": {
            "fileRead": {"size": 4, "mtimeMs": 1, "binary": false, "truncated": false, "text": "a\nb\n"},
            "plugin:lsp.open": {"server": "typescript"},
            "plugin:lsp.references": [at("/nowhere/a.ts"), at("/nowhere/b.ts")],
        }});
        let (path, other) = ("/nowhere/a.ts".to_owned(), "/nowhere/b.ts".to_owned());
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, _) = Bridge::replay(replay_answers, Vec::new(), Duration::ZERO);
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"features": {"lsp": true}}));
            super::super::init(cx);
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| {
                cx.new(|cx| Files::new(model.clone(), window, cx))
            })
            .unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(300));
                let run = |cx: &mut gpui_kit::App, act: fn(&mut Files, &mut gpui_kit::Window, &mut gpui_kit::Context<Files>)| {
                    window.update(cx, |_, window, cx| window.draw(cx).clear(cx)).unwrap();
                    window.update(cx, |_, window, cx| files.update(cx, |files, cx| act(files, window, cx))).unwrap();
                };
                cx.update(|cx| window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![path.clone()], false, window, cx))).unwrap());
                pause().await;
                cx.update(|cx| run(cx, |files, window, cx| files.find_references(window, cx)));
                pause().await;
                cx.update(|cx| run(cx, |files, window, cx| files.step_reference(1, window, cx)));
                pause().await;
                cx.update(|cx| {
                    run(cx, |_, _, _| {});
                    assert_eq!(files.read(cx).panes.active_tab(), Some(other.as_str()));
                    assert_eq!(files.read(cx).panes.groups[0].preview.as_deref(), Some(other.as_str()));
                    assert_eq!(files.read(cx).tabs[&other].read(cx).cursor_line(cx), Some(2));
                    let keys = files.read(cx).references.as_ref().unwrap().focus.clone();
                    window.update(cx, |_, window, _| assert!(keys.is_focused(window), "the list keeps the keys")).unwrap();
                    run(cx, |files, window, cx| files.keep_reference(window, cx));
                });
                pause().await;
                cx.update(|cx| {
                    assert!(files.read(cx).references.is_none());
                    assert_eq!(files.read(cx).panes.groups[0].preview, None);
                    assert_eq!(files.read(cx).panes.active_tab(), Some(other.as_str()));
                    done.send(()).unwrap();
                    cx.quit();
                });
            })
            .detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    #[test]
    fn lens_click_opens_references_and_hint_double_click_applies_edits() {
        use gpui_kit::component::input::RopeExt as _;
        use gpui_kit::{App, MouseButton, MouseDownEvent, PlatformInput, Point, Pixels, Window, point, px};

        let path = "/nowhere/annotations.ts";
        let position = json!({"line": 0, "character": 0});
        let range = json!({"start": position, "end": position});
        let hint_position = json!({"line": 0, "character": 1});
        let hint_range = json!({"start": hint_position, "end": hint_position});
        let answers = json!({"answers": {
            "fileRead": {"size": 2, "mtimeMs": 1, "binary": false, "truncated": false, "text": "a\n"},
            "plugin:lsp.open": {"server": "typescript"},
            "plugin:lsp.codeLens": [{"range": range, "data": 1}],
            "plugin:lsp.codeLensResolve": {"range": range, "command": {
                "title": "1 reference", "command": "rust-analyzer.showReferences",
                "arguments": ["file:///nowhere/annotations.ts", position, [{"uri": "file:///nowhere/annotations.ts", "range": range}]]
            }},
            "plugin:lsp.inlayHint": [{"position": hint_position, "label": ": number", "data": 1}],
            "plugin:lsp.inlayHintResolve": {"textEdits": [{"range": hint_range, "newText": ": number"}]},
        }});
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let (bridge, inbound) = Bridge::replay(answers, Vec::new(), Duration::ZERO);
            let model = cx.new(|cx| Model::new(bridge, inbound, cx));
            model.update(cx, |model, _| model.store.snapshot = json!({"features": {"lsp": true}}));
            super::super::init(cx);
            cx.set_global(super::super::EditorPreferences { code_lens: true, inlay_hints: true, ..Default::default() });
            let (window, files) = gpui_kit::open_window(WindowOptions::default(), cx, |window, cx| cx.new(|cx| Files::new(model, window, cx))).unwrap();
            window.update(cx, |_, window, cx| files.update(cx, |files, cx| files.open(vec![path.into()], false, window, cx))).unwrap();
            cx.spawn(async move |cx| {
                let pause = || cx.background_executor().timer(Duration::from_millis(400));
                let click = |position: Point<Pixels>, click_count, window: &mut Window, cx: &mut App| {
                    let event = MouseDownEvent { button: MouseButton::Left, position, click_count, ..Default::default() };
                    window.dispatch_event(PlatformInput::MouseDown(event), cx);
                };
                pause().await;
                cx.update(|cx| window.update(cx, |_, window, cx| {
                    window.draw(cx).clear(cx);
                    let tab = files.read(cx).active().unwrap();
                    let editor = tab.read(cx).editor_state().unwrap();
                    let state = editor.read(cx);
                    let end = state.text().line_end_offset(0);
                    let caret = state.range_to_bounds(&(end..end)).unwrap();
                    click(point(caret.right() + px(16.), caret.center().y), 2, window, cx);
                }).unwrap());
                pause().await;
                cx.update(|cx| window.update(cx, |_, window, cx| {
                    window.draw(cx).clear(cx);
                    let tab = files.read(cx).active().unwrap();
                    assert_eq!(tab.read(cx).text(cx).as_deref(), Some("a: number\n"));
                    let editor = tab.read(cx).editor_state().unwrap();
                    let state = editor.read(cx);
                    let text_left = state.text_bounds().unwrap().left() + state.text_origin_offset().unwrap();
                    let lens_top = state.row_bounds(0).unwrap().top() - state.line_height().unwrap();
                    click(point(text_left + px(5.), lens_top + px(5.)), 1, window, cx);
                }).unwrap());
                pause().await;
                cx.update(|cx| {
                    let references = files.read(cx).references.as_ref().expect("the lens opens the references panel");
                    assert_eq!(references.places.as_ref().unwrap()[0].path, path);
                    done.send(()).unwrap();
                    cx.quit();
                });
            }).detach();
        });
        finished.try_recv().expect("the test ran to its end");
    }

    #[test]
    fn places_group_by_file_in_first_seen_order() {
        let at = |path: &str, line: u32| {
            json!({ "path": path, "range": { "start": { "line": line, "character": 1 }, "end": { "line": line, "character": 4 } } })
        };
        let found = places(&[at("/b", 9), at("/a", 2), at("/b", 3), at("/b", 3)]);
        assert_eq!(found.iter().map(|place| (place.path.as_str(), place.line)).collect::<Vec<_>>(), [("/b", 3), ("/b", 9), ("/a", 2)]);
    }

    #[test]
    fn snippets_mark_utf16_columns_without_the_indent() {
        let (line, range) = snippet("    let 😀 = total;", 13, 18);
        assert_eq!(&line[range], "total");
        assert_eq!(line, "let 😀 = total;");
        assert_eq!(snippet("ab", 9, u32::MAX).1, 2..2);
        assert_eq!(snippet("  ab", 2, u32::MAX).1, 0..2);
    }
}
