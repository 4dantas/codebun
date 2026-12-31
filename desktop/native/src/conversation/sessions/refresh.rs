use super::*;

impl SessionsView {
    pub(in super::super) fn fetch_sessions_once_per_workspace(&mut self, cx: &mut Context<Self>) {
        let (ready, missing_sessions) = {
            let model = self.model.read(cx);
            (model.ready, model.store.sessions_here().is_none())
        };
        if !ready || !missing_sessions {
            return;
        }
        let workspace_id = self.sidebar_snapshot.workspace_id.clone();
        if workspace_id.is_empty() || self.sessions_requested_for_workspace.as_deref() == Some(workspace_id.as_str()) {
            return;
        }
        self.sessions_requested_for_workspace = Some(workspace_id.clone());
        self.request_sessions_reload(workspace_id, cx);
    }

    pub(in super::super) fn request_sessions_reload(&mut self, workspace_id: String, cx: &mut Context<Self>) {
        let call = self.model.read(cx).call("sessions", Value::Null, cx);
        cx.spawn(async move |this, cx| {
            let outcome = call.await;
            let _ = this.update(cx, |this, cx| {
                if this.sidebar_snapshot.workspace_id != workspace_id {
                    return;
                }
                match outcome {
                    Ok(Value::Array(items)) => {
                        if let Ok(parsed) = serde_json::from_value::<Vec<SessionSummary>>(Value::Array(items)) {
                            let ids = parsed.iter().map(|session| session.id.clone()).collect();
                            this.model.update(cx, |model, cx| {
                                if model.store.sessions_here().is_none() {
                                    model.store.apply_sessions(SessionsDelta {
                                        workspace_id: workspace_id.clone(),
                                        reset: true,
                                        ids,
                                        rows: parsed,
                                    });
                                    cx.emit(ModelEvent::Changed(crate::host::store::Changed {
                                        sessions: true,
                                        ..Default::default()
                                    }));
                                }
                            });
                        }
                    }
                    Ok(_) => {}
                    Err(error) => {
                        this.sessions_error = Some(error);
                        this.rebuild_rows(cx);
                        cx.notify();
                    }
                }
            });
        })
        .detach();
    }

    pub(in super::super) fn sync_duration_timer(&mut self, cx: &mut Context<Self>) {
        if !self.is_duration_timer_running {
            self._duration_timer = None;
            return;
        }
        if self._duration_timer.is_some() {
            return;
        }
        self._duration_timer = Some(cx.spawn(async move |this, cx| {
            loop {
                cx.background_executor().timer(DURATION_TICK).await;
                let keep_going = this
                    .update(cx, |this, cx| {
                        if !this.is_duration_timer_running {
                            return false;
                        }
                        this.now_ms = current_epoch_ms();
                        cx.notify();
                        true
                    })
                    .unwrap_or(false);
                if !keep_going {
                    break;
                }
            }
        }));
    }
}
