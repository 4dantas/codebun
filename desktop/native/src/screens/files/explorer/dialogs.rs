use crate::screens::files::explorer::move_picker::MoveSelection;
use gpui_kit::component::WindowExt as _;
use gpui_kit::prelude::FluentBuilder as _;

use super::move_picker::MovePicker;
use super::*;
use crate::design::kit;
use crate::screens::files::set_explorer_preferences;
use crate::screens::files::ui::{fill, frame};

impl Explorer {
    pub(super) fn open_navigation(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        let ui_locale = self.ui_locale(cx);
        let theme = Theme::global(cx).clone();
        window.open_dialog(cx, move |dialog, _, cx| {
            let preferences = cx.try_global::<ExplorerPreferences>().cloned().unwrap_or_default();
            frame(dialog, text::navigation(ui_locale).trim_end_matches('…'), 360., &theme).child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(16.))
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .child(preference_checkbox(
                        PreferenceToggle {
                            id: "follow-active",
                            label: text::follow(ui_locale),
                            is_on: preferences.follow_active,
                        },
                        |preferences| preferences.follow_active = !preferences.follow_active,
                        &theme,
                    ))
                    .child(preference_checkbox(
                        PreferenceToggle {
                            id: "preview-tabs",
                            label: text::preview_tabs(ui_locale),
                            is_on: preferences.preview_tabs,
                        },
                        |preferences| preferences.preview_tabs = !preferences.preview_tabs,
                        &theme,
                    ))
                    .child(div().text_color(theme.muted).child(text::preview_help(ui_locale))),
            )
        });
    }

    pub(super) fn open_move(&mut self, paths: Vec<String>, window: &mut Window, cx: &mut Context<Self>) {
        if paths.is_empty() {
            return;
        }
        let ui_locale = self.ui_locale(cx);
        let theme = Theme::global(cx).clone();
        let start = self.active_root().map(|root| root.path.clone()).or_else(|| self.roots.first().map(|root| root.path.clone()));
        let Some(start) = start else { return };
        let explorer = cx.entity().downgrade();
        let picker = cx.new(|cx| MovePicker::new(self.model.clone(), MoveSelection { roots: self.roots.clone(), folder: start, paths: paths.clone() }, explorer, cx));
        let title = fill(text::move_title(ui_locale), &[("count", &paths.len().to_string())]);
        window.open_dialog(cx, move |dialog, _, _| frame(dialog, title.clone(), 480., &theme).child(picker.clone()));
    }
}

struct PreferenceToggle<'a> {
    id: &'static str,
    label: &'a str,
    is_on: bool,
}

fn preference_checkbox(
    PreferenceToggle { id, label, is_on }: PreferenceToggle<'_>,
    flip: fn(&mut ExplorerPreferences),
    theme: &Theme,
) -> Stateful<Div> {
    div()
        .id(id)
        .flex()
        .items_center()
        .gap(px(8.))
        .cursor_pointer()
        .child(
            div()
                .size(theme.icon.sm)
                .flex()
                .items_center()
                .justify_center()
                .rounded(theme.radius_sm)
                .border_1()
                .border_color(theme.line_strong)
                .when(is_on, |this| this.bg(theme.accent).child(kit::icon("Check", theme.icon.xs, theme.on_accent))),
        )
        .child(label.to_owned())
        .on_click(move |_, window, cx| {
            set_explorer_preferences(cx, flip);
            window.refresh();
        })
}
