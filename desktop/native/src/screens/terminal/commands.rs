use super::*;

pub fn active_tab_and_count(model: &Entity<Model>, cx: &App) -> (Option<(String, String)>, usize) {
    let terminals: Vec<TerminalInfo> = list(&model.read(cx).store, "/terminals");
    let selected = panel_of(model, cx).and_then(|panel| panel.read(cx).selected.clone());
    let active = active_terminal(&terminals, selected.as_deref()).map(|terminal| (terminal.id.clone(), terminal.title.clone()));
    (active, tab_terminals(&terminals, selected.as_deref()).len())
}

pub(super) fn panel_of(model: &Entity<Model>, cx: &App) -> Option<Entity<TerminalPanel>> {
    let view = cx.try_global::<MountedPanels>()?.0.get(&model.entity_id())?.clone();
    view.downcast::<TerminalPanel>().ok()
}

pub fn run_panel_command(model: &Entity<Model>, command: PanelCommand, window: &mut Window, cx: &mut App) {
    let Ok(panel) = mount(model, window, cx).downcast::<TerminalPanel>() else { return };
    panel.update(cx, |panel, cx| {
        let selected = panel.selected.clone();
        let current = active_terminal(&panel.state.terminals, selected.as_deref()).map(|t| t.id.clone());
        match command {
            PanelCommand::New => {
                let root = panel.new_terminal_root_id();
                panel.open_shell(true, Some(root), cx);
            }
            PanelCommand::Next => {
                if let Some(id) = neighbor_tab_id(&panel.state.terminals, selected.as_deref(), 1) {
                    panel.select(id, cx);
                }
            }
            PanelCommand::Close => {
                if let Some(id) = current {
                    panel.close_terminal(&id, cx);
                }
            }
            PanelCommand::Clear => {
                if let Some(id) = current {
                    let screen = panel.screen(&id, window, cx);
                    screen.update(cx, |screen, cx| screen.clear(cx));
                    panel.select(id, cx);
                }
            }
        }
    });
}

pub fn run_project_command(model: &Entity<Model>, root_id: String, id: String, WindowScope { window, cx }: WindowScope<'_, App>) {
    let terminal_scope = model.read(cx).store.workspace_scope().terminal_scope().to_owned();
    let answer = model.read(cx).call("projectCommandRun", json!({ "rootId": root_id, "id": id }), cx);
    let model = model.clone();
    window
        .spawn(cx, async move |cx| {
            let result = answer.await;
            let _ = cx.update(|window, cx| match result {
                _ if model.read(cx).store.workspace_scope().terminal_scope() != terminal_scope => {}
                Ok(info) => {
                    model.update(cx, |model, cx| {
                        model.set_ui(cx, |ui| {
                            ui.panel = true;
                            ui.panel_tab = None;
                        })
                    });
                    if let Some(id) = info["id"].as_str() {
                        select_terminal(&model, id.to_owned(), cx);
                    }
                }
                Err(error) => window.push_notification(Notification::error(error), cx),
            });
        })
        .detach();
}

pub(crate) fn select_terminal(model: &Entity<Model>, id: String, cx: &mut App) {
    let panel = cx.try_global::<MountedPanels>().and_then(|panels| panels.0.get(&model.entity_id())).cloned();
    if let Some(panel) = panel.and_then(|view| view.downcast::<TerminalPanel>().ok()) {
        panel.update(cx, |panel, cx| panel.select(id, cx));
    }
}
