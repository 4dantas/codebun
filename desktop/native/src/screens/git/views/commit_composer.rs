use std::rc::Rc;

use super::*;
use crate::screens::git::request_target;
use gpui_kit::component::Selectable as _;
use gpui_kit::component::button::ButtonCustomVariant;

pub(in crate::screens::git) fn commit_button_label(staged_count: usize, is_amending: bool, ui_locale: &'static str) -> String {
    let (bare, counted) = if is_amending { ("amendShort", "amendWithCount") } else { ("commit", "commitWithCount") };
    if staged_count == 0 {
        translate(ui_locale, bare).to_owned()
    } else {
        translate(ui_locale, counted).replace("{count}", &staged_count.to_string())
    }
}

impl GitView {
    pub(super) fn commit_composer(&self, status: &Status, window: &Window, cx: &mut Context<Self>) -> Div {
        let actions = self.commit_toolbar(status, cx);
        let theme = Theme::global(cx);
        let is_generating = self.repository.commit_message_task.is_some();
        let focused = !is_generating && self.fields.commit_message.focus_handle(cx).is_focused(window);
        let textarea = Textarea::new(&self.fields.commit_message)
            .appearance(false)
            .small()
            .disabled(self.repository.is_busy || is_generating)
            .aria_label(self.translate("message"))
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line);
        let card = div()
            .flex()
            .flex_col()
            .rounded(theme.radius_xl)
            .border_1()
            .border_color(if focused { theme.accent.opacity(0.7) } else { theme.line_subtle })
            .bg(theme.raised)
            .child(textarea)
            .child(actions);
        div().flex_shrink_0().px(px(12.)).py(px(8.)).child(card).when(!self.repository.commit_message_error.is_empty(), |composer| {
            composer.child(
                div().pt(px(6.)).text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.error).child(self.repository.commit_message_error.clone()),
            )
        })
    }

    fn commit_toolbar(&self, status: &Status, cx: &mut Context<Self>) -> Div {
        let generate = self.generate_message_button(cx);
        let is_amending = self.repository.is_amending;
        let has_no_committable_head = status.head.is_none() || status.operation.is_some();
        let amend = compact_icon_button("git-amend", "History", self.translate("amend"), Theme::global(cx))
            .toggled(is_amending)
            .selected(is_amending)
            .disabled(
                has_no_committable_head
                    || self.repository.is_busy
                    || self.scope.switching
                    || self.repository.commit_message_task.is_some(),
            )
            .on_click(cx.listener(|view, _, window, cx| view.toggle_amend(window, cx)));
        let commit = self.commit_button(status, cx);
        div().flex().flex_wrap().items_center().gap(px(4.)).px(px(6.)).pb(px(6.)).child(generate).child(amend).child(commit.ml_auto())
    }

    pub(in crate::screens::git) fn toggle_amend(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.repository.commit_message_error = SharedString::default();
        if self.repository.is_amending {
            self.leave_amend(window, cx);
        } else {
            self.repository.is_amending = true;
            self.repository.amend_head = self.repository.status.as_ref().and_then(|status| status.head.clone());
            self.prefill_head_message(window, cx);
        }
        cx.notify();
    }

    pub(in crate::screens::git) fn leave_amend(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let draft = self.draft_outside_amend(cx);
        self.repository.forget_amend();
        self.set_commit_message(&draft, window, cx);
    }

    fn draft_outside_amend(&self, cx: &App) -> String {
        let message = self.commit_message_text(cx);
        if self.repository.amend_prefill.as_ref() == Some(&message) { String::new() } else { message }
    }

    fn prefill_head_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if !self.commit_message_text(cx).trim().is_empty() {
            return;
        }
        let answer = self.plugin_request("headMessage", json!({}), cx);
        self.repository.head_message_task = Some(cx.spawn_in(window, async move |this, cx| {
            let answer = answer.await;
            let _ = this.update_in(cx, |this, window, cx| {
                this.repository.head_message_task = None;
                match answer {
                    Ok(message) => this.apply_head_message(message.as_str().unwrap_or_default(), window, cx),
                    Err(error) => this.repository.commit_message_error = error.into(),
                }
                cx.notify();
            });
        }));
    }

    pub(in crate::screens::git) fn apply_head_message(&mut self, message: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.repository.is_amending && self.commit_message_text(cx).trim().is_empty() {
            self.set_commit_message(message, window, cx);
            self.repository.amend_prefill = Some(self.commit_message_text(cx));
        }
    }

    pub(in crate::screens::git) fn commit_message_text(&self, cx: &App) -> String {
        self.fields.commit_message.read(cx).value().to_string()
    }

    pub(in crate::screens::git) fn set_commit_message(&self, message: &str, window: &mut Window, cx: &mut App) {
        let message = message.to_owned();
        self.fields.commit_message.update(cx, |field, cx| field.set_value(message, window, cx));
    }

    pub(in crate::screens::git) fn keep_commit_draft(&mut self, cx: &App) {
        let draft = self.draft_outside_amend(cx);
        if !draft.is_empty() {
            self.commit_drafts.insert(self.draft_repository.clone(), draft);
        }
    }

    pub(in crate::screens::git) fn restore_commit_draft(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.draft_repository = request_target(&self.scope, &self.root).repository_path();
        let draft = self.commit_drafts.remove(&self.draft_repository).unwrap_or_default();
        self.set_commit_message(&draft, window, cx);
    }

    pub(in crate::screens::git) fn ask_to_generate_commit_message(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.commit_message_text(cx).trim().is_empty() {
            return self.generate_commit_message(window, cx);
        }
        let question = self.translate("replaceMessageQuestion").to_owned();
        self.ask_confirmation(question, Rc::new(Self::generate_commit_message), window, cx);
    }

    fn generate_message_button(&self, cx: &mut Context<Self>) -> Button {
        let theme = Theme::global(cx);
        let is_generating = self.repository.commit_message_task.is_some();
        let has_empty_message = self.fields.commit_message.read(cx).value().trim().is_empty();
        let short_label = self.translate("commitMessageGenerateShort");
        let tooltip = self.translate(if is_generating { "commitMessageGenerating" } else { "commitMessageGenerate" });
        let label = if has_empty_message && !is_generating { short_label } else { tooltip };
        let variant =
            ButtonCustomVariant::new(cx).foreground(theme.accent).hover(theme.accent.opacity(0.12)).active(theme.accent.opacity(0.2));
        Button::new("git-generate-message")
            .custom(variant)
            .small()
            .h(theme.control.xs)
            .accessibility_label(label)
            .tooltip(tooltip)
            .when(!is_generating, |button| button.child(svg_icon("Sparkles").with_size(theme.icon.md)))
            .when(has_empty_message, |button| button.child(short_label))
            .when(!has_empty_message, |button| button.w(theme.control.xs).px_0())
            .loading(is_generating)
            .disabled(self.scope.switching || !self.repository.can_generate_commit_message())
            .on_click(cx.listener(|view, _, window, cx| view.ask_to_generate_commit_message(window, cx)))
    }

    fn commit_button(&self, status: &Status, cx: &mut Context<Self>) -> Stateful<Div> {
        let height = Theme::global(cx).control.xs;
        let shortcut = if cx.platform_info().is_mac() { "⌘ Enter" } else { "Ctrl+Enter" };
        let commit = Button::new("git-commit")
            .small()
            .h(height)
            .primary()
            .label(commit_button_label(status.staged_count(), self.repository.is_amending, self.scope.ui_locale))
            .disabled(!self.can_commit(cx))
            .on_click(cx.listener(|view, _, window, cx| view.commit(window, cx)));
        let action = if self.repository.is_amending { "amend" } else { "commit" };
        let (hint, keys) = if status.has_conflicts() { ("commitConflict", None) } else { (action, Some(shortcut.into())) };
        div()
            .id("git-commit-shortcut")
            .flex_shrink_0()
            .tooltip(crate::design::key_badge::tooltip_with_shortcut(self.translate(hint).into(), keys))
            .child(commit)
    }
}
