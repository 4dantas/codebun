use super::*;

impl Rename {
    pub(super) fn key_hints(&self, enter_action: &'static str, theme: &Theme) -> Div {
        div().flex().gap(px(12.)).text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).children(
            [
                crate::design::key_badge::key_hint("Enter", enter_action, theme),
                crate::design::key_badge::key_hint("Esc", pick(&self.locale, "cancela", "cancels"), theme),
            ],
        )
    }

    pub(super) fn stage_body(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        match &self.stage {
            RenameStage::Typing => div()
                .flex()
                .flex_col()
                .gap(px(6.))
                .w(px(280.))
                .child(Input::new(&self.field).aria_label(pick(&self.locale, "Novo nome", "New name")))
                .child(self.key_hints(pick(&self.locale, "renomeia", "renames"), theme)),
            RenameStage::Waiting => div().w(px(280.)).child(
                div().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(pick(
                    &self.locale,
                    "Preparando alterações…",
                    "Preparing changes…",
                )),
            ),
            RenameStage::Review(changes) => self.review_body(changes, theme, cx),
        }
    }

    pub(super) fn review_body(&self, changes: &[FileChange], theme: &Theme, cx: &mut Context<Self>) -> Div {
        let edit_count: usize = changes.iter().map(FileChange::selected_count).sum();
        let selected_files = changes.iter().filter(|change| change.selected_count() > 0).count();
        let heading = match (edit_count, selected_files) {
            (1, 1) => pick(&self.locale, "1 mudança em 1 arquivo", "1 change in 1 file"),
            (_, 1) => pick(&self.locale, "{count} mudanças em 1 arquivo", "{count} changes in 1 file"),
            _ => pick(&self.locale, "{count} mudanças em {files} arquivos", "{count} changes in {files} files"),
        };
        let title = heading.replace("{count}", &edit_count.to_string()).replace("{files}", &selected_files.to_string());
        let root = self.files.upgrade().map(|files| files.read(cx).active_root.clone()).unwrap_or_default();
        let selection = Theme { muted: theme.accent, ..theme.clone() };
        let rows = changes
            .iter()
            .enumerate()
            .map(|(index, change)| self.review_row(ReviewEntry { index, change, root: &root }, &selection, cx));
        div()
            .flex()
            .flex_col()
            .gap(px(8.))
            .w(px(420.))
            .child(
                div().font_weight(FontWeight::MEDIUM).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(title),
            )
            .child(div().id("rename-files").flex().flex_col().max_h(px(240.)).overflow_y_scroll().children(rows))
            .child(self.review_actions(edit_count == 0, theme, cx))
    }

    pub(super) fn review_row(
        &self,
        ReviewEntry { index, change, root }: ReviewEntry<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let name = relative(&change.path, root).to_owned();
        let selected = change.selected_count();
        let label = format!("{} ({selected}/{})", name, change.edits.len());
        let icon = if selected == 0 {
            "Square"
        } else if selected == change.edits.len() {
            "Check"
        } else {
            "Minus"
        };
        let header = div()
            .flex()
            .items_center()
            .gap(px(6.))
            .h(theme.control.xs)
            .child(
                kit::icon_button(("toggle-file", index), icon, name.clone(), theme)
                    .aria_label(label.clone())
                    .aria_toggled(if selected == 0 {
                        Toggled::False
                    } else if selected == change.edits.len() {
                        Toggled::True
                    } else {
                        Toggled::Mixed
                    })
                    .on_click(cx.listener(move |this, _, _, cx| this.select_change(index, None, cx))),
            )
            .child(file_icon(&name, theme.icon.sm, theme))
            .child(div().flex_1().min_w_0().truncate().child(label));
        let rows = change.previews.iter().enumerate().map(|(edit_index, preview)| {
            let selected = change.selected[edit_index];
            let preview = preview.clone();
            let button_id = SharedString::from(format!("select-{index}-{edit_index}"));
            div()
                .flex()
                .items_center()
                .gap(px(6.))
                .pl(px(12.))
                .text_size(theme.text_xs.size)
                .child(
                    kit::icon_button(button_id, if selected { "Check" } else { "Square" }, preview.clone(), theme)
                        .aria_toggled(if selected { Toggled::True } else { Toggled::False })
                        .on_click(cx.listener(move |this, _, _, cx| this.select_change(index, Some(edit_index), cx))),
                )
                .child(
                    div().flex_1().min_w_0().truncate().text_color(if selected { theme.fg } else { theme.subtle }).child(preview),
                )
        });
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .child(header)
            .children(rows)
    }

    pub(super) fn select_change(&mut self, index: usize, edit: Option<usize>, cx: &mut Context<Self>) {
        if let RenameStage::Review(changes) = &mut self.stage {
            changes[index].toggle(edit);
            cx.notify();
        }
    }

    pub(super) fn review_actions(&self, empty: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let action_theme = Theme { muted: theme.accent, ..theme.clone() };
        let apply = kit::IconButton::new("rename-apply", "Check", pick(&self.locale, "Aplicar", "Apply"), &action_theme);
        div()
            .flex()
            .items_center()
            .justify_end()
            .gap(px(8.))
            .child(div().flex_1().child(self.key_hints(pick(&self.locale, "aplica", "applies"), theme)))
            .child(
                kit::icon_button("rename-cancel", "X", pick(&self.locale, "Cancelar", "Cancel"), theme)
                    .on_click(cx.listener(|this, _, window, cx| this.close(true, window, cx))),
            )
            .child(kit::disabled_icon_button(apply, empty, cx.listener(|this, _, window, cx| this.confirm(window, cx))))
    }
}
