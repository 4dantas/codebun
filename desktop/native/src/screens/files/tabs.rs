use super::*;

impl Files {
    pub(super) fn open(&mut self, paths: Vec<String>, preview: bool, window: &mut Window, cx: &mut Context<Self>) {
        self.show_files(paths, preview, window, cx);
        self.focus_active(window, cx);
    }

    pub(super) fn show_files(&mut self, paths: Vec<String>, preview: bool, window: &mut Window, cx: &mut Context<Self>) {
        let panes =
            if preview && paths.len() == 1 { self.panes.preview(&paths[0], &self.dirty) } else { self.panes.open(&paths) };
        self.drop_unlisted_tabs(&panes, cx);
        for path in &paths {
            if let Some(tab) = self.tabs.get(path) {
                tab.update(cx, |tab, cx| tab.reload_if_disk_changed(window, cx));
            }
        }
        self.place_panes(panes, window, cx);
    }

    pub(super) fn drop_unlisted_tabs(&mut self, panes: &Panes, cx: &mut Context<Self>) {
        let listed: HashSet<String> = panes.all_tabs().into_iter().collect();
        let dirty = &self.dirty;
        self.tabs.retain(|path, tab| {
            let is_kept = listed.contains(path) || dirty.contains(path);
            if !is_kept {
                tab.read(cx).lsp_close(cx);
            }
            is_kept
        });
    }

    pub(super) fn reveal_current_in_explorer(&mut self, cx: &mut Context<Self>) {
        let current = self.panes.active_tab().map(str::to_owned);
        let follow = cx.global::<ExplorerPreferences>().follow_active;
        self.explorer.update(cx, |explorer, cx| explorer.set_current(current, follow, cx));
    }

    pub(super) fn open_requested_documents(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if cx.global::<OpenRequests>().0.is_empty() {
            return;
        }
        let requests = std::mem::take(&mut cx.global_mut::<OpenRequests>().0);
        let mut paths = Vec::new();
        let mut goto = None;
        for request in requests {
            let path = resolve(&request.path, &self.active_root);
            if request.reveal {
                self.explorer.update(cx, |explorer, cx| explorer.reveal(&path, window, cx));
            } else {
                if let Some(line) = request.line {
                    goto = Some((path.clone(), line));
                }
                paths.push(path);
            }
        }
        if let Some((path, _)) = &goto {
            paths.retain(|other| other != path);
        }
        if !paths.is_empty() {
            self.open(paths, false, window, cx);
        }
        if let Some((path, line)) = goto {
            self.jump(path, Some((line, 1)), window, cx);
        }
    }

    pub(super) fn close_tabs(&mut self, paths: Vec<String>, force: bool, window: &mut Window, cx: &mut Context<Self>) {
        let mut gone = Vec::new();
        let mut ask = None;
        for path in paths {
            if force {
                let discarded = match self.tabs.get(&path) {
                    Some(tab) => tab.update(cx, |tab, cx| tab.discard_draft(cx)),
                    None => self.storage.discard_draft(&path).is_ok(),
                };
                if !discarded {
                    window.push_notification(Notification::error(text::draft_storage(self.ui_locale(cx))), cx);
                    continue;
                }
                gone.push(path);
            } else if self.dirty.contains(&path) || self.storage.read_draft(&path).is_some() {
                ask.get_or_insert(path);
            } else {
                gone.push(path);
            }
        }
        let mut panes = self.panes.close(&gone);
        if let Some(ask) = &ask {
            panes = panes.show(ask);
        }
        for path in &gone {
            if let Some(tab) = self.tabs.remove(path) {
                tab.read(cx).lsp_close(cx);
            }
            self.dirty.remove(path);
        }
        self.closed_tabs.extend(gone);
        self.publish_unsaved_files(cx);
        self.apply_panes(panes, window, cx);
        self.tab_awaiting_close_answer = ask;
        cx.notify();
    }

    pub(super) fn reopen_closed_tab(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let open = self.panes.all_tabs();
        while let Some(path) = self.closed_tabs.pop() {
            if !open.contains(&path) {
                self.open(vec![path], false, window, cx);
                break;
            }
        }
    }

    pub(super) fn close_active(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(path) = self.panes.active_tab().map(str::to_owned) {
            self.close_tabs(vec![path], false, window, cx);
        }
    }

    pub(super) fn active(&self) -> Option<Entity<FileTab>> {
        self.tabs.get(self.panes.active_tab()?).cloned()
    }
}
