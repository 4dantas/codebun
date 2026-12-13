use super::*;
use gpui_kit::component::Selectable as _;
use gpui_kit::component::button::ButtonCustomVariant;

pub(in crate::screens::git) fn commit_button_label(staged_count: usize, ui_locale: &'static str) -> String {
    if staged_count == 0 {
        translate(ui_locale, "commit").to_owned()
    } else {
        translate(ui_locale, "commitWithCount").replace("{count}", &staged_count.to_string())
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
        let amend = compact_icon_button("git-amend", "History", self.translate("amend"), Theme::global(cx))
            .toggled(is_amending)
            .selected(is_amending)
            .disabled(
                status.head.is_none() || self.repository.is_busy || self.scope.switching || self.repository.commit_message_task.is_some(),
            )
            .on_click(cx.listener(|view, _, _, cx| {
                view.repository.is_amending = !view.repository.is_amending;
                view.repository.commit_message_error = SharedString::default();
                cx.notify();
            }));
        let commit = self.commit_button(status, cx);
        div().flex().items_center().gap(px(4.)).px(px(6.)).pb(px(6.)).child(generate).child(amend).child(div().flex_1()).child(commit)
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
            .on_click(cx.listener(|view, _, window, cx| view.generate_commit_message(window, cx)))
    }

    fn commit_button(&self, status: &Status, cx: &mut Context<Self>) -> Stateful<Div> {
        let height = Theme::global(cx).control.xs;
        let shortcut = if cx.platform_info().is_mac() { "⌘ Enter" } else { "Ctrl+Enter" };
        let commit = Button::new("git-commit")
            .small()
            .h(height)
            .primary()
            .label(commit_button_label(status.staged_count(), self.scope.ui_locale))
            .disabled(!self.can_commit(cx))
            .on_click(cx.listener(|view, _, window, cx| view.commit(window, cx)));
        let (hint, keys) = if status.has_conflicts() { ("commitConflict", None) } else { ("commit", Some(shortcut.into())) };
        div()
            .id("git-commit-shortcut")
            .flex_shrink_0()
            .tooltip(crate::design::key_badge::tooltip_with_shortcut(self.translate(hint).into(), keys))
            .child(commit)
    }
}
