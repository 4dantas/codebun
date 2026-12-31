use super::*;

impl Explorer {
    pub(super) fn row_badge(
        &self,
        index: usize,
        RowChanges { row, mark, changed_count }: RowChanges<'_>,
        theme: &Theme,
        ui_locale: &'static str,
    ) -> Option<Div> {
        let problems = self.problems.get(&row.path).copied().filter(|(errors, warnings)| errors + warnings > 0);
        let mut badge = div().flex().flex_shrink_0().items_center().gap(px(6.)).ml_auto().pl(px(4.));
        let mut has_badge = false;
        if let Some((errors, warnings)) = problems {
            has_badge = true;
            badge = badge.child(
                div()
                    .id(("problems", index))
                    .tooltip(crate::design::key_badge::tooltip(fill(
                        text::problems(ui_locale),
                        &[("errors", &errors.to_string()), ("warnings", &warnings.to_string())],
                    )))
                    .child(kit::icon(
                        if errors > 0 { "CircleAlert" } else { "TriangleAlert" },
                        theme.icon.xs,
                        if errors > 0 { theme.error } else { theme.warning },
                    )),
            );
        }
        if let Some(mark) = mark {
            has_badge = true;
            let (color, name) = match mark {
                'M' => (theme.warning, text::mark_modified(ui_locale)),
                'A' => (theme.success, text::mark_added(ui_locale)),
                'U' => (theme.success, text::mark_untracked(ui_locale)),
                'R' => (theme.info, text::mark_renamed(ui_locale)),
                'D' => (theme.error, text::mark_deleted(ui_locale)),
                _ => (theme.error, text::mark_conflict(ui_locale)),
            };
            badge = badge.child(
                div()
                    .id(("mark", index))
                    .w(px(12.))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .line_height(theme.text_xs.line)
                    .text_color(color)
                    .tooltip(crate::design::key_badge::tooltip(name))
                    .child(mark.to_string()),
            );
        } else if row.kind != Kind::File && changed_count > 0 {
            has_badge = true;
            let label = if changed_count == 1 {
                text::changed_one(ui_locale).to_owned()
            } else {
                fill(text::changed_many(ui_locale), &[("count", &changed_count.to_string())])
            };
            badge = badge.child(
                div()
                    .id(("count", index))
                    .tooltip(crate::design::key_badge::tooltip(label))
                    .child(div().size(px(6.)).rounded_full().bg(theme.warning)),
            );
        }
        has_badge.then_some(badge)
    }

    pub(super) fn row_name(&self, row: &Row, mark: Option<char>, theme: &Theme) -> AnyElement {
        let renaming = self.editing.as_ref().is_some_and(|(kind, path)| *kind == Editing::Rename && *path == row.path);
        match (&self.name, renaming) {
            (Some(input), true) => div().flex_1().min_w_0().child(Input::new(input).xsmall()).into_any_element(),
            _ => div()
                .truncate()
                .when(self.current.as_deref() == Some(&row.path), |this| this.text_color(theme.accent))
                .when(mark == Some('D'), |this| this.line_through())
                .child(row.name.clone())
                .into_any_element(),
        }
    }
}
