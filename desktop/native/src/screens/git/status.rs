use super::*;

impl GitView {
    pub(super) fn load_repository_summaries(&mut self, cx: &mut Context<Self>) {
        let answer = self.model.read(cx).call("plugin", json!({"id": "git", "name": "repositories"}), cx);
        self.summaries_task = Some(cx.spawn(async move |this, cx| {
            let answer = answer.await.ok().and_then(|value| serde_json::from_value(value).ok());
            let _ = this.update(cx, |this, cx| {
                this.repository_summaries = answer.unwrap_or_default();
                cx.notify();
            });
        }));
    }

    pub(super) fn refresh_status(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let answer = self.plugin_request("status", json!({}), cx);
        self.repository.status_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await.and_then(repository::parse_nullable::<Status>);
            let _ = this.update_in(cx, |this, window, cx| {
                this.repository.status_task = None;
                this.repository.is_outside_repository = matches!(answer, Ok(None));
                match answer {
                    Ok(None) => this.clear_status(),
                    Ok(Some(status)) => {
                        let first = this.repository.status.is_none();
                        this.repository.selection = if first {
                            repository::initial_selection(&status.changes)
                        } else {
                            repository::follow_selection(&status.changes, this.repository.selection.take())
                        };
                        let session = status.ai_session.as_ref().map(|session| session.id.as_str());
                        this.repository.is_ai_running =
                            repository::ai_session_state(&this.model.read(cx).store.snapshot, session) != "aiRequested";
                        if this.repository.is_amending
                            && (status.operation.is_some() || status.head != this.repository.amend_head)
                        {
                            this.leave_amend(window, cx);
                        }
                        this.repository.status = Some(status);
                        this.load_patch(window, cx);
                        this.load_tab_list(window, cx);
                    }
                    Err(error) => this.repository.error = error.into(),
                }
                cx.notify();
            });
        }));
    }

    pub(super) fn clear_status(&mut self) {
        self.repository.status = None;
        self.repository.selection = None;
        self.repository.patch = None;
        self.repository.patch_error = SharedString::default();
        self.repository.patch_task = None;
        self.repository.diff = None;
        self.repository.tab_answer = None;
        self.repository.tab_task = None;
    }

    pub(super) fn select(&mut self, selection: (String, bool), window: &mut Window, cx: &mut Context<Self>) {
        self.repository.selection = Some(selection);
        self.repository.patch = None;
        self.repository.patch_error = SharedString::default();
        self.repository.diff = None;
        self.load_patch(window, cx);
        cx.notify();
    }

    pub(super) fn load_patch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let Some((path, staged)) = self.repository.selection.clone() else {
            self.repository.patch = None;
            self.repository.diff = None;
            self.repository.patch_task = None;
            return;
        };
        let answer = self.plugin_request("diff", json!({"path": path, "staged": staged}), cx);
        self.repository.patch_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.repository.patch_error = answer.as_ref().err().cloned().unwrap_or_default().into();
                let patch: Option<Patch> = answer.ok().and_then(|value| serde_json::from_value(value).ok());
                let is_same_patch = this.repository.patch.as_ref().map(|old| &old.patch) == patch.as_ref().map(|new| &new.patch);
                if !is_same_patch || this.repository.diff.is_none() {
                    this.repository.diff = patch.as_ref().map(|patch| DiffView::new(&patch.patch, this.split, &this.model, cx));
                }
                this.repository.patch = patch;
                cx.notify();
            });
        }));
    }

    pub(super) fn set_tab(&mut self, tab: Tab, window: &mut Window, cx: &mut Context<Self>) {
        self.tab = tab;
        self.repository.clear_feedback();
        self.repository.tab_answer = None;
        self.repository.blame = None;
        self.repository.checks = None;
        self.load_tab_list(window, cx);
        cx.notify();
    }

    pub(super) fn load_tab_list(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.repository.status.is_none() {
            self.repository.tab_task = None;
            return;
        }
        let (name, input) = match self.tab {
            Tab::Changes => {
                self.repository.tab_task = None;
                return;
            }
            Tab::Branches => ("branches", json!({})),
            Tab::Worktrees => ("worktrees", json!({})),
            Tab::History if self.repository.history_path.is_empty() => ("history", json!({})),
            Tab::History => ("history", json!({"path": self.repository.history_path})),
            Tab::Stash => ("stashes", json!({})),
            Tab::Prs => ("prs", json!({})),
        };
        let answer = self.plugin_request(name, input, cx);
        self.repository.tab_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update(cx, |this, cx| {
                this.repository.tab_answer = Some(answer);
                cx.notify();
            });
        }));
    }
}
