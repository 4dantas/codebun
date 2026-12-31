use super::*;

impl FileTab {
    pub(super) fn notice_bars(&mut self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Vec<AnyElement> {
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

    pub(super) fn draft_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let draft = self.recovery.as_ref()?;
        let mut message = fill(text::draft_found(ui_locale), &[("date", &history_date(draft.updated_at))]);
        if self.recovery_disk.as_ref().is_some_and(|disk| draft.changed(&disk.base())) {
            message.push(' ');
            message.push_str(text::draft_changed(ui_locale));
        }
        Some(
            bar(
                true,
                message,
                vec![
                    button(
                        "draft-restore",
                        text::draft_restore(ui_locale),
                        ButtonStyle { tone: Tone::Default, is_compact: true, theme },
                    )
                    .on_click(cx.listener(|this, _, window, cx| this.restore_draft(window, cx)))
                    .into_any_element(),
                    button(
                        "draft-discard",
                        text::draft_discard(ui_locale),
                        ButtonStyle { tone: Tone::Danger, is_compact: true, theme },
                    )
                    .on_click(cx.listener(|this, _, window, cx| this.drop_draft(window, cx)))
                    .into_any_element(),
            ],
            theme,
        )
        .into_any_element())
    }

    pub(super) fn missing_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        if !self.missing || self.recovery.is_some() {
            return None;
        }
        let (message, actions) = if self.is_access_lost {
            (fill(text::outside_access_lost(ui_locale), &[("name", &self.name)]), vec![])
        } else {
            let save_copy =
                button("missing-save-as", text::save_as(ui_locale), ButtonStyle { tone: Tone::Default, is_compact: true, theme })
                    .on_click(cx.listener(|this, _, window, cx| this.save_as(window, cx)))
                    .into_any_element();
            (text::draft_missing(ui_locale).to_string(), vec![save_copy])
        };
        Some(bar(true, message, actions, theme).into_any_element())
    }

    pub(super) fn conflict_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<AnyElement> {
        let disk = self.conflict.as_ref()?;
        let mtime = disk.mtime_ms;
        Some(
            bar(
                true,
                text::conflict(ui_locale),
                vec![
                    button(
                        "conflict-reload",
                        text::reload(ui_locale),
                        ButtonStyle { tone: Tone::Default, is_compact: true, theme },
                    )
                    .on_click(cx.listener(|this, _, window, cx| this.reload_after_conflict(window, cx)))
                    .into_any_element(),
                    button("conflict-keep", text::keep(ui_locale), ButtonStyle { tone: Tone::Ghost, is_compact: true, theme })
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.conflict = None;
                            cx.notify();
                        }))
                        .into_any_element(),
                    button(
                        "conflict-overwrite",
                        text::overwrite(ui_locale),
                        ButtonStyle { tone: Tone::Danger, is_compact: true, theme },
                    )
                    .on_click(cx.listener(move |this, _, window, cx| this.save(Some(mtime), window, cx).detach()))
                    .into_any_element(),
            ],
            theme,
        )
        .into_any_element())
    }

    pub(super) fn go_to_line_bar(&self, ui_locale: &'static str, theme: &Theme) -> Option<AnyElement> {
        let input = self.go_to_line_input.as_ref()?;
        Some(
            div()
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
                .into_any_element(),
        )
    }
}
