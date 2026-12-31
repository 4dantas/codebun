use crate::design::ViewStyle;
use crate::screens::files::ui::ButtonStyle;
use gpui_kit::component::button::ButtonVariants as _;
use gpui_kit::component::input::Input;
use gpui_kit::component::{Disableable as _, Selectable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use regex::Regex;

use super::super::model::{basename, resolve};
use super::super::ui::{Tone, button, fill};
use super::super::{DocumentRef, open_document, text};
use super::{MAX_MATCHES, Match, Receipt, Search, ToggleCase, ToggleRegex, first_match_range, highlighter};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::design::theme::Theme;

pub(super) fn scope_text(files: usize, ui_locale: &'static str) -> String {
    let text = if files == 1 { text::search_scope_one(ui_locale) } else { text::search_scope(ui_locale) };
    fill(text, &[("files", &files.to_string())])
}

impl Render for Search {
    fn render(&mut self, _: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let ui_locale = self.ui_locale(cx);
        let typed = self.typed(cx);
        let is_too_short = typed.chars().count() < 2;
        let files = (!is_too_short).then(|| self.files(cx)).flatten();
        let failure = (!is_too_short)
            .then(|| self.result.as_ref().filter(|(scope, _)| *scope == self.scope(cx)))
            .flatten()
            .and_then(|(_, rows)| rows.as_ref().err().cloned());
        let is_loading = !is_too_short && self.root.is_some() && files.is_none() && failure.is_none();
        let listed = files.as_ref().map_or(0, Vec::len);
        let has_unsaved_matches = files.as_ref().is_some_and(|files| self.has_dirty(files.iter().map(|(path, _)| path.as_str())));
        let is_capped = files.is_some() && self.result.as_ref().is_some_and(|(_, rows)| rows.as_ref().is_ok_and(|rows| rows.len() >= MAX_MATCHES));
        let is_review_disabled = listed == 0 || has_unsaved_matches || self.busy;
        let locale = ui_locale;
        let fields = self.search_fields(locale, is_review_disabled, ViewStyle { locale: ui_locale, theme: &theme }, cx);
        let list = self.result_list(files.as_ref(), is_capped, ViewStyle { locale: ui_locale, theme: &theme }, cx);
        div()
            .key_context("ProjectSearch")
            .on_action(cx.listener(|this, _: &ToggleRegex, _, cx| this.toggle(true, cx)))
            .on_action(cx.listener(|this, _: &ToggleCase, _, cx| this.toggle(false, cx)))
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .child(fields)
            .when(listed > 0, |panel| panel.child(search_scope(listed, ui_locale, &theme)))
            .when(has_unsaved_matches, |panel| panel.child(search_note(text::search_dirty(ui_locale).into(), theme.warning, &theme)))
            .when_some(self.receipt.as_ref(), |panel, receipt| panel.child(self.undo_button(receipt, ui_locale, &theme, cx)))
            .when_some(self.error.clone(), |panel, error| panel.child(search_note(error, theme.error, &theme)))
            .when(is_loading, |panel| panel.child(search_note(text::project_loading(ui_locale).into(), theme.muted, &theme)))
            .when(is_too_short, |panel| panel.child(search_note(text::search_hint(ui_locale).into(), theme.muted, &theme)))
            .when_some(failure, |panel, error| self.show_search_error(panel, SearchError { error, locale, ui_locale }, &theme, cx))
            .child(list)
    }
}

struct SearchError<'a> {
    error: String,
    locale: &'a str,
    ui_locale: &'static str,
}

struct SearchMatch<'a> {
    row_id: usize,
    path: &'a str,
    found: &'a Match,
}

struct SearchResultHeading<'a> {
    index: usize,
    path: &'a str,
    match_count: usize,
}

