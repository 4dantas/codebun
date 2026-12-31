use super::*;

impl FileTab {
    pub fn reload_if_disk_changed(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        match self.load {
            Load::Error(_) => return self.start(window, cx),
            Load::Text { .. } => {}
            Load::Document(_) | Load::Image { .. } | Load::Binary { .. } if !self.dirty => return self.restart_if_modified(window, cx),
            _ => return,
        }
        self.reload_text_if_clean(window, cx);
    }

    fn reload_text_if_clean(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.refresh_git_marks(cx);
        let has_pending_edits = self.dirty || self.saving || self.conflict.is_some();
        if has_pending_edits || self.recovery.is_some() || self.missing {
            return;
        }
        let (mtime, revision) = (self.base.mtime_ms, self.revision);
        let read = self.call("fileRead", json!({ "path": self.path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let Ok(disk) = read.await.and_then(parse::<Disk>) else { return };
            this.update_in(cx, |this, window, cx| {
                if this.dirty || this.revision != revision || this.base.mtime_ms != mtime || disk.mtime_ms == mtime {
                    return;
                }
                this.show_disk_text(&disk, window, cx);
                this.flash_updated(cx);
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn restart_if_modified(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let mtime = self.base.mtime_ms;
        let read = self.call("fileRead", json!({ "path": self.path, "metadataOnly": true }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let Ok(disk) = read.await.and_then(parse::<Disk>) else { return };
            this.update_in(cx, |this, window, cx| {
                if !this.dirty && this.base.mtime_ms == mtime && disk.mtime_ms != mtime {
                    this.start(window, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn flash_updated(&mut self, cx: &mut Context<Self>) {
        self.updated = true;
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(CONFIRMATION_FLASH).await;
            this.update(cx, |this, cx| {
                this.updated = false;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    pub(in super::super) fn reload_after_conflict(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.saving || self.conflict.is_none() {
            return;
        }
        self.load_generation += 1;
        let generation = self.load_generation;
        let revision = self.revision;
        let path = self.path.clone();
        let read = self.model.read(cx).call_with_error_code("fileRead", json!({ "path": path }), cx);
        cx.spawn_in(window, async move |this, cx| {
            let disk = parse_disk(read.await);
            this.update_in(cx, |this, window, cx| {
                if this.load_generation == generation && this.path == path && this.revision == revision {
                    this.apply_conflict_reload(disk, window, cx);
                }
            })
            .ok();
        })
        .detach();
    }

    pub(super) fn apply_conflict_reload(
        &mut self,
        disk: Result<Disk, RequestError>,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        if self.saving || self.conflict.is_none() {
            return;
        }
        match disk {
            Ok(disk) => {
                if self.discard_draft(cx) {
                    self.show_disk_text(&disk, window, cx);
                    self.flash_updated(cx);
                }
            }
            Err(error) if error.has_code("ENOENT") || error.has_code(FILE_OUTSIDE_PROJECT) => {
                self.is_access_lost = error.has_code(FILE_OUTSIDE_PROJECT);
                self.missing = true;
                self.conflict = None;
                cx.notify();
            }
            Err(error) => crate::shell::toast_error(error.message, window, cx),
        }
    }
}
