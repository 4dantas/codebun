use gpui_kit::component::Sizable as _;
use gpui_kit::component::input::{Editor, GoToDefinition, Input, ShowCompletions, ShowHover};
use gpui_kit::prelude::FluentBuilder as _;
use serde_json::Value;

use super::file_kind::is_markdown;
use super::*;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::screens::files::model::{abbreviate_home, breadcrumbs, is_inside, language_label};
use crate::screens::files::ui::{Tone, bar, button, file_icon, file_size, fill, toggle_icon_button};
use crate::screens::files::{Complete, FormatDocument, GoDefinition, Hover, blame, call_hierarchy, commands, review, set_editor_preferences, sticky, test_gutter, toggle_wrap};

impl Render for FileTab {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let ui_locale = self.ui_locale(cx);
        let header = Media::new(&self.model, &self.path).with_menu(self.header(ui_locale, &theme, cx).id("file-header"));
        let bars = self.notice_bars(ui_locale, &theme, cx);
        let body = self.body(ui_locale, &theme, window, cx);
        let status = self.status_bar(ui_locale, &theme, cx);
        let ask = self.ask_overlay(cx);
        div().track_focus(&self.focus_handle).flex().flex_col().size_full().child(header).children(bars).child(body).children(status).children(ask)
    }
}