impl Search {
    fn undo_button(&self, receipt: &Receipt, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let is_disabled = self.busy || self.has_dirty(receipt.paths.iter().map(String::as_str));
        div().flex().flex_shrink_0().px(px(8.)).py(px(4.)).child(
            button("search-undo", text::search_undo(ui_locale), ButtonStyle { tone: Tone::Default, is_compact: true, theme })
                .disabled(is_disabled)
                .when(!is_disabled, |button| button.on_click(cx.listener(|search, _, window, cx| search.undo(window, cx)))),
        )
    }

    fn show_search_error(
        &self,
        panel: Div,
        SearchError { error, locale, ui_locale }: SearchError<'_>,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let is_bad_pattern = self.regex && {
            let lowercase_error = error.to_lowercase();
            lowercase_error.contains("regex") || lowercase_error.contains("regular expression")
        };
        if is_bad_pattern {
            let title = pick(locale, "Expressão regular inválida", "Invalid regular expression");
            return panel
                .child(search_note(title.into(), theme.error, theme))
                .child(search_note(error, theme.muted, theme).font_family(theme.mono.clone()));
        }
        panel.child(search_note(text::project_error(ui_locale).into(), theme.error, theme))
            .child(search_note(error, theme.error, theme))
            .child(
                div().flex().px(px(12.)).child(
                    button("search-retry", text::retry(ui_locale), ButtonStyle { tone: Tone::Default, is_compact: true, theme })
                        .on_click(cx.listener(|search, _, _, cx| {
                            search.result = None;
                            search.search(cx);
                        })),
                ),
            )
    }

    fn match_toggles(&self, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let option = |id: &'static str, face: &'static str, label: &'static str, is_regex: bool| {
            let is_selected = if is_regex { self.regex } else { self.match_case };
            div()
                .id(SharedString::from(format!("{id}-tooltip")))
                .tooltip(crate::design::key_badge::tooltip(label))
                .child(kit::small_button(id, face)
                    .ghost()
                    .size(theme.control.xs)
                    .p_0()
                    .font_family(theme.mono.clone())
                    .accessibility_label(label)
                    .selected(is_selected)
                    .toggled(is_selected)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(move |this, _, _, cx| this.toggle(is_regex, cx))))
        };
        div()
            .flex()
            .flex_shrink_0()
            .gap(px(2.))
            .child(option("search-case", "Aa", pick(locale, "Diferenciar maiúsculas (Alt+C)", "Match case (Alt+C)"), false))
            .child(option("search-regex", ".*", pick(locale, "Expressão regular (Alt+R)", "Regular expression (Alt+R)"), true))
    }

    fn search_fields(
        &self,
        locale: &'static str,
        is_review_disabled: bool,
        ViewStyle { locale: ui_locale, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        div()
            .flex()
            .flex_col()
            .flex_shrink_0()
            .gap(px(4.))
            .px(px(8.))
            .py(px(6.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(4.))
                    .child(div().flex_1().min_w_0().child(
                        kit::search_input(&self.query, theme)
                            .disabled(self.busy)
                            .aria_label(text::search_find(ui_locale)),
                    ))
                    .child(self.match_toggles(locale, theme, cx)),
            )
            .child(
                Input::new(&self.replacement)
                    .disabled(self.busy)
                    .aria_label(text::replace_with(ui_locale)),
            )
            .when(self.regex, |this| {
                let help = pick(locale, "Na substituição, $1 é o primeiro grupo.", "In the replacement, $1 is the first group.");
                this.child(div().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(help))
            })
            .child(
                button(
                    "search-review",
                    text::search_review(ui_locale),
                    ButtonStyle { tone: Tone::Default, is_compact: true, theme },
                )
                .disabled(is_review_disabled)
                .when(!is_review_disabled, |this| this.on_click(cx.listener(|this, _, window, cx| this.preview(window, cx)))),
            )
    }

    fn result_list(
        &self,
        files: Option<&Vec<(String, Vec<Match>)>>,
        is_capped: bool,
        ViewStyle { locale: ui_locale, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let highlight_pattern = highlighter(&self.typed(cx), self.regex, self.match_case);
        let note = |message: String| search_note(message, theme.subtle, theme);
        let root_path = self.root.as_ref().map(|root| root.path.clone()).unwrap_or_default();
        let mut list = div().id("search-results").flex().flex_col().flex_1().min_h_0().overflow_y_scroll().px(px(6.)).pb(px(8.));
        if files.is_some_and(|files| files.is_empty()) {
            list = list.child(note(text::replace_empty(ui_locale).into()));
        }
        let mut row_id = 0usize;
        for (index, (path, rows)) in files.into_iter().flatten().enumerate() {
            list = list.child(self.result_heading(
                SearchResultHeading { index, path, match_count: rows.len() },
                ui_locale,
                theme,
                cx,
            ));
            for found in rows {
                row_id += 1;
                list =
                    list.child(self.result_line(SearchMatch { row_id, path, found }, &root_path, highlight_pattern.as_ref(), cx));
            }
        }
        if is_capped {
            list = list.child(note(text::search_capped(ui_locale).into()));
        }
        list
    }

    fn result_heading(
        &self,
        SearchResultHeading { index, path, match_count }: SearchResultHeading<'_>,
        ui_locale: &'static str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let dismissed_path = path.to_owned();
        let dismiss_label = fill(text::replace_dismiss(ui_locale), &[("name", basename(path))]);
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(4.))
            .h(theme.control.sm)
            .pl(px(8.))
            .pr(px(4.))
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .line_height(theme.text_xs.line)
            .text_color(theme.muted)
            .child(div().flex_1().min_w_0().truncate().child(path.to_owned()))
            .child(crate::screens::settings::ui::badge(match_count.to_string(), theme.muted, theme))
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new(("search-dismiss", index), "X", dismiss_label, theme),
                    self.busy,
                    cx.listener(move |this, _, _, cx| {
                        if !this.busy {
                            this.excluded_files.insert(dismissed_path.clone());
                            cx.notify();
                        }
                    }),
                ),
            )
    }

    fn result_line(
        &self,
        SearchMatch { row_id, path, found }: SearchMatch<'_>,
        root_path: &str,
        highlight_pattern: Option<&Regex>,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let theme = Theme::global(cx).clone();
        let line = found.text.trim_end().to_owned();
        let highlight = highlight_pattern
            .and_then(|pattern| first_match_range(&line, pattern))
            .map(|range| (range, HighlightStyle { background_color: Some(theme.warning.opacity(0.25)), ..Default::default() }));
        let target = DocumentRef { path: resolve(&found.path, root_path), line: Some(found.line), reveal: false };
        div()
            .id(("search-match", row_id))
            .role(Role::Button)
            .aria_label(format!("{path}:{} {line}", found.line))
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .h(theme.control.sm)
            .pl(px(16.))
            .pr(px(8.))
            .rounded(theme.radius_md)
            .cursor_pointer()
            .hover(|style| style.bg(theme.hover))
            .active(|style| style.bg(theme.active))
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(div().w(px(32.)).flex().flex_shrink_0().justify_end().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(found.line.to_string()))
            .child(div().flex_1().min_w_0().truncate().child(StyledText::new(line).with_highlights(highlight)))
            .on_click(cx.listener(move |this, _, _, cx| open_document(target.clone(), &this.model, cx)))
    }
}

fn search_note(message: String, color: Hsla, theme: &Theme) -> Div {
    div().px(px(12.)).py(px(8.)).text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(color).child(message)
}


fn search_scope(file_count: usize, ui_locale: &'static str, theme: &Theme) -> Stateful<Div> {
    div()
        .id("search-scope")
        .flex()
        .flex_shrink_0()
        .items_center()
        .gap(px(6.))
        .px(px(12.))
        .py(px(4.))
        .font_family(theme.mono.clone())
        .text_size(theme.text_sm.size)
        .line_height(theme.text_sm.line)
        .text_color(theme.muted)
        .tooltip(crate::design::key_badge::tooltip(scope_text(file_count, ui_locale)))
        .child(kit::icon("File", theme.icon.xs, theme.muted))
        .child(file_count.to_string())
}
