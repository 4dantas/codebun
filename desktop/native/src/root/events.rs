use super::*;

impl Root {
    pub(super) fn follow_snapshot(
        &mut self,
        model: &Entity<Model>,
        ui_changed: bool,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        sync_locale(model.read(cx).store.locale().to_owned(), cx);
        self.refresh_title_bar(model, cx);
        self.control_panel.follow(model, window.is_window_active(), cx);
        if ui_changed {
            self.follow_ui(window, cx);
            cx.notify();
        }
        if self.failure.take().is_some() {
            let bare = self.welcome.is_some();
            self.title_bar.update(cx, |bar, cx| bar.set_bare(bare, cx));
            cx.notify();
        }
        self.onboard(window, cx);
        let side_id = model.read(cx).store.snapshot.pointer("/sideConversation/id").and_then(|id| id.as_str());
        if side_id != self.side.as_ref().map(|panel| panel.read(cx).id.as_str()) {
            self.side = BtwPanel::mount(&model, window, cx);
            if self.side.is_none() {
                self.composer.update(cx, |composer, cx| composer.focus(window, cx));
            }
            cx.notify();
        }
    }

    pub(super) fn on_model_event(
        &mut self,
        model: &Entity<Model>,
        event: &ModelEvent,
        window: &mut Window,
        cx: &mut Context<Self>,
    ) {
        match event {
            ModelEvent::Changed(changed) if changed.ui && !changed.snapshot => {
                self.follow_ui(window, cx);
                cx.notify();
            }
            ModelEvent::Changed(changed) if changed.snapshot => self.follow_snapshot(model, changed.ui, window, cx),
            ModelEvent::Window(action) => match action.as_str() {
                "minimize" => window.minimize_window(),
                "maximize" => window.zoom_window(),
                "close" => window.remove_window(),
                other => eprintln!("codebun-ui: unknown window action {other}"),
            },
            ModelEvent::Other(name, _) if name == "closeRequested" => close_dialog::request_close(window, cx),
            ModelEvent::Other(name, _) if name == "$ready" => {
                window.remove_notification::<ReloadFailure>(cx);
                if self.failure.is_none() && self.welcome.is_none() {
                    self.title_bar.update(cx, |bar, cx| bar.set_bare(false, cx));
                }
                cx.notify();
                let count = close_dialog::pending(cx).len();
                if count > 0 {
                    model.read(cx).call("setUnsavedFileCount", json!({ "count": count }), cx).detach();
                }
            }
            ModelEvent::Other(name, payload) if name == "$readyFailed" => {
                if model.read(cx).ready {
                    let title = crate::design::i18n::pick(
                        model.read(cx).store.locale(),
                        "Falha ao recarregar a interface",
                        "Could not reload the interface",
                    );
                    let detail = payload.as_str().unwrap_or_default().to_owned();
                    window.push_notification(Notification::error(detail).title(title).id::<ReloadFailure>(), cx);
                    return;
                }
                self.failure = Some(payload.as_str().unwrap_or_default().to_owned());
                self.title_bar.update(cx, |bar, cx| bar.set_bare(true, cx));
                cx.notify();
            }
            ModelEvent::Other(name, payload) if name == "modal" => match payload["kind"].as_str() {
                Some("usage") => shell::navigate(model, "usage", cx),
                Some("orchestrator" | "work") => shell::open_agent(model, None, cx),
                Some("file") if payload["path"].is_string() => shell::navigate(model, "files", cx),
                _ => {}
            },
            ModelEvent::Other(name, payload) if name == "navigate" => match payload["view"].as_str() {
                Some("task") => shell::open_agent(model, payload["id"].as_str().map(str::to_owned), cx),
                _ => shell::navigate(model, "files", cx),
            },
            ModelEvent::Other(name, payload) if name == "toast" => {
                let text = payload.get("text").and_then(|value| value.as_str()).unwrap_or_default().to_owned();
                let note = match payload.get("kind").and_then(|value| value.as_str()) {
                    Some("error") => Notification::error(text),
                    _ => Notification::info(text),
                };
                window.push_notification(note, cx);
            }
            _ => {}
        }
    }

    pub(super) fn apply_preview(&mut self, cx: &mut Context<Self>) {
        let width = self.sizes.preview;
        self.chat_side.update(cx, |side, cx| {
            if side.width != width {
                side.width = width;
                cx.notify();
            }
        });
    }

    pub(super) fn apply_sidebar(&self, window: &Window, cx: &mut Context<Self>) {
        let width = self.fit_workbench(window, cx).sidebar;
        if Theme::global(cx).sidebar_width != width {
            cx.global_mut::<Theme>().sidebar_width = width;
            cx.refresh_windows();
        }
    }

    pub(super) fn follow_workbench_bounds(&mut self, window: &Window, cx: &mut Context<Self>) {
        let (available, _) = self.workbench_space(window, cx);
        self.horizontal_resize = self.horizontal_resize.filter(|resize| resize.is_at_width(available.width));
        self.apply_sidebar(window, cx);
    }

    pub(super) fn follow_ui(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let previous = std::mem::replace(&mut self.ui, self.model.read(cx).store.ui.clone());
        self.horizontal_resize = self.horizontal_resize.and_then(|resize| resize.keep_for_visibility(&previous, &self.ui));
        let changed_view = previous.view != self.ui.view;
        let left_terminal = previous.panel
            && !self.ui.panel
            && self.ui.view == "agent"
            && window.context_stack().iter().any(|context| context.contains("Terminal"));
        self.mount_shown_screens(window, cx);
        self.apply_sidebar(window, cx);
        if (changed_view || left_terminal) && !self.ui.palette && !window.has_active_dialog(cx) {
            if self.ui.view == "agent" {
                self.composer.update(cx, |composer, cx| composer.focus(window, cx));
            } else {
                self.screen_focus.focus(window, cx);
            }
        }
    }
}
