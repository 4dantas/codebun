use gpui_kit::component::WindowExt as _;
use gpui_kit::component::input::{InputEvent, InputState};
use gpui_kit::component::notification::Notification;
use serde_json::json;

use super::*;
use crate::screens::files::ui::fill;
use crate::screens::files::model::is_valid_entry_name;
use crate::screens::files::operations::plan_transfer;

impl Explorer {
    pub(super) fn toast(&self, message: impl Into<SharedString>, error: bool, window: &mut Window, cx: &mut App) {
        let message: SharedString = message.into();
        window.push_notification(if error { Notification::error(message) } else { Notification::info(message) }, cx);
    }

    pub(super) fn start_new(&mut self, folder: bool, row: Option<Row>, window: &mut Window, cx: &mut Context<Self>) {
        let Some(parent) = self.folder_of(row.as_ref()) else { return };
        self.query.update(cx, |query, cx| query.set_value("", window, cx));
        self.results = None;
        self.changed_only = false;
        self.editing = Some((if folder { Editing::Folder } else { Editing::File }, parent.clone()));
        self.expand(&[parent], true, cx);
        self.name_input(String::new(), window, cx);
    }

    pub(super) fn start_rename(&mut self, row: &Row, window: &mut Window, cx: &mut Context<Self>) {
        if row.kind == Kind::Root {
            return;
        }
        if let Some(open) = self.unsaved_under(&row.path) {
            let ui_locale = self.ui_locale(cx);
            return self.toast(fill(text::unsaved_first(ui_locale), &[("name", basename(&open))]), true, window, cx);
        }
        self.editing = Some((Editing::Rename, row.path.clone()));
        self.name_input(row.name.clone(), window, cx);
        self.rebuild(cx);
    }

    pub(super) fn name_input(&mut self, initial: String, window: &mut Window, cx: &mut Context<Self>) {
        let input = cx.new(|cx| InputState::new(window, cx).default_value(initial.clone()));
        let stem = initial.rfind('.').filter(|dot| *dot > 0).unwrap_or(initial.len());
        input.update(cx, |input, cx| {
            input.set_selected_range(0..stem, cx);
        });
        let name_events = cx.subscribe_in(&input, window, move |this, input, event: &InputEvent, window, cx| match event {
            InputEvent::PressEnter { .. } => {
                let name = input.read(cx).value().trim().to_owned();
                this.focus.focus(window, cx);
                this.finish(Some(name), window, cx);
            }
            InputEvent::Blur => {
                let name = input.read(cx).value().trim().to_owned();
                let changed = !name.is_empty() && name != initial;
                this.finish(changed.then_some(name), window, cx);
            }
            _ => {}
        });
        self._subscriptions.push(name_events);
        input.read(cx).focus_handle(cx).focus(window, cx);
        self.name = Some(input);
    }

