mod controls;

use crate::conversation::agent::comments::AnnotatedDiff;
use crate::design::ViewStyle;
use std::sync::Arc;

use gpui_kit::component::WindowExt as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::{Diff, DiffAnnotation, DiffFile, DiffLinePosition, DiffSide, DiffState};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::{Disableable as _, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::patch::{Hunk, base_with_hunk_kept, hunks, text_with_hunk_undone, unified};
use super::round::{Kind, Round, RoundFile, Tabs, load, locale, watch};
use super::tab::{undo_hunks, up_to_date_hunks};
use crate::conversation::agent::comments::{LineComments, Target};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::host::model::Model;
use crate::screens::files::CurrentModel;
use crate::screens::files::editor::FileTab;
use crate::screens::files::storage::TextFormat;
use crate::screens::files::text;
use crate::design::theme::Theme;

struct ReviewedFile {
    path: String,
    relative_path: String,
    kind: Kind,
    base: Option<(Arc<str>, u64)>,
    text: Option<String>,
    mtime: Option<f64>,
    disk_format: Option<TextFormat>,
    hunks: Vec<Hunk>,
}

struct Shown {
    path: String,
    state: Entity<DiffState>,
    comments: Entity<LineComments>,
}

struct RoundView {
    model: Entity<Model>,
    key: String,
    entries: Vec<ReviewedFile>,
    selected: Option<String>,
    shown: Option<Shown>,
    checkpoints: Vec<Value>,
    working: bool,
    error: Option<SharedString>,
    _subscriptions: Vec<Subscription>,
}

fn tab_of(path: &str, cx: &App) -> Option<Entity<FileTab>> {
    cx.try_global::<Tabs>()?.0.get(path)?.upgrade()
}

pub(in crate::screens::files) fn open_here(window: &mut Window, cx: &mut App) {
    if let Some(model) = cx.try_global::<CurrentModel>().map(|current| current.0.clone()) {
        open(&model, window, cx);
    }
}

pub fn open(model: &Entity<Model>, window: &mut Window, cx: &mut App) {
    let model = model.clone();
    watch(&model, cx);
    let locale_code = locale(cx);
    let view = cx.new(|cx| {
        let round_changes = cx.observe_global::<Round>(|view: &mut RoundView, cx| view.sync(cx));
        let mut view = RoundView {
            model: model.clone(),
            key: String::new(),
            entries: Vec::new(),
            selected: None,
            shown: None,
            checkpoints: Vec::new(),
            working: false,
            error: None,
            _subscriptions: vec![round_changes],
        };
        view.sync(cx);
        let list = model.read(cx).call("checkpointList", json!({}), cx);
        cx.spawn(async move |this, cx| {
            let list = list.await.ok().and_then(|list| list.as_array().cloned()).unwrap_or_default();
            let _ = this.update(cx, |view, cx| {
                view.checkpoints = list;
                cx.notify();
            });
        })
        .detach();
        view
    });
    window.open_dialog(cx, move |dialog, window, cx| {
        let theme = Theme::global(cx);
        let width = (window.viewport_size().width - px(80.)).min(px(1100.));
        dialog.w(width).bg(theme.overlay).border_color(theme.line).rounded(theme.radius_xl)
            .title(pick(locale_code, "Mudanças da rodada", "Round changes"))
            .child(view.clone())
    });
}

struct FileContents<'a> {
    path: &'a str,
    text: String,
    mtime: Option<f64>,
    disk_format: Option<TextFormat>,
}

impl RoundView {
    fn sync(&mut self, cx: &mut Context<Self>) {
        let round = cx.global::<Round>();
        if round.key != self.key {
            self.key = round.key.clone();
            self.entries = round
                .files
                .iter()
                .map(|file| ReviewedFile {
                    path: file.path.clone(),
                    relative_path: file.relative_path.clone(),
                    kind: file.kind,
                    base: file.base.clone().map(|base| (base, file.version)),
                    text: None,
                    mtime: None,
                    disk_format: None,
                    hunks: Vec::new(),
                })
                .collect();
            self.shown = None;
            self.selected = None;
            for index in 0..self.entries.len() {
                self.read(index, cx);
            }
        } else {
            let rebased: Vec<(usize, Option<(Arc<str>, u64)>)> = self
                .entries
                .iter()
                .enumerate()
                .filter_map(|(index, entry)| {
                    let file = round.file(&entry.path);
                    let base = file.and_then(RoundFile::versioned_base);
                    (base.as_ref().map(|(_, version)| *version) != entry.base.as_ref().map(|(_, version)| *version)).then_some((index, base))
                })
                .collect();
            for (index, base) in rebased {
                self.entries[index].base = base;
                self.read(index, cx);
            }
        }
        cx.notify();
    }

