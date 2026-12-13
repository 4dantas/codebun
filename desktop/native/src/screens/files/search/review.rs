use gpui_kit::component::{Disableable as _, WindowExt as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::super::text;
use super::super::ui::{Tone, button, fill, frame};
use super::view::scope_text;
use super::{PlanFile, Search};
use crate::design::theme::Theme;

impl Search {
    pub(super) fn open_review(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let search = cx.entity();
        let theme = Theme::global(cx).clone();
        window.open_dialog(cx, move |dialog, _, cx| {
            let this = search.read(cx);
            let ui_locale = this.ui_locale(cx);
            let Some((choices, plan)) = &this.review else { return dialog };
            let is_stale = *choices != this.plan_choices_key(cx);
            let busy = this.busy;
            let is_apply_disabled = busy || is_stale || plan.files.is_empty() || this.has_dirty(plan.files.iter().map(|file| file.path.as_str()));
            let footer = review_footer(search.clone(), busy, is_apply_disabled, ui_locale, &theme);
            let scope = scope_text(plan.files.len(), ui_locale);
            let files = plan.files.iter().enumerate().map(|(index, file)| planned_file(index, file, ui_locale, &theme));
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
                        .child(div().id("replace-files").flex().flex_col().gap(px(12.)).max_h(px(420.)).overflow_y_scroll().children(files)),
                )
                .footer(footer)
        });
    }
}

fn review_footer(search: Entity<Search>, busy: bool, is_apply_disabled: bool, ui_locale: &'static str, theme: &Theme) -> Div {
    div()
        .flex()
        .justify_end()
        .gap(px(8.))
        .child(button("replace-cancel", text::cancel(ui_locale), Tone::Ghost, false, theme).disabled(busy).when(!busy, |this| {
            this.on_click(|_, window, cx| window.close_dialog(cx))
        }))
        .child(
            button("replace-apply", text::search_apply(ui_locale), Tone::Primary, false, theme).disabled(is_apply_disabled)
                .when(!is_apply_disabled, |this| this.on_click(move |_, window, cx| search.update(cx, |this, cx| this.apply(window, cx)))),
        )
}

fn planned_file(index: usize, file: &PlanFile, ui_locale: &'static str, theme: &Theme) -> Div {
    div()
        .flex()
        .flex_col()
        .flex_shrink_0()
        .gap(px(8.))
        .p(px(12.))
        .rounded(theme.radius)
        .border_1()
        .border_color(theme.line)
        .child(div().font_family(theme.mono.clone()).text_size(theme.text_sm.size).line_height(theme.text_sm.line).child(format!("{} · {}", file.path, file.count)))
        .child(
            div()
                .flex()
                .gap(px(12.))
                .child(text_column(text::search_before(ui_locale), &file.before, (index, 0), theme))
                .child(text_column(text::search_after(ui_locale), &file.after, (index, 1), theme)),
        )
}

fn text_column(label: &str, body: &str, id: (usize, usize), theme: &Theme) -> Div {
    div()
        .flex()
        .flex_col()
        .flex_1()
        .min_w_0()
        .gap(px(4.))
        .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(label.to_owned()))
        .child(
            div()
                .id(("replace-text", id.0 * 2 + id.1))
                .max_h(px(256.))
                .overflow_scroll()
                .p(px(8.))
                .rounded(theme.radius)
                .border_1()
                .border_color(theme.line)
                .bg(theme.surface)
                .font_family(theme.mono.clone())
                .text_size(theme.text_code.size)
                .line_height(theme.text_code.line)
                .child(body.to_owned()),
        )
}