    pub(super) fn finish(&mut self, name: Option<String>, window: &mut Window, cx: &mut Context<Self>) {
        let Some((kind, path)) = self.editing.take() else { return };
        self.name = None;
        self.rebuild(cx);
        let Some(name) = name else { return };
        let ui_locale = self.ui_locale(cx);
        if !is_valid_entry_name(&name) {
            return self.toast(text::name_invalid(ui_locale), true, window, cx);
        }
        let model = self.model.clone();
        let (method, input, to) = match kind {
            Editing::Rename => {
                if let Some(open) = self.unsaved_under(&path) {
                    return self.toast(fill(text::unsaved_first(ui_locale), &[("name", basename(&open))]), true, window, cx);
                }
                let to = format!("{}/{name}", dirname(&path));
                if to == path {
                    return;
                }
                if let Some(draft) = self.draft_under(&to) {
                    return self.toast(fill(text::unsaved_first(ui_locale), &[("name", basename(&draft))]), true, window, cx);
                }
                ("fileRename", json!({ "from": path, "to": to }), to)
            }
            Editing::File | Editing::Folder => {
                let to = format!("{path}/{name}");
                ("fileCreate", json!({ "path": to, "directory": kind == Editing::Folder }), to)
            }
        };
        let call = model.read(cx).call(method, input, cx);
        cx.spawn_in(window, async move |this, cx| {
            let answer = call.await;
            this.update_in(cx, |this, window, cx| {
                match answer {
                    Ok(_) => {
                        this.cursor = Some(to.clone());
                        match kind {
                            Editing::Rename => cx.emit(ExplorerEvent::Moved { from: path, to }),
                            Editing::File => cx.emit(ExplorerEvent::Open { path: to, preview: false, focus_editor: true }),
                            Editing::Folder => this.expand(&[to], true, cx),
                        }
                    }
                    Err(error) => this.toast(error, true, window, cx),
                }
                cx.emit(ExplorerEvent::Refresh);
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn transfer(&mut self, paths: Vec<String>, folder: String, cut: bool, window: &mut Window, cx: &mut Context<Self>) {
        if self.busy || paths.is_empty() {
            return;
        }
        self.busy = true;
        cx.notify();
        let model = self.model.clone();
        let roots = self.roots.clone();
        let ui_locale = self.ui_locale(cx);
        let listing = model.read(cx).call("fileList", json!({ "path": folder }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let entries = listing.await.and_then(parse_entries);
            let plan = entries.and_then(|entries| {
                plan_transfer(&paths, &folder, &roots, &entries)
                    .map_err(|(error, name)| fill(error.text(ui_locale), &[("name", &name)]))
            });
            let (done, failure) = match plan {
                Ok(steps) => run_transfer(&this, &model, steps, cut, ui_locale, cx).await,
                Err(error) => (Vec::new(), Some(error)),
            };
            this.update_in(cx, |this, window, cx| this.finish_transfer(done, failure, &folder, cut, window, cx))
            .ok();
        })
        .detach();
    }

    pub(super) fn finish_transfer(&mut self, done: Vec<(String, String)>, failure: Option<String>, folder: &str, cut: bool, window: &mut Window, cx: &mut Context<Self>) {
        let ui_locale = self.ui_locale(cx);
        self.busy = false;
        if cut && let Some((paths, _)) = &mut self.clipboard {
            paths.retain(|path| !done.iter().any(|(from, _)| from == path));
        }
        if !done.is_empty() {
            self.expand(&[folder.to_owned()], true, cx);
            self.selection = done.iter().map(|(_, to)| to.clone()).collect();
            self.cursor = done.last().map(|(_, to)| to.clone());
            let count = done.len().to_string();
            self.toast(fill(if cut { text::moved(ui_locale) } else { text::copied(ui_locale) }, &[("count", &count)]), false, window, cx);
        }
        if let Some(error) = failure {
            self.toast(error, true, window, cx);
        }
        cx.emit(ExplorerEvent::Refresh);
        cx.notify();
    }

    pub(super) fn remember(&mut self, row: Option<&Row>, cut: bool, window: &mut Window, cx: &mut Context<Self>) {
        let paths = self.selection_or_row(row);
        if !paths.is_empty() {
            if !cut {
                crate::conversation::media::copy_files(&self.model, &paths, window, cx);
            }
            self.clipboard = Some((paths, cut));
            cx.notify();
        }
    }

    pub(super) fn paste(&mut self, row: Option<&Row>, window: &mut Window, cx: &mut Context<Self>) {
        if let (Some(folder), Some((paths, cut))) = (self.folder_of(row), self.clipboard.clone())
            && !paths.is_empty()
        {
            self.transfer(paths, folder, cut, window, cx);
        }
    }

    pub(super) fn select_all(&mut self, cx: &mut Context<Self>) {
        self.selection = self.row_list().into_iter().filter(|row| row.kind != Kind::Root).map(|row| row.path).collect();
        cx.notify();
    }
}

async fn run_transfer(
    this: &WeakEntity<Explorer>,
    model: &Entity<Model>,
    steps: Vec<(String, String)>,
    cut: bool,
    ui_locale: &'static str,
    cx: &mut AsyncWindowContext,
) -> (Vec<(String, String)>, Option<String>) {
    let mut done = Vec::new();
    for (from, to) in steps {
        let unsaved = this.update(cx, |this, _| if cut { this.unsaved_under(&from).or_else(|| this.draft_under(&to)) } else { None }).ok().flatten();
        if let Some(open) = unsaved {
            return (done, Some(fill(text::unsaved_first(ui_locale), &[("name", basename(&open))])));
        }
        let method = if cut { "fileRename" } else { "fileCopy" };
        let Ok(call) = cx.update(|_, cx| model.read(cx).call(method, json!({ "from": from, "to": to }), cx)) else { break };
        if let Err(error) = call.await {
            return (done, Some(error));
        }
        if cut {
            this.update(cx, |_, cx| cx.emit(ExplorerEvent::Moved { from: from.clone(), to: to.clone() })).ok();
        }
        done.push((from, to));
    }
    (done, None)
}
