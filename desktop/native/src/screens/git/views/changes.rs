use super::*;

const SELECTED_CHANGE_BAR_WIDTH: Pixels = px(2.);

fn change_tone(kind: &str, theme: &Theme) -> Hsla {
    match kind {
        "added" | "untracked" => theme.success,
        "deleted" => theme.error,
        "conflict" => theme.warning,
        _ => theme.info,
    }
}

impl GitView {
    fn change_row(&self, index: usize, change: &Change, is_staged: bool, cx: &mut Context<Self>) -> Div {
        let is_selected = self.repository.selection.as_ref()
            .is_some_and(|(path, selected_is_staged)| *path == change.path && *selected_is_staged == is_staged);
        let element_index = index * 2 + is_staged as usize;
        let toggle = self.stage_toggle(element_index, change, is_staged, cx);
        let trailing_action = if change.conflict {
            Some(self.resolve_file_button(index, &change.path, cx))
        } else if !is_staged {
            Some(self.discard_button(index, change, cx))
        } else {
            None
        };
        let name_cell = self.change_name_cell(element_index, change, is_staged, cx);
        let theme = Theme::global(cx);
        let height = if change.file_name_and_directory().1.is_some() { theme.control.lg } else { theme.control.sm };
        let hover = theme.hover;
        let row = div()
            .relative()
            .h(height)
            .flex()
            .items_center()
            .gap(px(2.))
            .pl(px(8.))
            .pr(px(2.))
            .rounded(theme.radius)
            .when(is_selected, |row| {
                row.bg(theme.chrome).child(div().absolute().left(SELECTED_CHANGE_BAR_WIDTH).top(px(6.)).bottom(px(6.)).w(SELECTED_CHANGE_BAR_WIDTH).rounded_full().bg(theme.accent))
            })
            .hover(move |style| style.bg(hover))
            .child(name_cell.child(self.change_mark(element_index, change, is_staged, theme)).child(change_name(change, theme)))
            .child(toggle)
            .children(trailing_action);
        div().px(px(6.)).pb(px(2.)).child(row)
    }

    fn change_mark(&self, element_index: usize, change: &Change, is_staged: bool, theme: &Theme) -> impl IntoElement + use<> {
        let mark = if change.conflict { "!" } else if is_staged { &change.index } else { &change.worktree };
        let kind = match mark {
            "A" => "added",
            "?" => "untracked",
            "D" => "deleted",
            "!" => "conflict",
            _ => "modified",
        };
        let tone = change_tone(kind, theme);
        hinted(("git-mark", element_index), self.translate(kind))
            .size(theme.icon.md)
            .flex_shrink_0()
            .items_center()
            .justify_center()
            .rounded_full()
            .bg(tone.opacity(0.15))
            .text_color(tone)
            .text_size(theme.text_xs.size)
            .font_weight(FontWeight::SEMIBOLD)
            .child(mark.to_owned())
    }

    fn stage_toggle(&self, element_index: usize, change: &Change, is_staged: bool, cx: &mut Context<Self>) -> AnyElement {
        let (action, icon, label) = if is_staged { ("unstage", "Minus", "unstageFile") } else { ("stage", "Plus", "stageFile") };
        let request = json!({"path": change.path, "action": action});
        icon_action(
            kit::IconButton::new(("git-stage", element_index), icon, self.translate_with_name(label, &change.path), Theme::global(cx)),
            self.repository.is_busy,
            cx.listener(move |view, _, window, cx| {
                view.run_exclusive_request("change", request.clone(), FollowUp::ShowOutput, window, cx);
            }),
        )
    }

    fn discard_button(&self, index: usize, change: &Change, cx: &mut Context<Self>) -> AnyElement {
        let path = change.path.clone();
        icon_action(
            kit::IconButton::new(("git-discard", index), "Trash2", self.translate_with_name("discardFile", &change.path), Theme::global(cx)),
            self.repository.is_busy,
            cx.listener(move |view, _, window, cx| {
                let request = json!({"path": path, "staged": false});
                view.run_exclusive_request("diff", request, FollowUp::ConfirmDiscard(path.clone()), window, cx);
            }),
        )
    }

