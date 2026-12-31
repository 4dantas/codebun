use super::*;

impl RoundView {
    pub(super) fn heading(&self, locale_code: &'static str, theme: &Theme, cx: &App) -> Div {
        let round = cx.global::<Round>();
        let total: usize = self.entries.iter().map(|entry| entry.hunks.len()).sum();
        let summary = if round.key.is_empty() {
            pick(locale_code, "Nenhuma rodada para revisar ainda.", "No round to review yet.").to_owned()
        } else {
            let separator = if locale_code == "fr" { " :" } else { ":" };
            let counts = text::hunks_in_files(total as u64, self.entries.len() as u64, locale_code);
            format!("{}{separator} {counts}", round.title(locale_code, theme))
        };
        let choices = self.checkpoints.clone();
        let mut heading = div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(div().flex_1().text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(summary));
        if choices.len() > 1 {
            let model = self.model.clone();
            heading = heading.child(
                Button::new("round-pick")
                    .small()
                    .outline()
                    .label(pick(locale_code, "Outra rodada…", "Another round…"))
                    .dropdown_menu(move |menu, _, _| {
                        choices.iter().fold(menu, |menu, checkpoint| {
                            let model = model.clone();
                            let choice = (
                                checkpoint["rootId"].as_str().unwrap_or_default().to_owned(),
                                checkpoint["ref"].as_str().unwrap_or_default().to_owned(),
                            );
                            menu.item(
                                PopupMenuItem::new(Self::label(checkpoint))
                                    .on_click(move |_, _, cx| load(&model, Some(choice.clone()), cx)),
                            )
                        })
                    }),
            );
        }
        heading
    }

    pub(super) fn file_list(&self, locale_code: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut list = div()
            .id("round-files")
            .flex()
            .flex_col()
            .w(px(240.))
            .flex_shrink_0()
            .h_full()
            .overflow_y_scroll()
            .px(px(6.))
            .border_r_1()
            .border_color(theme.line_subtle);
        for (index, entry) in self.entries.iter().enumerate() {
            list = list.child(self.file_row(index, entry, ViewStyle { locale: locale_code, theme }, cx));
        }
        list
    }

    pub(super) fn file_row(
        &self,
        index: usize,
        entry: &ReviewedFile,
        ViewStyle { locale: locale_code, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let round = cx.global::<Round>();
        let is_selected = self.selected.as_deref() == Some(entry.path.as_str());
        let seen = round.seen.contains(&entry.path);
        let is_done = entry.text.is_some() && entry.hunks.is_empty();
        let (icon_name, color) = match () {
            _ if is_done => ("CheckCircle2", theme.success),
            _ if seen => ("Eye", theme.subtle),
            _ => ("Circle", theme.accent),
        };
        let detail = match entry.kind {
            Kind::Binary => pick(locale_code, "binário", "binary").to_owned(),
            Kind::Deleted => pick(locale_code, "apagado", "deleted").to_owned(),
            _ if entry.base.is_none() => pick(locale_code, "sem revisão", "not reviewable").to_owned(),
            _ => entry.hunks.len().to_string(),
        };
        let path = entry.path.clone();
        div()
            .id(("round-file", index))
            .relative()
            .min_h(theme.control.sm)
            .flex()
            .items_center()
            .gap(px(6.))
            .px(px(8.))
            .py(px(4.))
            .rounded(theme.radius_md)
            .cursor_pointer()
            .when(is_selected, |this| this.bg(theme.chrome).child(crate::screens::files::ui::selection_marker(theme)))
            .hover(|style| style.bg(theme.hover))
            .active(|style| style.bg(theme.active))
            .on_click(cx.listener(move |view, _, _, cx| view.select(path.clone(), cx)))
            .child(kit::icon(icon_name, theme.icon.sm, color))
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .overflow_hidden()
                    .text_ellipsis()
                    .whitespace_nowrap()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .when(!seen && !is_done, |this| this.font_weight(FontWeight::MEDIUM))
                    .child(entry.relative_path.clone()),
            )
            .child(
                div()
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(theme.subtle)
                    .child(detail),
            )
    }

