use super::*;

pub(super) fn with_file_actions(root: Stateful<Div>, cx: &mut Context<Files>) -> Stateful<Div> {
    with_navigation_actions(with_tab_actions(root, cx), cx)
}

pub(super) fn with_tab_actions(root: Stateful<Div>, cx: &mut Context<Files>) -> Stateful<Div> {
    root.on_action(cx.listener(|this, _: &Save, window, cx| {
        if let Some(tab) = this.active() {
            tab.update(cx, |tab, cx| tab.save(None, window, cx)).detach();
        }
    }))
    .on_action(cx.listener(|this, _: &SaveAs, window, cx| {
        if let Some(tab) = this.active() {
            tab.update(cx, |tab, cx| tab.save_as(window, cx));
        }
    }))
    .on_action(cx.listener(|this, _: &CloseTab, window, cx| this.close_active(window, cx)))
    .on_action(cx.listener(|_, _: &ToggleWrap, _, cx| toggle_wrap(cx)))
    .on_action(cx.listener(|this, _: &ReopenTab, window, cx| this.reopen_closed_tab(window, cx)))
    .on_action(cx.listener(|this, _: &NextTab, window, cx| {
        let panes = this.panes.step(1);
        this.apply_panes(panes, window, cx)
    }))
    .on_action(cx.listener(|this, _: &PreviousTab, window, cx| {
        let panes = this.panes.step(-1);
        this.apply_panes(panes, window, cx)
    }))
    .on_action(cx.listener(|this, _: &SplitEditor, window, cx| {
        let panes = this.panes.split(None);
        this.apply_panes(panes, window, cx)
    }))
}

pub(super) fn with_navigation_actions(root: Stateful<Div>, cx: &mut Context<Files>) -> Stateful<Div> {
    root.on_action(cx.listener(|this, _: &GotoLine, window, cx| {
        if let Some(tab) = this.active() {
            tab.update(cx, |tab, cx| tab.open_go_to_line(window, cx));
        }
    }))
    .on_action(cx.listener(|this, _: &GotoSymbol, window, cx| {
        if let Some(tab) = this.active() {
            symbols::go_to_symbol(tab, this.ui_locale(cx), window, cx);
        }
    }))
    .on_action(cx.listener(|this, _: &references::FindReferences, window, cx| this.find_references(window, cx)))
    .on_action(cx.listener(|this, action: &ShowCallHierarchy, window, cx| this.show_call_hierarchy(action, window, cx)))
    .on_action(cx.listener(Files::find_lens_references))
    .on_action(cx.listener(|this, _: &rename::RenameSymbol, window, cx| this.rename_symbol(window, cx)))
    .on_action(cx.listener(|this, _: &GoBack, window, cx| this.travel_history(-1, window, cx)))
    .on_action(cx.listener(|this, _: &GoForward, window, cx| this.travel_history(1, window, cx)))
    .on_mouse_down(
        MouseButton::Navigate(NavigationDirection::Back),
        cx.listener(|this, _, window, cx| this.travel_history(-1, window, cx)),
    )
    .on_mouse_down(
        MouseButton::Navigate(NavigationDirection::Forward),
        cx.listener(|this, _, window, cx| this.travel_history(1, window, cx)),
    )
    .on_action(cx.listener(|this, _: &RecentFiles, window, cx| this.show_popup(false, window, cx)))
    .on_action(cx.listener(|this, _: &RecentPlaces, window, cx| this.show_popup(true, window, cx)))
    .on_action(cx.listener(|this, _: &SearchProject, window, cx| {
        this.explorer.update(cx, |explorer, cx| explorer.replace(true, window, cx));
    }))
    .on_action(|_: &review::RoundChanges, window, cx| review::open_here(window, cx))
    .on_action(cx.listener(|this, _: &TogglePreview, window, cx| {
        if let Some(tab) = this.active() {
            tab.update(cx, |tab, cx| tab.toggle_preview(window, cx));
        }
    }))
}
