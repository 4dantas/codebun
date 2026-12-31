use super::*;

impl Explorer {
    pub(in super::super) fn transfer(
        &mut self,
        paths: Vec<String>,
        folder: String,
        cut: bool,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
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
                Ok(steps) => run_transfer(&this, &model, TransferPlan { steps, cut, ui_locale }, cx).await,
                Err(error) => (Vec::new(), Some(error)),
            };
            this.update_in(cx, |this, window, cx| this.finish_transfer(TransferOutcome { done, failure, folder: &folder, cut }, window, cx))
            .ok();
        })
        .detach();
    }

    pub(in super::super) fn finish_transfer(
        &mut self,
        TransferOutcome { done, failure, folder, cut }: TransferOutcome<'_>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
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
            self.toast(
                fill(if cut { text::moved(ui_locale) } else { text::copied(ui_locale) }, &[("count", &count)]),
                false,
                window,
                cx,
            );
        }
        if let Some(error) = failure {
            self.toast(error, true, window, cx);
        }
        cx.emit(ExplorerEvent::Refresh);
        cx.notify();
    }

    pub(in super::super) fn remember(&mut self, row: Option<&Row>, cut: bool, window: &mut Window, cx: &mut Context<Self>) {
        let paths = self.selection_or_row(row);
        if !paths.is_empty() {
            if !cut {
                crate::conversation::media::copy_files(&self.model, &paths, window, cx);
            }
            self.clipboard = Some((paths, cut));
            cx.notify();
        }
    }

    pub(in super::super) fn paste(&mut self, row: Option<&Row>, window: &mut Window, cx: &mut Context<Self>) {
        if let (Some(folder), Some((paths, cut))) = (self.folder_of(row), self.clipboard.clone())
            && !paths.is_empty()
        {
            self.transfer(paths, folder, cut, WindowScope { window, cx });
        }
    }
}

pub(super) async fn run_transfer(
    this: &WeakEntity<Explorer>,
    model: &Entity<Model>,
    TransferPlan { steps, cut, ui_locale }: TransferPlan,
    cx: &mut AsyncWindowContext,
) -> (Vec<(String, String)>, Option<String>) {
    let mut done = Vec::new();
    for (from, to) in steps {
        let unsaved = this
            .update(cx, |this, _| if cut { this.unsaved_under(&from).or_else(|| this.draft_under(&to)) } else { None })
            .ok()
            .flatten();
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
