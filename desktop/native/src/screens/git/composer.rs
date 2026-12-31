use super::*;

impl GitView {
    pub(super) fn submit(&mut self, field: &Entity<InputState>, window: &mut Window, cx: &mut Context<Self>) {
        if *field == self.fields.branch_name {
            self.create_branch(window, cx);
        } else if *field == self.fields.history_path {
            self.search_history(window, cx);
        } else if *field == self.fields.stash_message {
            self.save_stash(window, cx);
        } else {
            self.create_pr(window, cx);
        }
    }

    pub(super) fn create_branch(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let name = Self::field_value(&self.fields.branch_name, cx);
        if !name.trim().is_empty() {
            self.run_exclusive_request(
                "branch",
                json!({"action": "create", "name": name}),
                FollowUp::ClearBranchField,
                WindowScope { window, cx },
            );
        }
    }

    pub(super) fn search_history(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.repository.history_path = Self::field_value(&self.fields.history_path, cx).trim().to_owned();
        self.repository.blame = None;
        self.repository.tab_answer = None;
        self.load_tab_list(window, cx);
        cx.notify();
    }

    pub(super) fn save_stash(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let message = Self::field_value(&self.fields.stash_message, cx);
        self.run_exclusive_request(
            "stash",
            json!({"action": "save", "message": message}),
            FollowUp::ClearStashField,
            WindowScope { window, cx },
        );
    }

    pub(super) fn create_pr(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let title = Self::field_value(&self.fields.pr_title, cx);
        let base = Self::field_value(&self.fields.pr_base, cx);
        let body = self.fields.pr_body.read(cx).value().to_string();
        if !title.trim().is_empty() && !base.trim().is_empty() {
            self.run_exclusive_request(
                "createPr",
                json!({"title": title, "body": body, "base": base}),
                FollowUp::ClearPullRequestFields,
                WindowScope { window, cx },
            );
        }
    }

    pub(super) fn commit(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.can_commit(cx) {
            return;
        }
        let message = self.fields.commit_message.read(cx).value().to_string();
        let amend = self.repository.is_amending;
        let input = json!({"message": message, "amend": amend, "amendedHead": self.repository.amend_head, "confirmed": amend});
        if amend {
            let title = translations::translate(self.scope.ui_locale, "amendQuestion").to_owned();
            self.confirm(title, GitOperation { name: "commit", input, after: FollowUp::ClearCommitFields }, window, cx);
        } else {
            self.run_exclusive_request("commit", input, FollowUp::ClearCommitFields, WindowScope { window, cx });
        }
    }

    pub(super) fn can_commit(&self, cx: &App) -> bool {
        !self.scope.switching
            && self.repository.can_write_commit()
            && self.repository.status.as_ref().is_some_and(|status| !status.has_conflicts())
            && !self.fields.commit_message.read(cx).value().trim().is_empty()
    }

    pub(super) fn generate_commit_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.scope.switching || !self.repository.can_generate_commit_message() {
            return;
        }
        self.repository.commit_message_error = SharedString::default();
        let answer = self.plugin_request("commitMessage", json!({"amend": self.repository.is_amending}), cx);
        self.repository.commit_message_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.repository.commit_message_task = None;
                match answer {
                    Ok(payload) => match payload["message"].as_str().filter(|message| !message.trim().is_empty()) {
                        Some(message) => this.fields.commit_message.update(cx, |field, cx| field.set_value(message, window, cx)),
                        None => this.repository.commit_message_error = this.translate("commitMessageFailed").into(),
                    },
                    Err(error) => this.repository.commit_message_error = error.into(),
                }
                cx.notify();
            });
        }));
        cx.notify();
    }
}