    fn read(&mut self, index: usize, cx: &mut Context<Self>) {
        let entry = &self.entries[index];
        if entry.base.is_none() {
            return;
        }
        let path = entry.path.clone();
        if let Some(tab) = tab_of(&path, cx)
            && let Some(text) = tab.read(cx).text(cx)
        {
            self.receive_text(FileContents { path: &path, text, mtime: None, disk_format: None }, cx);
            return;
        }
        let read = self.model.read(cx).call("fileRead", json!({ "path": path }), cx);
        cx.spawn(async move |this, cx| {
            let disk = read.await;
            let _ = this.update(cx, |view, cx| match disk {
                Ok(disk) if disk["binary"] != true && disk["truncated"] != true => {
                    let text = disk["text"].as_str().unwrap_or_default().to_owned();
                    let disk_format = serde_json::from_value(disk["format"].clone()).ok();
                    view.receive_text(FileContents { path: &path, text, mtime: disk["mtimeMs"].as_f64(), disk_format }, cx);
                }
                _ => view.receive_text(FileContents { path: &path, text: String::new(), mtime: None, disk_format: None }, cx),
            });
        })
        .detach();
    }

    fn receive_text(&mut self, FileContents { path, text, mtime, disk_format }: FileContents<'_>, cx: &mut Context<Self>) {
        let Some(entry) = self.entries.iter_mut().find(|entry| entry.path == path) else { return };
        let Some((base, _)) = &entry.base else { return };
        entry.hunks = hunks(base, &text);
        entry.text = Some(text);
        entry.mtime = mtime;
        entry.disk_format = disk_format;
        if self.selected.is_none() && !entry.hunks.is_empty() {
            self.selected = Some(path.to_owned());
        }
        if self.selected.as_deref() == Some(path) {
            self.show(cx);
        }
        cx.notify();
    }

    fn entry(&self, path: &str) -> Option<&ReviewedFile> {
        self.entries.iter().find(|entry| entry.path == path)
    }

    fn select(&mut self, path: String, cx: &mut Context<Self>) {
        self.selected = Some(path);
        self.show(cx);
        cx.notify();
    }

    fn show(&mut self, cx: &mut Context<Self>) {
        let Some(path) = self.selected.clone() else { return };
        cx.global_mut::<Round>().seen.insert(path.clone());
        let Some(entry) = self.entry(&path) else { return };
        let (Some((base, _)), Some(text)) = (&entry.base, &entry.text) else {
            self.shown = None;
            return;
        };
        let files = DiffFile::parse(&unified(&entry.relative_path, base, text)).unwrap_or_default();
        match &self.shown {
            Some(shown) if shown.path == path => shown.state.update(cx, |state, cx| state.set_files(files, cx)),
            _ => {
                let state = cx.new(|cx| DiffState::new(files, cx));
                let round = cx.global::<Round>();
                let agent = Theme::global(cx).agents.name(&round.engine);
                let origin = match locale(cx) {
                    "pt" => format!("rodada {} do {agent}", round.number),
                    "es" => format!("ronda {} de {agent}", round.number),
                    "fr" => format!("tour {} de {agent}", round.number),
                    "de" => format!("Runde {} von {agent}", round.number),
                    _ => format!("round {} by {agent}", round.number),
                };
                let target = Target::Composer { origin: Some(origin) };
                let comments = LineComments::new(self.model.clone(), state.clone(), target, cx);
                self.shown = Some(Shown { path, state, comments });
            }
        }
    }

    fn keep_in_file(&mut self, path: &str, hunk: Option<usize>, cx: &mut Context<Self>) {
        let Some(entry) = self.entry(path) else { return };
        let (Some((base, _)), Some(text)) = (&entry.base, &entry.text) else { return };
        let next_base = match hunk.and_then(|index| entry.hunks.get(index)) {
            Some(hunk) => base_with_hunk_kept(base, text, hunk),
            None => text.clone(),
        };
        cx.global_mut::<Round>().set_review_base(path, next_base);
    }

