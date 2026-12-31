use super::*;

impl Root {
    pub(super) fn observe_escape(window: &mut Window, cx: &mut Context<Self>) -> Subscription {
        let window_id = window.window_handle().window_id();
        cx.observe_keystrokes(move |this: &mut Self, event, window, cx| {
            let is_not_plain_escape =
                event.keystroke.key != "escape" || event.keystroke.modifiers.modified() || event.action.is_some();
            if is_not_plain_escape
                || window.window_handle().window_id() != window_id
                || window.default_prevented()
                || window.has_active_dialog(cx)
            {
                return;
            }
            if this.ui.view != "agent" || this.ui.palette || this.welcome.is_some() || this.failure.is_some() {
                return;
            }
            if window.focused(cx).is_none() || event.context_stack.iter().any(|context| context.contains("AgentColumn")) {
                this.bars.update(cx, |bars, cx| bars.escape(window, cx));
            }
        })
    }

    pub(super) fn intercept_shortcuts(window: &mut Window, cx: &mut Context<Self>) -> Subscription {
        let window_id = window.window_handle().window_id();
        let weak_root = cx.entity().downgrade();
        cx.intercept_keystrokes(move |event, window, cx| {
            if window.window_handle().window_id() != window_id {
                return;
            }
            let _ = weak_root.update(cx, |this, cx| {
                if this.handle_keystroke(&event.keystroke, window, cx) {
                    cx.stop_propagation();
                }
            });
        })
    }

    pub(super) fn handle_keystroke(&mut self, keystroke: &Keystroke, window: &mut Window, cx: &mut Context<Self>) -> bool {
        let contexts = window.context_stack();
        let has_context = |name: &str| contexts.iter().any(|context| context.contains(name));
        if has_context(crate::screens::autopilot::SCREEN_CONTEXT) {
            return false;
        }
        let shortcut_context = ShortcutContext {
            terminal: has_context("Terminal"),
            composer: has_context("AgentColumn") && has_context("Input"),
            editor: has_context("Editor")
                || self.ui.view == "agent"
                    && cx.try_global::<crate::conversation::agent::search::Open>().is_some_and(|open| open.0),
            workbench: self.is_workbench_visible(cx),
            dialog: window.has_active_dialog(cx),
            whiteboard: has_context("Whiteboard"),
            files: has_context("Files"),
            chat: self.ui.view == "agent",
            session_row_focused: self.ui.view == "agent" && self.sessions.read(cx).has_focused_session_row(window),
        };
        if self.control_panel.forward_shortcut(keystroke, || {
            let is_workspace_idle =
                !shortcut_context.dialog && !self.ui.palette && !shortcut_context.terminal && !shortcut_context.editor;
            is_workspace_idle
                && !shortcut_context.whiteboard
                && !has_context("Browser")
                && (!has_context("Input") || self.composer.read(cx).is_empty_field_focused(window, cx))
        }) {
            return true;
        }
        let model = self.model.clone();
        let Some(action) = shortcut(&keystroke.key, &keystroke.modifiers, shortcut_context, self.title_bar.read(cx).view_items())
        else {
            return false;
        };
        self.run_shortcut(&action, &model, window, cx);
        if !matches!(action, Shortcut::Palette | Shortcut::Search | Shortcut::Symbols) {
            model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = false));
        }
        true
    }

    pub(super) fn run_shortcut(&self, action: &Shortcut, model: &Entity<Model>, window: &mut Window, cx: &mut Context<Self>) {
        match action {
            Shortcut::Palette => match self.palette.clone().and_then(|view| view.downcast::<Palette>().ok()) {
                Some(palette) if self.ui.palette => palette.update(cx, |palette, cx| palette.close(window, cx)),
                _ => model.update(cx, |model, cx| model.set_ui(cx, |ui| ui.palette = true)),
            },
            Shortcut::Search => crate::screens::palette::open_files(model, cx),
            Shortcut::Symbols => crate::screens::palette::open_symbols(model, cx),
            Shortcut::Sidebar => shell::toggle_sidebar(model, cx),
            Shortcut::Panel => shell::toggle_panel(model, cx),
            Shortcut::OpenFile => crate::screens::files::pick_and_open(model, window, cx).detach(),
            Shortcut::OpenFolder => shell::run_command(model, "workspacePick", Value::Null, WindowScope { window, cx }),
            Shortcut::NewWindow => shell::run_command(model, "windowNew", Value::Null, WindowScope { window, cx }),
            Shortcut::View(view) => shell::navigate(model, view, cx),
            Shortcut::Agent => shell::open_agent(model, None, cx),
            Shortcut::Inspector => shell::toggle_inspector(model, cx),
            Shortcut::Space(number) => self.sessions.update(cx, |sessions, cx| sessions.select_space(*number, window, cx)),
            Shortcut::WorkspaceMenu if self.welcome.is_some() || self.failure.is_some() => {}
            Shortcut::WorkspaceMenu => {
                if self.ui.view != "agent" || !self.ui.sidebar {
                    shell::toggle_sidebar(model, cx);
                }
                self.sessions.update(cx, |sessions, cx| sessions.toggle_workspace_menu(window, cx));
            }
            Shortcut::Zoom(step) => crate::screens::settings::zoom(model, *step, cx),
            Shortcut::Session(step) => self.sessions.update(cx, |sessions, cx| sessions.step_session(*step, window, cx)),
            Shortcut::RenameSession => self.sessions.update(cx, |sessions, cx| sessions.rename_focused_session(window, cx)),
        }
    }
}