    pub(super) fn changes_tab(&self, wide: bool, window: &Window, cx: &mut Context<Self>) -> Div {
        let Some(status) = &self.repository.status else { return div() };
        let groups: Vec<_> = [true, false].into_iter().filter_map(|staged| self.change_group(status, staged, cx)).collect();
        let diff = self.selected_diff(cx);
        let composer = self.commit_composer(status, window, cx);
        let conflicts = self.conflict_banner(status, cx);
        let theme = Theme::global(cx);
        let aside = div()
            .id("git-files")
            .flex()
            .flex_col()
            .overflow_y_scroll()
            .bg(theme.surface)
            .border_color(theme.line_subtle)
            .map(|aside| match wide {
                true => aside.w(px(280.)).h_full().flex_shrink_0().border_r_1(),
                false => aside.w_full().h(relative(0.5)).flex_shrink_0().border_b_1(),
            })
            .children(conflicts)
            .child(composer)
            .when(status.changes.is_empty(), |aside| aside.child(art::empty_state(Art::Sessions, self.translate("clean"), None, true, theme).h_auto()))
            .children(groups);
        let main = div().flex_1().min_w_0().min_h_0().p(px(12.)).map(|main| match diff {
            Some(diff) => main.child(diff),
            None if !status.changes.is_empty() => main.child(empty_note(self.translate("selectFile"), theme)),
            None => main,
        });
        div().size_full().flex().when(!wide, |this| this.flex_col()).child(aside).child(main)
    }

    fn change_group(&self, status: &Status, staged: bool, cx: &mut Context<Self>) -> Option<Div> {
        let grouped: Vec<_> = status.changes.iter().enumerate().filter(|(_, change)| change.belongs_to_group(staged)).collect();
        if grouped.is_empty() {
            return None;
        }
        let count = grouped.len();
        let rows: Vec<_> = grouped.into_iter().map(|(index, change)| self.change_row(index, change, staged, cx)).collect();
        let heading = group_heading(self.translate(if staged { "staged" } else { "unstaged" }), count, Theme::global(cx));
        Some(div().pb(px(4.)).child(heading).children(rows))
    }

    fn selected_diff(&self, cx: &mut Context<Self>) -> Option<Div> {
        let view = cx.entity().downgrade();
        self.repository.selection.as_ref().map(|(path, staged)| {
            let theme = Theme::global(cx);
            div()
                .size_full()
                .flex()
                .flex_col()
                .gap(px(12.))
                .children(self.diff_layout_toggle(self.repository.diff.as_ref(), "changes", &view, theme))
                .when(!self.repository.patch_error.is_empty(), |this| this.child(error_line(self.repository.patch_error.clone(), theme)))
                .when_some(self.repository.diff.as_ref(), |this, diff| {
                    this.child(div().flex_1().min_h_0().child(self.diff_body(diff, Some((&view, path, *staged)), cx)))
                })
        })
    }

    fn change_name_cell(&self, element_index: usize, change: &Change, staged: bool, cx: &mut Context<Self>) -> Stateful<Div> {
        let path = change.path.clone();
        div()
            .id(("git-file", element_index))
            .flex_1()
            .min_w_0()
            .h_full()
            .flex()
            .items_center()
            .gap(px(8.))
            .tooltip(crate::design::key_badge::tooltip(path.clone()))
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                this.select((path.clone(), staged), window, cx);
                let root = this.repository.status.as_ref().map(|status| status.root.as_str());
                let is_double_click = event.click_count() == 2;
                if is_double_click
                    && let Some(path) = links::resolve_under(&path, root)
                {
                    open_document(DocumentRef { path, line: None, reveal: false }, &this.model, cx);
                }
            }))
    }
}

fn change_name(change: &Change, theme: &Theme) -> Div {
    let (file_name, directory) = change.file_name_and_directory();
    div()
        .min_w_0()
        .flex_1()
        .flex()
        .flex_col()
        .font_family(theme.sans.clone())
        .child(div().truncate().text_color(theme.fg).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(file_name.to_owned()))
        .when_some(directory, |name, directory| {
            name.child(div().truncate().text_color(theme.subtle).text_size(theme.text_xs.size).line_height(theme.text_xs.line).child(directory.to_owned()))
        })
}
