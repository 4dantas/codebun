use super::*;
use crate::design::WindowScope;

impl Composer {
    pub(super) fn refresh(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let next = read_snapshot(&self.model.read(cx).store, self.fetched.as_ref());
        let moved = next.conversation != self.view.conversation;
        let project_changed = next.root_id != self.view.root_id
            || next.space_id != self.view.space_id
            || next.space_projects != self.view.space_projects;
        self.prepare_draft(&next, moved, project_changed, WindowScope { window, cx });
        self.sync_placeholder(&next, window, cx);
        if next != self.view {
            let stale = next.toolkit_stamp != self.view.toolkit_stamp;
            let moved_agent = models_scope(&next) != models_scope(&self.view);
            let access_changed = next.can_control_computer != self.view.can_control_computer
                || next.can_use_autopilot != self.view.can_use_autopilot;
            self.view = next;
            if access_changed {
                self.highlight(cx);
            }
            if moved || project_changed {
                self.load_learned_prompts(cx);
            }
            if moved {
                self.restore_rejected_drafts(window, cx);
            }
            if moved_agent {
                self.models_error = None;
                if self.models_open {
                    self.load_models(cx);
                }
            }
            if stale {
                self.count_toolkit(cx);
            }
            cx.notify();
        }
    }

    fn restore_rejected_drafts(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(drafts) = self.rejected_drafts.remove(&self.view.conversation) {
            for draft in drafts {
                self.restore_rejected_message(&draft, window, cx);
            }
        }
        self.save_now(window, cx);
    }

    fn prepare_draft(
        &mut self,
        next: &ComposerSnapshot,
        moved: bool,
        project_changed: bool,
        WindowScope { window, cx }: WindowScope<'_, Context<'_, Self>>,
    ) {
        if moved || project_changed {
            self.flush_prompt_learning(cx);
        }
        if moved || (self.view.dictation != next.dictation && matches!(next.dictation.as_deref(), None | Some("starting"))) {
            self.clear_dictation_preview(window, cx);
        }
        if self.view.conversation.is_empty() && !next.conversation.is_empty() && !next.welcome && window.focused(cx).is_none() {
            self.input.update(cx, |input, cx| input.focus(window, cx));
        }
        if moved {
            self.save = None;
            self.save_now(window, cx);
            self.restore_session_draft(&next.conversation, window, cx);
        }
    }

    fn sync_placeholder(&mut self, next: &ComposerSnapshot, window: &mut Window, cx: &mut Context<Self>) {
        let locale = next.locale.as_str();
        let placeholder = if next.connected && next.can_control_computer {
            pick(
                locale,
                "Peça algo ao agente — / para comandos, @ para arquivos e Copiloto",
                "Ask the agent for something — / for commands, @ for files and Copiloto",
            )
        } else if next.connected {
            pick(
                locale,
                "Peça algo ao agente — / para comandos, @ para arquivos",
                "Ask the agent for something — / for commands, @ for files",
            )
        } else if next.welcome {
            pick(locale, "Nenhuma pasta aberta", "No folder open")
        } else {
            pick(locale, "Nenhum agente conectado", "No agent connected")
        };
        if placeholder != self.placeholder {
            self.placeholder = placeholder;
            self.input.update(cx, |input, cx| input.set_placeholder(placeholder, window, cx));
        }
    }
}
