use super::*;

impl ExtensionsScreen {
    pub(super) fn header(&self, extension: &Extension, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let theme = &theme;
        let buttons = self.extension_header_actions(extension, theme, cx);
        div().flex().items_start().gap(px(16.)).child(self.mark(extension, true, theme)).child(
            div()
                .flex_1()
                .min_w_0()
                .flex()
                .flex_col()
                .gap(px(4.))
                .child(
                    div()
                        .flex()
                        .items_baseline()
                        .gap(px(8.))
                        .child(kit::page_header(extension.name.clone(), theme).w_auto().min_w_0().min_h_0().mb_0())
                        .children(extension.version.clone().map(|version| {
                            ui::line(version, theme.subtle, theme).font_family(theme.mono.clone())
                        })),
                )
                .when(!extension.publisher.is_empty(), |header| header.child(ui::line(extension.publisher.clone(), theme.subtle, theme)))
                .child(div().text_color(theme.muted).child(extension.description.clone()))
                .child(buttons)
                .children(self.autopilot_status(extension, theme))
                .children(extension.problem.clone().map(|problem| ui::line(problem, theme.warning, theme))),
        )
    }

    pub(super) fn autopilot_status(&self, extension: &Extension, theme: &Theme) -> Option<Div> {
        if extension.feature_id() != "autopilot" {
            return None;
        }
        let setup = read_setup(&self.shown.autopilot_setup)?;
        let locale = &self.shown.locale;
        let status = div().mt(px(8.)).flex().flex_col().gap(px(6.));
        if setup.needs_attention() {
            let title = ui::line(setup.title(locale), theme.warning, theme);
            return Some(status.child(title).child(ui::line(setup.description(locale), theme.muted, theme)));
        }
        let stage = ui::line(setup.current_stage(locale), theme.muted, theme);
        setup.is_installing().then(|| status.max_w(px(320.)).child(stage).child(progress_bar(&setup, theme)))
    }

    pub(super) fn extension_header_actions(&self, extension: &Extension, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let locale = &self.shown.locale;
        let busy = self.pending.as_deref() == Some(extension.id.as_str());
        let mut buttons = div().mt(px(8.)).flex().flex_wrap().items_center().gap(px(8.));
        if extension.state == State::Checking {
            buttons = buttons.child(ui::skeleton(Some(96.), 28.));
        } else {
            for (verb, primary) in catalog::header_verbs(extension) {
                let target = extension.clone();
                let id = if verb == Verb::Cancel { Verb::Install } else { verb };
                buttons = buttons.child(ui::button(
                    ("verb", id as usize),
                    catalog::verb_label(extension.kind, verb, locale),
                    ButtonStyle {
                        variant: if primary { Variant::Primary } else { Variant::Secondary },
                        is_small: true,
                        is_disabled: busy,
                        theme,
                    },
                    cx.listener(move |this, event: &ClickEvent, window, cx| {
                        if catalog::should_activate(verb, event.click_count()) {
                            this.request(&target, verb, window, cx);
                        }
                    }),
                ));
            }
            buttons = Self::with_installation_status(buttons, extension, locale, theme);
        }
        buttons
    }

    fn with_installation_status(mut buttons: Div, extension: &Extension, locale: &str, theme: &Theme) -> Div {
        let installing = extension.state == State::Installing;
        if installing || matches!(extension.state, State::Attention | State::Unsupported | State::Disabled) {
            buttons = buttons.child(ui::badge(catalog::state_label(extension, locale), Self::tone(extension.state), theme));
        }
        if let Some((received, total)) = extension.progress.filter(|_| installing) {
            buttons = buttons.child(install_progress(received, total, locale, theme));
        }
        buttons
    }
}
