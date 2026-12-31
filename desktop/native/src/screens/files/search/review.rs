use crate::design::ViewStyle;
use crate::screens::files::ui::ButtonStyle;
use gpui_kit::component::diff::{Diff, DiffFile, DiffMode, DiffState};
use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::super::model::relative;
use super::super::review::unified;
use super::super::text;
use super::super::ui::{Tone, button, fill, frame};
use super::view::scope_text;
use super::{Plan, PlanFile, Search};
use crate::design::theme::Theme;

impl Search {
    pub(super) fn prepare_review(&mut self, choices: String, plan: Plan, window: &mut Window, cx: &mut Context<Self>) {
        self.busy = true;
        let root = self.root.as_ref().map_or_else(String::new, |root| root.path.clone());
        let compared_files = plan.files.clone();
        let comparison = cx.background_spawn(async move { DiffFile::parse(&plan_patch(&compared_files, &root)) });
        cx.spawn_in(window, async move |this, cx| {
            let compared = comparison.await;
            this.update_in(cx, |this, window, cx| {
                this.busy = false;
                cx.notify();
                if this.plan_choices_key(cx) != choices {
                    return;
                }
                match compared {
                    Ok(diff_files) => {
                        this.review = Some((choices, plan));
                        this.open_review(diff_files, window, cx);
                    }
                    Err(error) => this.error = Some(error.to_string()),
                }
            })
            .ok();
        })
        .detach();
    }

    fn open_review(&mut self, diff_files: Vec<DiffFile>, window: &mut Window, cx: &mut Context<Self>) {
        let search = cx.entity();
        let theme = Theme::global(cx).clone();
        let diff = cx.new(|cx| DiffState::new(diff_files, cx).with_mode(DiffMode::Split));
        window.open_dialog(cx, move |dialog, _, cx| {
            let this = search.read(cx);
            let ui_locale = this.ui_locale(cx);
            let Some((choices, plan)) = &this.review else { return dialog };
            let is_stale = *choices != this.plan_choices_key(cx);
            let busy = this.busy;
            let is_apply_disabled = busy || is_stale || plan.files.is_empty() || this.has_dirty(plan.files.iter().map(|file| file.path.as_str()));
            let footer = review_footer(search.clone(), busy, is_apply_disabled, ViewStyle { locale: ui_locale, theme: &theme });
            let scope = scope_text(plan.files.len(), ui_locale);
            let counts = fill(text::search_counts(ui_locale), &[("count", &plan.replaced.to_string()), ("files", &plan.files.len().to_string())]);
            frame(dialog, text::search_title(ui_locale), 760., &theme)
                .overlay_closable(!busy)
                .child(
                    div()
                        .flex()
                        .flex_col()
                        .gap(px(8.))
                        .child(div().font_weight(FontWeight::MEDIUM).child(counts))
                        .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(scope))
                        .when(is_stale, |this| this.child(div().text_color(theme.warning).child(text::search_changed(ui_locale))))
                        .when_some(this.error.clone(), |this, error| this.child(div().text_color(theme.error).child(error)))
                        .when(plan.files.is_empty(), |this| this.child(text::search_nothing(ui_locale)))
                        .when(!plan.files.is_empty(), |this| this.child(div().h(px(420.)).child(Diff::new(&diff).size_full()))),
                )
                .footer(footer)
        });
    }
}

fn review_footer(
    search: Entity<Search>,
    busy: bool,
    is_apply_disabled: bool,
    ViewStyle { locale: ui_locale, theme }: ViewStyle<'static, '_>,
) -> Div {
    div()
        .flex()
        .justify_end()
        .gap(px(8.))
        .child(button("replace-cancel", text::cancel(ui_locale), ButtonStyle { tone: Tone::Ghost, is_compact: false, theme }).disabled(busy).when(!busy, |this| {
            this.on_click(|_, window, cx| window.close_dialog(cx))
        }))
        .child(
            button("replace-apply", text::search_apply(ui_locale), ButtonStyle { tone: Tone::Primary, is_compact: false, theme }).disabled(is_apply_disabled)
                .when(!is_apply_disabled, |this| this.on_click(move |_, window, cx| search.update(cx, |this, cx| this.apply(window, cx)))),
        )
}

fn plan_patch(files: &[PlanFile], root: &str) -> String {
    files.iter().map(|file| unified(relative(&file.path, root), &file.before, &file.after)).collect()
}

#[cfg(test)]
mod tests {
    use gpui_kit::component::diff::DiffFile;

    use super::{PlanFile, plan_patch};

    #[test]
    fn the_review_shows_each_file_from_its_first_change_relative_to_the_project() {
        let before: String = (1..=40).map(|line| format!("line {line}\n")).collect();
        let after = before.replace("line 30\n", "line thirty\n");
        let file = PlanFile { path: "/w/app/src/a.ts".into(), before, after };
        let patch = plan_patch(&[file], "/w/app");
        assert!(patch.contains("diff --git a/src/a.ts b/src/a.ts"), "{patch}");
        assert!(patch.contains("@@ -27,7 +27,7 @@"), "{patch}");
        assert!(!patch.contains("line 1\n"), "{patch}");
        assert_eq!(DiffFile::parse(&patch).unwrap().len(), 1);
    }
}
