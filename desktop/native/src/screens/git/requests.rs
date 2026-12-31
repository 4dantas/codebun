use super::*;

impl GitView {
    pub(super) fn run_exclusive_request(
        &mut self,
        name: &'static str,
        input: Value,
        after: FollowUp,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        if self.repository.is_busy {
            return;
        }
        self.repository.is_busy = true;
        self.repository.clear_feedback();
        let feedback_revision = self.repository.feedback_revision;
        self.repository.output.clear();
        self.repository.is_output_open = true;
        let answer = self.plugin_request(name, input, cx);
        self.repository.request_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.repository.is_busy = false;
                this.repository.is_output_open = false;
                match answer {
                    Ok(value) => {
                        let is_feedback_stale = this.repository.feedback_revision != feedback_revision;
                        if !is_feedback_stale || !after.only_matters_on_its_tab() {
                            this.apply_follow_up(after, value, window, cx);
                        }
                        if is_feedback_stale {
                            this.repository.has_completed = false;
                        }
                    }
                    Err(error) => {
                        this.repository.error = error.into();
                        this.repository.progress = Some("failed".to_owned());
                    }
                }
                this.load_repository_summaries(cx);
                if !this.repository.is_busy {
                    this.refresh_status(window, cx);
                }
                cx.notify();
            });
        }));
        cx.notify();
    }

    pub(super) fn apply_follow_up(&mut self, after: FollowUp, value: Value, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(warning) = value["warning"].as_str() {
            self.repository.progress = None;
            self.repository.warning = warning.to_owned().into();
            return;
        }
        if value.is_null()
            && matches!(
                after,
                FollowUp::ConfirmDiscard(_)
                    | FollowUp::ConfirmStage(_)
                    | FollowUp::OpenComparison(_)
                    | FollowUp::ShowBlame
                    | FollowUp::ShowChecks(_)
            )
        {
            return;
        }
        let text = value.as_str().unwrap_or_default().to_owned();
        let announce = !matches!(after, FollowUp::ConfirmDiscard(_) | FollowUp::ConfirmStage(_));
        self.repository.has_completed = announce;
        let clear = |field: &Entity<InputState>, window: &mut Window, cx: &mut App| {
            field.update(cx, |field, cx| field.set_value("", window, cx));
        };
        match after {
            FollowUp::OpenComparison(title) => self.open_comparison(title.into(), &text, window, cx),
            FollowUp::ConfirmDiscard(path) => {
                let Some(expected) = value["expected"].as_str() else { return };
                let expected = expected.to_owned();
                let question = if value["isUntracked"] == true { "trashQuestion" } else { "discardQuestion" };
                let title = self.translate(question).replace("{path}", &path);
                let input = json!({"path": path, "action": "discard", "expected": expected, "confirmed": true});
                self.confirm(
                    title,
                    GitOperation { name: "change", input, after: FollowUp::Discard { path, expected } },
                    window,
                    cx,
                );
            }
            FollowUp::ConfirmStage(path) => {
                let mut input = json!({"path": path, "action": "stage"});
                if value == true {
                    let title = self.translate("stageMarkersQuestion").replace("{path}", &path);
                    input["confirmed"] = true.into();
                    self.confirm(title, GitOperation { name: "change", input, after: FollowUp::ShowOutput }, window, cx);
                } else {
                    self.run_exclusive_request("change", input, FollowUp::ShowOutput, WindowScope { window, cx });
                }
            }
            FollowUp::Discard { path, expected } if value["needsPermanentConfirmation"] == true => {
                self.repository.clear_feedback();
                let title = self.translate("permanentDiscardQuestion").replace("{path}", &path);
                let input =
                    json!({"path": path, "action": "discard", "expected": expected, "confirmed": true, "permanent": true});
                self.confirm(title, GitOperation { name: "change", input, after: FollowUp::ShowOutput }, window, cx);
            }
            FollowUp::Discard { .. } => self.record_output(text),
            FollowUp::ShowBlame => self.repository.blame = Some(text.into()),
            FollowUp::ShowChecks(number) => self.repository.checks = Some((number, value)),
            FollowUp::ClearCommitFields => {
                self.fields.commit_message.update(cx, |field, cx| field.set_value("", window, cx));
                self.repository.forget_amend();
                self.repository.commit_message_error = SharedString::default();
                self.record_output(text);
            }
            FollowUp::ClearBranchField => {
                clear(&self.fields.branch_name, window, cx);
                self.record_output(text);
            }
            FollowUp::ClearStashField => {
                clear(&self.fields.stash_message, window, cx);
                self.record_output(text);
            }
            FollowUp::ClearPullRequestFields => {
                clear(&self.fields.pr_title, window, cx);
                self.fields.pr_body.update(cx, |field, cx| field.set_value("", window, cx));
                if text.starts_with("https://") {
                    self.open_external(&text, window, cx);
                }
                self.record_output(text);
            }
            FollowUp::ShowOutput => self.record_output(text),
        }
    }

    fn record_output(&mut self, text: String) {
        if self.repository.output.is_empty() {
            self.repository.output = text;
        }
    }
}