    pub(super) fn reviewable_pane(
        &self,
        shown: &Shown,
        entry: &ReviewedFile,
        ViewStyle { locale: locale_code, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let is_undoable = matches!(entry.kind, Kind::Changed | Kind::Created) && !self.working;
        let render = hunk_buttons(cx.entity().downgrade(), entry.path.clone(), is_undoable, locale_code);
        let file_bar = Self::file_bar(entry, is_undoable, ViewStyle { locale: locale_code, theme }, cx);
        let diff = if entry.hunks.is_empty() {
            note(theme, pick(locale_code, "Tudo revisado neste arquivo.", "Everything in this file is reviewed.").to_owned())
                .px(px(12.))
                .into_any_element()
        } else {
            LineComments::wire(
                &shown.comments,
                AnnotatedDiff { diff: Diff::new(&shown.state), extra: hunk_annotations(entry) },
                render,
                cx,
            )
            .size_full()
            .into_any_element()
        };
        div()
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .h_full()
            .child(file_bar)
            .child(div().flex_1().min_h_0().child(diff))
            .into_any_element()
    }

    pub(super) fn diff_pane(&self, locale_code: &'static str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        match (&self.shown, self.selected.as_deref().and_then(|path| self.entry(path))) {
            (Some(shown), Some(entry)) if shown.path == entry.path => self.reviewable_pane(shown, entry, ViewStyle { locale: locale_code, theme }, cx),
            (_, Some(entry)) if entry.base.is_none() => note(theme,
                pick(locale_code, "Este arquivo não pode ser revisado por trecho. Use \"Revisar alterações\" no chat.", "This file cannot be reviewed by hunk. Use \"Review changes\" in the chat.")
                    .to_owned(),
            )
            .px(px(12.))
            .into_any_element(),
            _ => note(theme, pick(locale_code, "Escolha um arquivo.", "Choose a file.").to_owned()).px(px(12.)).into_any_element(),
        }
    }

    pub(super) fn file_bar(
        entry: &ReviewedFile,
        is_undoable: bool,
        ViewStyle { locale: locale_code, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let (keep_path, undo_path) = (entry.path.clone(), entry.path.clone());
        div()
            .flex()
            .items_center()
            .min_h(theme.control.lg)
            .gap(px(6.))
            .px(px(8.))
            .py(px(4.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .font_family(theme.mono.clone())
                    .child(entry.relative_path.clone()),
            )
            .child(
                Button::new("round-file-keep")
                    .small()
                    .h(theme.control.xs)
                    .ghost()
                    .disabled(entry.hunks.is_empty())
                    .label(pick(locale_code, "Manter arquivo", "Keep file"))
                    .on_click(cx.listener(move |view, _, _, cx| view.keep_in_file(&keep_path, None, cx))),
            )
            .child(
                Button::new("round-file-undo")
                    .small()
                    .h(theme.control.xs)
                    .ghost()
                    .disabled(entry.hunks.is_empty() || !is_undoable)
                    .label(pick(locale_code, "Desfazer arquivo", "Undo file"))
                    .on_click(cx.listener(move |view, _, window, cx| view.undo_in_file(&undo_path, None, window, cx))),
            )
    }

    pub(super) fn dialog_actions(&self, locale_code: &'static str) -> Div {
        let model = self.model.clone();
        div()
            .mt(px(16.))
            .flex()
            .justify_end()
            .gap(px(8.))
            .child(
                Button::new("round-close")
                    .small()
                    .ghost()
                    .label(pick(locale_code, "Fechar", "Close"))
                    .on_click(|_, window, cx| window.close_dialog(cx)),
            )
            .child(
                Button::new("round-chat")
                    .small()
                    .primary()
                    .label(pick(locale_code, "Anexar comentários e voltar ao chat", "Attach comments and return to chat"))
                    .on_click(move |_, window, cx| {
                        window.close_dialog(cx);
                        model.update(cx, |model, cx| model.navigate("agent", cx));
                    }),
            )
    }
}