    fn undo_in_file(&mut self, path: &str, hunk: Option<usize>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(entry) = self.entry(path) else { return };
        let (Some(text), true) = (entry.text.clone(), entry.kind == Kind::Changed || entry.kind == Kind::Created) else { return };
        let range = match hunk {
            Some(index) => index..index + 1,
            None => 0..entry.hunks.len(),
        };
        if let Some(tab) = tab_of(path, cx) {
            let wanted: Vec<Hunk> = entry.hunks[range.clone()].to_vec();
            tab.update(cx, |tab, cx| {
                let current = up_to_date_hunks(tab, cx);
                if let Some(start) = current.iter().position(|hunk| Some(hunk) == wanted.first()) {
                    undo_hunks(tab, start..start + wanted.len(), window, cx);
                }
            });
            let index = self.entries.iter().position(|entry| entry.path == path);
            cx.defer_in(window, move |view, _, cx| {
                if let Some(index) = index {
                    view.read(index, cx);
                }
            });
            return;
        }
        let Some(mtime) = entry.mtime else { return };
        let undone_text = entry.hunks[range].iter().rev().fold(text, |text, hunk| text_with_hunk_undone(&text, hunk));
        let format = TextFormat::after_undo(entry.disk_format, cx.global::<Round>().is_latin1_origin(path), &undone_text);
        let save = self.model.read(cx).call("fileSave", json!({ "path": path, "text": undone_text, "expectedMtimeMs": mtime, "format": format }), cx);
        self.working = true;
        let path = path.to_owned();
        cx.spawn(async move |this, cx| {
            let saved = save.await;
            let _ = this.update(cx, |view, cx| {
                view.working = false;
                match saved {
                    Ok(_) => {
                        if let Some(index) = view.entries.iter().position(|entry| entry.path == path) {
                            view.read(index, cx);
                        }
                    }
                    Err(error) => view.error = Some(error.into()),
                }
                cx.notify();
            });
        })
        .detach();
    }

    fn label(checkpoint: &Value) -> String {
        let date = chrono::DateTime::parse_from_rfc3339(checkpoint["createdAt"].as_str().unwrap_or_default())
            .map(|created| created.with_timezone(&chrono::Local).format("%d/%m %H:%M").to_string())
            .unwrap_or_default();
        format!("{} · #{} · {date}", checkpoint["rootName"].as_str().unwrap_or_default(), checkpoint["number"])
    }
}

impl Render for RoundView {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let locale_code = locale(cx);
        let mut body = div().flex().flex_col().text_color(theme.fg).child(self.heading(locale_code, &theme, cx));
        if cx.global::<Round>().truncated {
            body = body.child(note(
                &theme,
                pick(locale_code, "A comparação foi abreviada: alguns arquivos só aparecem na lista.", "The comparison was shortened: some files only appear in the list.")
                    .to_owned(),
            ));
        }
        if let Some(error) = &self.error {
            body = body.child(div().mt(px(8.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.error).child(error.clone()));
        }
        let list = self.file_list(locale_code, &theme, cx);
        let pane = self.diff_pane(locale_code, &theme, cx);
        body.child(
            div()
                .mt(px(12.))
                .h(px(480.))
                .flex()
                .rounded(theme.radius)
                .border_1()
                .border_color(theme.line_subtle)
                .overflow_hidden()
                .child(list)
                .child(pane),
        )
        .child(self.dialog_actions(locale_code))
    }
}

