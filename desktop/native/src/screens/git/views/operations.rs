use crate::design::WindowScope;
use crate::design::art::EmptyState;
use crate::screens::git::dialogs::GitOperation;
use super::*;
use crate::screens::git::repository::Operation;

impl GitView {
    pub(super) fn no_repository_state(&self, cx: &mut Context<Self>) -> Div {
        let init = Button::new("git-init")
            .small()
            .primary()
            .label(self.translate("initRepository"))
            .disabled(self.repository.is_busy || self.scope.switching)
            .on_click(cx.listener(|this, _, window, cx| {
                this.run_exclusive_request("init", json!({}), FollowUp::ShowOutput, WindowScope { window, cx });
            }));
        art::empty_state(
            EmptyState { art: Art::OpenFolder, title: self.translate("noRepository"), text: None, is_compact: false },
            Theme::global(cx),
        )
        .child(init)
    }

    pub(super) fn operation_banner(&self, status: &Status, cx: &mut Context<Self>) -> Option<Div> {
        let operation = status.operation?;
        let disabled = self.repository.is_busy || self.scope.switching;
        let proceed = Button::new("git-operation-continue")
            .small()
            .label(self.translate("continueOperation"))
            .disabled(disabled || status.has_conflicts())
            .on_click(cx.listener(move |this, _, window, cx| this.continue_operation(operation, window, cx)));
        let abort =
            Button::new("git-operation-abort").small().label(self.translate("abortOperation")).disabled(disabled).on_click(
                cx.listener(move |this, _, window, cx| {
                    let input = json!({"operation": operation, "action": "abort", "confirmed": true});
                    let title = this.translate("abortOperationQuestion").to_owned();
                    this.confirm(title, GitOperation { name: "operation", input, after: FollowUp::ShowOutput }, window, cx);
                }),
            );
        Some(self.action_banner(self.translate(operation.label()), Theme::global(cx)).child(proceed).child(abort))
    }

    pub(in crate::screens::git) fn continue_operation(&mut self, operation: Operation, window: &mut Window, cx: &mut Context<Self>) {
        let input = json!({"operation": operation, "action": "continue"});
        self.run_exclusive_request("operation", input, FollowUp::ShowOutput, WindowScope { window, cx });
    }

    pub(super) fn remote_button(&self, action: &'static str, label: &str, disabled: bool, cx: &mut Context<Self>) -> Button {
        Button::new(action)
            .small()
            .label(self.translate(label))
            .disabled(disabled)
            .on_click(cx.listener(move |this, _, window, cx| {
                this.run_exclusive_request("remote", json!({"action": action}), FollowUp::ShowOutput, WindowScope { window, cx });
            }))
    }

    pub(super) fn is_diverged(&self, status: &Status) -> bool {
        status.tracking.as_ref().is_some_and(|tracking| tracking.ahead > 0 && tracking.behind > 0)
    }

    pub(super) fn divergence_banner(&self, status: &Status, cx: &mut Context<Self>) -> Option<Div> {
        if !self.is_diverged(status) || status.operation.is_some() {
            return None;
        }
        let disabled = self.repository.is_busy || self.scope.switching;
        let merge = self.remote_button("merge", "mergeRemote", disabled, cx);
        let rebase = self.remote_button("rebase", "rebaseRemote", disabled, cx);
        Some(self.action_banner(self.translate("diverged"), Theme::global(cx)).child(merge).child(rebase))
    }

    pub(super) fn warning_line(&self, warning: SharedString, theme: &Theme) -> Div {
        div().px(px(16.)).py(px(8.)).text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line).text_color(theme.warning).child(warning)
    }

    fn action_banner(&self, label: &'static str, theme: &Theme) -> Div {
        div().flex().items_center().gap(px(8.)).px(px(16.)).py(px(8.))
            .border_b_1().border_color(theme.line_subtle)
            .child(div().flex_1().text_size(theme.text_sm.size).text_color(theme.warning).child(label))
    }
}
