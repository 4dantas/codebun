use std::time::Duration;

use gpui_kit::*;

use super::{Files, TestRuns, init, toggle_blame};
use crate::host::model::Model;

const LANGUAGE_SERVER_WAIT_STEP: Duration = Duration::from_millis(50);
const MAX_LANGUAGE_SERVER_WAIT_STEPS: usize = 40;

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum EditorCommand {
    FindReferences,
    CallHierarchy,
    RenameSymbol,
    ToggleBlame,
    ClearTestRuns,
}

pub(super) struct EditorRequest(Option<EditorCommand>);

impl Global for EditorRequest {}

pub(crate) fn run_in_editor(command: EditorCommand, model: &Entity<Model>, cx: &mut App) {
    init(cx);
    match command {
        EditorCommand::ToggleBlame => toggle_blame(cx),
        EditorCommand::ClearTestRuns => TestRuns::clear(cx),
        _ => cx.set_global(EditorRequest(Some(command))),
    }
    model.update(cx, |model, cx| model.navigate("files", cx));
}

impl Files {
    pub(super) fn take_editor_request(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if cx.try_global::<EditorRequest>().is_none_or(|request| request.0.is_none()) {
            return;
        }
        let Some(command) = cx.global_mut::<EditorRequest>().0.take() else { return };
        let requested_tab = self.active().map(|tab| tab.entity_id());
        cx.spawn_in(window, async move |this, cx| {
            for _ in 0..MAX_LANGUAGE_SERVER_WAIT_STEPS {
                let is_waiting = this.update(cx, |this, cx| this.is_awaiting_language_server(cx)).unwrap_or(false);
                if !is_waiting {
                    break;
                }
                cx.background_executor().timer(LANGUAGE_SERVER_WAIT_STEP).await;
            }
            let _ = this.update_in(cx, |this, window, cx| {
                let is_tab_still_shown = this.active().map(|tab| tab.entity_id()) == requested_tab;
                if is_tab_still_shown && this.model.read(cx).store.ui.view == "files" {
                    this.run_editor_command(command, window, cx);
                }
            });
        })
        .detach();
    }

    fn is_awaiting_language_server(&self, cx: &App) -> bool {
        self.active().is_some_and(|tab| tab.read(cx).language_server().is_none())
    }

    fn run_editor_command(&mut self, command: EditorCommand, window: &mut Window, cx: &mut Context<Self>) {
        match command {
            EditorCommand::FindReferences => self.find_references(window, cx),
            EditorCommand::CallHierarchy => self.show_call_hierarchy(&super::ShowCallHierarchy { offset: None }, window, cx),
            EditorCommand::RenameSymbol => self.rename_symbol(window, cx),
            EditorCommand::ToggleBlame | EditorCommand::ClearTestRuns => {}
        }
    }
}
