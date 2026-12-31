use super::*;

impl ChatSide {
    pub(super) fn release_markdown(&self, item: &Item, cx: &mut App) {
        if matches!(item.body, Body::Markdown)
            && let Some(files) = &self.files
        {
            files.update(cx, |files, cx| files.release_panel_tab(&item.path, cx));
        }
    }

    pub(super) fn current_markdown(&self, cx: &App) -> Option<Entity<FileTab>> {
        let item = self.items.get(self.active)?;
        self.files.as_ref()?.read(cx).panel_tab(&item.path).cloned().filter(|_| matches!(item.body, Body::Markdown))
    }

    pub(super) fn prepare_markdown(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some(item) = self.items.get(self.active).filter(|item| matches!(item.body, Body::Markdown)) else { return };
        let Some(files) = &self.files else { return };
        let tab = files.update(cx, |files, cx| files.tab_for_path(&item.path, window, cx));
        if self.active_markdown.as_ref().is_some_and(|(observed, _)| *observed == tab.entity_id()) {
            return;
        }
        tab.update(cx, |tab, cx| tab.refresh_preview(cx));
        let changes = cx.observe(&tab, |_, _, cx| cx.notify());
        self.active_markdown = Some((tab.entity_id(), changes));
    }

    pub(super) fn read_source(
        &mut self,
        path: String,
        cx: &mut Context<Self>,
        then: impl FnOnce(&mut Self, SharedString, &mut Context<Self>) + 'static,
    ) {
        if let Some(tab) = self.current_markdown(cx) {
            if let Some(text) = tab.read(cx).text(cx) {
                then(self, text.into(), cx);
            }
            return;
        }
        if let Some(text) = self.items.iter().find(|item| item.path == path).and_then(|item| item.source.clone()) {
            return then(self, text, cx);
        }
        let origin = self.scope_revision;
        let answer = self.model.read(cx).call("fileRead", json!({ "path": path }), cx);
        cx.spawn(async move |this, cx| {
            let Ok(file) = answer.await else { return };
            if file["binary"] == true {
                return;
            }
            let text: SharedString = field(&file, "text").to_owned().into();
            let _ = this.update(cx, |this, cx| {
                if this.scope_revision != origin {
                    return;
                }
                if let Some(item) = this.items.iter_mut().find(|item| item.path == path) {
                    item.source = Some(text.clone());
                }
                then(this, text, cx);
                cx.notify();
            });
        })
        .detach();
    }

    pub(super) fn set_code(&mut self, code: bool, cx: &mut Context<Self>) {
        let item = &mut self.items[self.active];
        item.code = code;
        let path = item.path.clone();
        if code && !matches!(item.body, Body::Markdown) {
            self.read_source(path, cx, |_, _, _| {});
        }
        cx.notify();
    }

    pub(super) fn copy(&mut self, cx: &mut Context<Self>) {
        let path = self.items[self.active].path.clone();
        self.read_source(path, cx, |this, text, cx| {
            cx.write_to_clipboard(ClipboardItem::new_string(text.to_string()));
            this.copied = true;
            cx.notify();
            cx.spawn(async move |this, cx| {
                cx.background_executor().timer(Duration::from_millis(1500)).await;
                let _ = this.update(cx, |this, cx| {
                    this.copied = false;
                    cx.notify();
                });
            })
            .detach();
        });
    }
}