impl FileTab {
    fn header(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let editable = self.editable();
        let mut header = div()
            .flex()
            .flex_wrap()
            .flex_shrink_0()
            .items_center()
            .min_h(theme.control.lg)
            .gap(px(4.))
            .pl(px(12.))
            .pr(px(6.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(file_icon(&self.name, theme.icon.sm, theme))
            .child(self.breadcrumb_trail(theme, cx))
            .child(
                div()
                    .flex_shrink_0()
                    .px(px(4.))
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.info)
                    .when(self.updated, |this| this.child(text::updated(ui_locale))),
            )
            .child(
                kit::icon_button("ask", "MessageSquareText", text::ask(ui_locale), theme)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| this.ask_agent("", window, cx))),
            );
        if self.previewable() {
            header = header.child(self.mode_switch(ui_locale, theme, cx));
            if self.mode != Mode::Code && let Some(document) = &self.preview {
                header = header.child(document.read(cx).contents_button(cx));
            }
        }
        if editable {
            header = self.with_view_toggles(header, ui_locale, theme, cx);
        }
        header = self.with_path_buttons(header, ui_locale, theme, cx);
        if editable && !self.missing {
            header = header.child(
                kit::icon_button("history", "History", text::history_title(ui_locale), theme)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, window, cx| this.open_history(window, cx))),
            );
        }
        if editable {
            let is_disabled = !self.dirty || self.recovery.is_some();
            header = header.child(
                kit::disabled_icon_button(
                    kit::IconButton::new("save", "Save", text::save(ui_locale), theme).stop_mouse_down_propagation(),
                    is_disabled,
                    cx.listener(|this, _, window, cx| this.save(None, window, cx).detach()),
                ),
            );
        }
        header
    }

    fn mode_switch(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let mut group = div().flex().flex_shrink_0().gap(px(2.)).px(px(4.)).border_x_1().border_color(theme.line_subtle);
        for (mode, name, label) in [
            (Mode::Code, "FileCode", text::code(ui_locale)),
            (Mode::Split, "Split", text::split(ui_locale)),
            (Mode::Preview, "Eye", text::preview(ui_locale)),
        ] {
            let id: &'static str = match mode {
                Mode::Code => "mode-code",
                Mode::Split => "mode-split",
                Mode::Preview => "mode-preview",
            };
            group = group.child(
                toggle_icon_button(id, name, label, self.mode == mode, theme)
                    .on_click(cx.listener(move |this, _, window, cx| this.set_mode(mode, window, cx))),
            );
        }
        group
    }

    fn with_view_toggles(&self, mut header: Div, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let preferences = cx.try_global::<EditorPreferences>().cloned().unwrap_or_default();
        header = header.child(toggle_icon_button("wrap", "WrapText", text::wrap(ui_locale), preferences.wrap, theme).on_click(cx.listener(|_, _, _, cx| {
            toggle_wrap(cx);
        })));
        header = header.child(toggle_icon_button("sticky", "Pin", text::sticky(ui_locale), !preferences.hide_sticky, theme).on_click(cx.listener(|_, _, _, cx| {
            set_editor_preferences(cx, |preferences| preferences.hide_sticky = !preferences.hide_sticky);
        })));
        let label = pick(ui_locale, "Autor da linha atual (blame)", "Current line's author (blame)");
        header = header.child(
            toggle_icon_button("blame", "GitBranch", label, !preferences.hide_blame, theme).on_click(cx.listener(|_, _, _, cx| blame::toggle(cx))),
        );
        let label = text::error_lens(ui_locale);
        header = header.child(
            toggle_icon_button("error-lens", "CircleAlert", label, !preferences.hide_error_lens, theme).on_click(cx.listener(|_, _, _, cx| {
                set_editor_preferences(cx, |preferences| preferences.hide_error_lens = !preferences.hide_error_lens);
            })),
        );
        let locale = ui_locale;
        header
            .child(toggle_icon_button("code-lens", "Focus", "Code Lens", preferences.code_lens, theme)
                .on_click(cx.listener(|_, _, _, cx| set_editor_preferences(cx, |preferences| preferences.code_lens = !preferences.code_lens))))
            .child(toggle_icon_button("inlay-hints", "Type", pick(locale, "Dicas de código", "Inlay hints"), preferences.inlay_hints, theme)
                .on_click(cx.listener(|_, _, _, cx| set_editor_preferences(cx, |preferences| preferences.inlay_hints = !preferences.inlay_hints))))
    }

    fn with_path_buttons(&self, header: Div, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        header
            .child(
                kit::icon_button("copy-path", if self.copied { "Check" } else { "Copy" }, text::copy_path(ui_locale, self.copied), theme)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, _, cx| this.copy_path(cx))),
            )
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new("reveal", "Locate", text::reveal(ui_locale), theme).stop_mouse_down_propagation(),
                    self.is_outside_workspace,
                    cx.listener(|this, _, _, cx| cx.emit(TabEvent::Reveal(this.path.clone()))),
                ),
            )
    }

    fn copy_path(&mut self, cx: &mut Context<Self>) {
        cx.write_to_clipboard(ClipboardItem::new_string(self.path.clone()));
        self.copied = true;
        cx.notify();
        cx.spawn(async move |this, cx| {
            cx.background_executor().timer(CONFIRMATION_FLASH).await;
            this.update(cx, |this, cx| {
                this.copied = false;
                cx.notify();
            })
            .ok();
        })
        .detach();
    }

    fn workspace_root_paths(&self, cx: &App) -> Vec<String> {
        self.model
            .read(cx)
            .store
            .snapshot
            .pointer("/conversation/workspace/folders")
            .and_then(Value::as_array)
            .map(|folders| {
                folders
                    .iter()
                    .filter_map(|folder| folder.get("path").and_then(Value::as_str))
                    .map(|path| path.trim_end_matches('/').to_owned())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn breadcrumb_trail(&self, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let workspace_roots = self.workspace_root_paths(cx);
        let crumbs = breadcrumbs(&self.path);
        let last = crumbs.len().saturating_sub(1);
        let mut folders = div().flex().min_w_0().items_center().overflow_hidden();
        let trail = div()
            .ml(px(4.))
            .flex()
            .flex_1()
            .min_w(px(160.))
            .items_center()
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size).line_height(theme.text_sm.line);
        let mut file = None;
        for (index, (name, target)) in crumbs.into_iter().enumerate() {
            let reachable = !self.is_outside_workspace && workspace_roots.iter().any(|root| target == *root || is_inside(&target, root));
            let crumb = cx.listener(move |_, _, _, cx| cx.emit(TabEvent::Reveal(target.clone())));
            let segment = div()
                .id(("crumb", index))
                .min_w_0()
                .truncate()
                .px(px(2.))
                .rounded(theme.radius_sm)
                .when(!reachable, |this| this.text_color(theme.subtle))
                .when(reachable, |this| {
                    this.cursor_pointer()
                        .when(index == last, |this| this.text_color(theme.fg))
                        .hover(|style| style.bg(theme.hover))
                        .on_click(crumb)
                })
                .child(name);
            if index == last {
                file = Some(segment.flex_shrink_0().max_w_full());
            } else {
                if index > 0 {
                    folders = folders.child(div().px(px(2.)).text_color(theme.disabled).child("/"));
                }
                folders = folders.child(segment);
            }
        }
        trail
            .when(last > 0, |trail| trail.child(folders).child(div().px(px(2.)).text_color(theme.disabled).child("/")))
            .children(file)
            .when(matches!(self.load, Load::Text { .. }) && self.mode != Mode::Preview, |trail| {
                trail.child(div().flex().min_w_0().items_center().overflow_hidden().children(sticky::crumbs(&self.sticky.path, theme, cx)))
            })
    }

    fn notice_bars(&mut self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Vec<AnyElement> {
        let plain = |message: String| bar(false, message, vec![], theme).into_any_element();
        let mut bars: Vec<AnyElement> = Vec::new();
        if self.has_draft_failure {
            bars.push(bar(true, text::draft_storage(ui_locale), vec![], theme).into_any_element());
        }
        bars.extend(self.draft_bar(ui_locale, theme, cx));
        bars.extend(self.missing_bar(ui_locale, theme, cx));
        bars.extend(review::band(self, theme, cx));
        if let Some(path) = &self.saved_as {
            bars.push(plain(fill(text::saved_as(ui_locale), &[("path", path)])));
        }
        if self.mode != Mode::Preview && self.board_dirty(cx) {
            bars.push(plain(text::drawing_pending(ui_locale).into()));
        }
        bars.extend(self.conflict_bar(ui_locale, theme, cx));
        if let Load::Text { truncated: true, size } = self.load {
            bars.push(plain(fill(text::truncated(ui_locale), &[("size", &file_size(size, ui_locale))])));
        }
        bars.extend(self.go_to_line_bar(ui_locale, theme));
        bars
    }

    fn draft_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let draft = self.recovery.as_ref()?;
        let mut message = fill(text::draft_found(ui_locale), &[("date", &history_date(draft.updated_at))]);
        if self.recovery_disk.as_ref().is_some_and(|disk| draft.changed(&disk.base())) {
            message.push(' ');
            message.push_str(text::draft_changed(ui_locale));
        }
        Some(bar(
            true,
            message,
            vec![
                button("draft-restore", text::draft_restore(ui_locale), Tone::Default, true, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.restore_draft(window, cx)))
                    .into_any_element(),
                button("draft-discard", text::draft_discard(ui_locale), Tone::Danger, true, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.drop_draft(window, cx)))
                    .into_any_element(),
            ],
            theme,
        )
        .into_any_element())
    }

    fn missing_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.missing || self.recovery.is_some() {
            return None;
        }
        Some(bar(
            true,
            text::draft_missing(ui_locale),
            vec![
                button("missing-save-as", text::save_as(ui_locale), Tone::Default, true, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.save_as(window, cx)))
                    .into_any_element(),
            ],
            theme,
        )
        .into_any_element())
    }

    fn conflict_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let disk = self.conflict.as_ref()?;
        let mtime = disk.mtime_ms;
        Some(bar(
            true,
            text::conflict(ui_locale),
            vec![
                button("conflict-reload", text::reload(ui_locale), Tone::Default, true, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.reload_after_conflict(window, cx)))
                    .into_any_element(),
                button("conflict-keep", text::keep(ui_locale), Tone::Ghost, true, theme)
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.conflict = None;
                        cx.notify();
                    }))
                    .into_any_element(),
                button("conflict-overwrite", text::overwrite(ui_locale), Tone::Danger, true, theme)
                    .on_click(cx.listener(move |this, _, window, cx| this.save(Some(mtime), window, cx).detach()))
                    .into_any_element(),
            ],
            theme,
        )
        .into_any_element())
    }

    fn go_to_line_bar(&self, ui_locale: &'static str, theme: &Theme) -> Option<AnyElement> {
        let input = self.go_to_line_input.as_ref()?;
        Some(div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(8.))
            .px(px(12.))
            .py(px(4.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .child(text::goto_line(ui_locale))
            .child(div().w(px(160.)).child(Input::new(input).small()))
            .into_any_element())
    }

    fn body(&mut self, ui_locale: &'static str, theme: &Theme, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        match &self.load {
            Load::Loading => loading_placeholder(theme),
            Load::Error(message) => {
                let message = message.clone().unwrap_or_else(|| text::outside(ui_locale).to_owned());
                empty(
                    "CircleAlert",
                    text::error_title(ui_locale),
                    message,
                    vec![button("retry", text::retry(ui_locale), Tone::Default, false, theme)
                        .on_click(cx.listener(|this, _, window, cx| this.start(window, cx)))
                        .into_any_element()],
                    theme,
                )
            }
            Load::Binary { size } => empty("Binary", text::binary(ui_locale), file_size(*size, ui_locale), vec![], theme),
            Load::Image { viewer, size } => self.picture_view(viewer.clone(), *size, ui_locale, theme),
            Load::Document(Some(view)) => div().flex_1().min_h_0().child(view.clone()).into_any_element(),
            Load::Document(None) => self.no_preview(ui_locale, theme, cx),
            Load::Text { .. } => self.text_body(ui_locale, theme, window, cx),
        }
    }

    fn picture_view(&self, viewer: Entity<ImageViewer>, size: u64, ui_locale: &'static str, theme: &Theme) -> AnyElement {
        div()
            .id("picture")
            .flex()
            .flex_col()
            .flex_1()
            .min_h_0()
            .pb(px(8.))
            .child(div().flex_1().min_h_0().w_full().child(viewer))
            .items_center()
            .child(
                div()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .text_color(theme.muted)
                    .child(format!("{} · {}", self.name, file_size(size, ui_locale))),
            )
            .into_any_element()
    }

    fn text_body(&mut self, ui_locale: &'static str, theme: &Theme, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        let code = self.code_pane(ui_locale, theme, cx);
        let preview = (self.mode != Mode::Code).then(|| self.preview_pane(ui_locale, theme, window, cx));
        let is_wide = window.bounds().size.width > px(600.);
        let is_side_by_side = self.mode == Mode::Split && is_wide;
        div()
            .flex()
            .flex_1()
            .min_h_0()
            .when(is_side_by_side, |this| this.flex_row())
            .when(!is_side_by_side, |this| this.flex_col())
            .when(self.mode != Mode::Preview, |this| this.children(code))
            .when(self.mode == Mode::Split, |this| {
                this.child(div().flex_shrink_0().bg(theme.line_subtle).when(is_wide, |this| this.w(px(1.))).when(!is_wide, |this| this.h(px(1.))))
            })
            .children(preview)
            .into_any_element()
    }

    fn code_pane(&mut self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let preferences = cx.try_global::<EditorPreferences>().cloned().unwrap_or_default();
        let pinned = (!preferences.hide_sticky).then(|| self.sticky.overlay(theme, cx)).flatten();
        let tab = cx.entity().downgrade();
        let overlay = review::overlay(self, cx);
        let annotations = annotations::annotation_overlay(self, cx);
        let diagnostic_card = self.diagnostic_card_overlay(cx);
        self.editor.clone().map(|editor| {
            let (definition, complete, hover) = (editor.clone(), editor.clone(), editor.clone());
            let menu_editor = editor.clone();
            div()
                .relative()
                .flex_1()
                .min_w_0()
                .min_h_0()
                .on_mouse_move(cx.listener(|this, event: &MouseMoveEvent, _, cx| this.track_pointer_over_squiggle(event.position, cx)))
                .on_mouse_exit(cx.listener(|this, _: &MouseExitEvent, _, cx| this.leave_pointer_from_editor(cx)))
                .on_action(move |_: &GoDefinition, window, cx| {
                    definition.focus_handle(cx).dispatch_action(&GoToDefinition, window, cx)
                })
                .on_action(move |_: &Complete, window, cx| {
                    complete.focus_handle(cx).dispatch_action(&ShowCompletions, window, cx)
                })
                .on_action(move |_: &Hover, window, cx| hover.focus_handle(cx).dispatch_action(&ShowHover, window, cx))
                .on_action(cx.listener(|this, _: &FormatDocument, window, cx| this.format(window, cx).detach()))
                .map(|pane| ask::bind_agent_actions(pane, cx))
                .on_action(cx.listener(|this, _: &Fold, _, cx| this.fold(true, cx)))
                .on_action(cx.listener(|this, _: &Unfold, _, cx| this.fold(false, cx)))
                .on_action(cx.listener(|this, _: &FoldAll, _, cx| this.fold_all(true, cx)))
                .on_action(cx.listener(|this, _: &UnfoldAll, _, cx| this.fold_all(false, cx)))
                .on_action(cx.listener(review::keep_action))
                .on_action(cx.listener(review::undo_action))
                .on_action(cx.listener(review::next_action))
                .on_action(cx.listener(review::previous_action))
                .child(
                    Editor::new(&editor)
                        .context_menu(move |menu, _, cx| call_hierarchy::add_menu_item(menu, menu_editor.read(cx), ui_locale, cx))
                        .appearance(false)
                        .bordered(false)
                        .h_full()
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_code.size)
                        .line_height(theme.text_code.line)
                        .aria_label(fill(text::editor_label(ui_locale), &[("name", &self.name)])),
                )
                .child(blame::overlay(editor.clone(), self.git.as_ref().map(|(git, _)| git.clone()), !preferences.hide_error_lens))
                .children(annotations)
                .when(!preferences.hide_sticky, |pane| pane.child(sticky::probe(editor.clone(), tab.clone())).children(pinned))
                .map(|pane| commands::attach_commands(pane, &editor, &self.name, &self.commands))
                .children(self.git.as_ref().and_then(|(git, _)| blame::card(git, cx)))
                .children(self.test_gutter.as_ref().map(|gutter| test_gutter::overlay(gutter.clone())))
                .children(overlay)
                .children(diagnostic_card)
                .into_any_element()
        })
    }

    fn preview_pane(&mut self, ui_locale: &'static str, theme: &Theme, window: &mut Window, cx: &mut Context<Self>) -> AnyElement {
        if is_markdown(&self.name) {
            div()
                .id("markdown-preview")
                .flex_1()
                .min_w_0()
                .min_h_0()
                .overflow_hidden()
                .children(self.preview.clone())
                .into_any_element()
        } else {
            if self.document.is_none() {
                let view = crate::screens::previews::document(&self.path, self.model.clone(), window, cx);
                self.watch_board(view.as_ref(), window, cx);
                self.document = Some(view);
            }
            match self.document.clone().flatten() {
                Some(view) => div().flex_1().min_w_0().min_h_0().child(view).into_any_element(),
                None => self.no_preview(ui_locale, theme, cx),
            }
        }
    }

    fn status_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        if !matches!(self.load, Load::Text { .. }) || self.mode == Mode::Preview {
            return None;
        }
        let editor = self.editor.clone()?;
        let state = editor.read(cx);
        let cursor = state.cursor_position();
        let selected = state.selected_value().chars().count();
        let mut position = fill(text::position(ui_locale), &[("line", &(cursor.line + 1).to_string()), ("column", &(cursor.character + 1).to_string())]);
        if selected > 0 {
            position.push(' ');
            position.push_str(&fill(text::selected(ui_locale), &[("count", &selected.to_string())]));
        }
        let indent = fill(
            if self.indent.tabs { text::tabs(ui_locale) } else { text::spaces(ui_locale) },
            &[("width", &self.indent.width.to_string())],
        );
        Some(div()
        .flex()
        .flex_shrink_0()
        .items_center()
        .justify_end()
        .gap(px(16.))
        .h(theme.status_bar_height)
        .px(px(12.))
        .border_t_1()
        .border_color(theme.line_subtle)
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.subtle)
        .child(
            div()
                .id("position")
                .px(px(4.))
                .rounded(theme.radius_sm)
                .cursor_pointer()
                .hover(|style| style.bg(theme.hover).text_color(theme.fg))
                .child(position)
                .on_click(cx.listener(|this, _, window, cx| this.open_go_to_line(window, cx))),
        )
        .child(indent)
        .child(if self.crlf { "CRLF" } else { "LF" })
        .child("UTF-8")
        .child(language_label(&self.name).unwrap_or(text::plain(ui_locale))))
}