fn hunk_buttons(
    view: WeakEntity<RoundView>,
    path: String,
    is_undoable: bool,
    locale_code: &'static str,
) -> impl Fn(&DiffAnnotation, &mut Window, &mut App) -> AnyElement + 'static {
    move |annotation: &DiffAnnotation, _: &mut Window, cx: &mut App| -> AnyElement {
        let button_height = Theme::global(cx).control.xs;
        let ElementId::NamedInteger(_, index) = annotation.id() else { return div().into_any_element() };
        let index = *index as usize;
        let (keep_view, undo_view, keep_path, undo_path) = (view.clone(), view.clone(), path.clone(), path.clone());
        div()
            .flex()
            .gap(px(6.))
            .px(px(8.))
            .py(px(4.))
            .child(
                div().id(("round-hunk-keep-keys", index)).tooltip(crate::design::key_badge::tooltip_with_shortcut("".into(), Some("Alt+Y".into()))).child(
                    Button::new(("round-hunk-keep", index)).small().h(button_height).ghost().label(pick(locale_code, "Manter", "Keep")).on_click(
                        move |_, _, cx| {
                            let _ = keep_view.update(cx, |view, cx| view.keep_in_file(&keep_path, Some(index), cx));
                        },
                    ),
                ),
            )
            .child(
                div().id(("round-hunk-undo-keys", index)).tooltip(crate::design::key_badge::tooltip_with_shortcut("".into(), Some("Alt+U".into()))).child(
                    Button::new(("round-hunk-undo", index))
                        .small()
                        .h(button_height)
                        .ghost()
                        .disabled(!is_undoable)
                        .label(pick(locale_code, "Desfazer", "Undo"))
                        .on_click(move |_, window, cx| {
                            let _ = undo_view.update(cx, |view, cx| view.undo_in_file(&undo_path, Some(index), window, cx));
                        }),
                ),
            )
            .into_any_element()
    }
}

fn hunk_annotations(entry: &ReviewedFile) -> Vec<DiffAnnotation> {
    entry
        .hunks
        .iter()
        .enumerate()
        .map(|(index, hunk)| {
            let (side, line) = if hunk.new.is_empty() { (DiffSide::Original, hunk.old.end) } else { (DiffSide::Modified, hunk.new.end) };
            DiffAnnotation::line(("round-hunk", index), DiffLinePosition::new(entry.relative_path.clone(), side, line.max(1)))
        })
        .collect()
}

fn note(theme: &Theme, text: String) -> Div {
    div().mt(px(8.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host::bridge::Bridge;
    use core::prelude::rust_2024::test;
    use gpui_kit::platform;

    #[test]
    fn undoing_without_a_tab_saves_in_the_encoding_the_file_had_before_the_round() {
        let (done, finished) = std::sync::mpsc::channel();
        platform::headless().with_assets(gpui_kit::assets::Assets).run(move |cx| {
            gpui_kit::init(cx);
            Theme::default().install(cx);
            let path = "/nowhere/latin1.txt";
            let base: Arc<str> = "café\n".into();
            let mut round = Round::default();
            round.files.push(RoundFile {
                path: path.into(),
                relative_path: "latin1.txt".into(),
                kind: Kind::Changed,
                base: Some(base.clone()),
                version: 1,
                is_latin1_origin: true,
            });
            cx.set_global(round);
            let (bridge, requests) = Bridge::record_requests();
            let (_events, inbound) = futures::channel::mpsc::unbounded();
            let model = cx.new(|cx| Model::new(bridge.clone(), inbound, cx));
            let (window, _) = gpui_kit::open_window(WindowOptions::default(), cx, |_, cx| cx.new(|_| gpui_kit::Empty)).unwrap();
            let view = cx.new(|_| RoundView {
                model,
                key: String::new(),
                entries: vec![ReviewedFile {
                    path: path.into(),
                    relative_path: "latin1.txt".into(),
                    kind: Kind::Changed,
                    base: Some((base.clone(), 1)),
                    text: Some("cafe\n".into()),
                    mtime: Some(1.),
                    disk_format: serde_json::from_value(json!({"encoding": "utf8", "bom": false})).ok(),
                    hunks: hunks(&base, "cafe\n"),
                }],
                selected: None,
                shown: None,
                checkpoints: Vec::new(),
                working: false,
                error: None,
                _subscriptions: Vec::new(),
            });
            window.update(cx, |_, window, cx| view.update(cx, |view, cx| view.undo_in_file(path, None, window, cx))).unwrap();
            let sent = bridge.reply_to_test_request(&requests, "fileSave", json!({"result": 2}));
            done.send((sent["text"].clone(), sent["format"].clone())).unwrap();
            cx.spawn(async move |cx| cx.update(|cx| cx.quit())).detach();
        });
        assert_eq!(finished.try_recv().unwrap(), (json!("café\n"), json!({"encoding": "latin1", "bom": false})));
    }
}