fn no_preview(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
    empty(
        "Eye",
        text::no_preview(ui_locale),
        abbreviate_home(&self.path),
        vec![button("open-external", text::open_external(ui_locale), Tone::Default, false, theme)
            .on_click(cx.listener(|this, _, _, cx| cx.open_with_system(std::path::Path::new(&this.path))))
            .into_any_element()],
        theme,
    )
}
}

fn loading_placeholder(theme: &Theme) -> AnyElement {
div()
    .flex()
    .flex_col()
    .flex_1()
    .gap(px(8.))
    .p(px(16.))
    .children([0.66, 0.5, 0.6].map(|width| div().h(px(16.)).w(relative(width)).rounded(theme.radius_sm).bg(theme.raised)))
    .into_any_element()
}

fn empty(icon_name: &str, title: &str, line: impl Into<SharedString>, actions: Vec<AnyElement>, theme: &Theme) -> AnyElement {
div()
    .flex()
    .flex_col()
    .flex_1()
    .items_center()
    .justify_center()
    .gap(px(8.))
    .p(px(16.))
    .child(match icon_name {
        "CircleAlert" => crate::design::art::spot(crate::design::art::Art::Error, true, theme).into_any_element(),
        _ => kit::icon(icon_name, theme.icon.lg, theme.subtle).into_any_element(),
    })
    .child(div().font_weight(FontWeight::MEDIUM).child(title.to_owned()))
    .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(line.into()))
    .when(!actions.is_empty(), |this| this.child(div().flex().gap(px(8.)).mt(px(4.)).children(actions)))
    .into_any_element()
}

fn history_date(ms: f64) -> String {
use chrono::{Local, TimeZone as _};
Local.timestamp_millis_opt(ms as i64).single().map_or_else(String::new, |at| at.format("%d/%m/%Y %H:%M:%S").to_string())
}
