use crate::screens::files::IconToggle;
use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenu, PopupMenuItem};

use super::*;
use crate::design::i18n::pick;
use crate::design::kit;
use crate::screens::files::ui::toggle_icon_button;
use crate::screens::files::{TabEvent, set_editor_preferences};

const SINGLE_ROW_HEADER_WIDTH: f32 = 640.;

struct ViewToggle {
    id: &'static str,
    icon: &'static str,
    label: SharedString,
    is_on: bool,
    flip: fn(&mut EditorPreferences),
}

fn view_toggles(locale: &'static str, preferences: &EditorPreferences) -> [ViewToggle; 6] {
    let toggle = |id, icon, label: &'static str, is_on, flip| ViewToggle { id, icon, label: label.into(), is_on, flip };
    [
        toggle("wrap", "WrapText", text::wrap(locale), preferences.wrap, |preferences| preferences.wrap = !preferences.wrap),
        toggle("sticky", "Pin", text::sticky(locale), !preferences.hide_sticky, |preferences| preferences.hide_sticky = !preferences.hide_sticky),
        toggle(
            "blame",
            "GitBranch",
            pick(locale, "Autor da linha atual (blame)", "Current line's author (blame)"),
            !preferences.hide_blame,
            |preferences| preferences.hide_blame = !preferences.hide_blame,
        ),
        toggle("error-lens", "CircleAlert", text::error_lens(locale), !preferences.hide_error_lens, |preferences| {
            preferences.hide_error_lens = !preferences.hide_error_lens;
        }),
        toggle("code-lens", "ScanSearch", "Code Lens", preferences.code_lens, |preferences| preferences.code_lens = !preferences.code_lens),
        toggle("inlay-hints", "Type", pick(locale, "Dicas de código", "Inlay hints"), preferences.inlay_hints, |preferences| {
            preferences.inlay_hints = !preferences.inlay_hints;
        }),
    ]
}

fn fits_single_row(header_width: f32) -> bool {
    header_width == 0. || header_width >= SINGLE_ROW_HEADER_WIDTH
}

impl FileTab {
    pub(super) fn with_secondary_actions(&self, header: Div, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let header = header.relative().child(self.header_width_probe(cx));
        if !fits_single_row(self.header_width) {
            return header.child(self.secondary_actions_menu(locale, theme, cx));
        }
        let header = if self.editable() { with_view_toggle_buttons(header, locale, theme, cx) } else { header };
        let header = self.with_path_buttons(header, locale, theme, cx);
        if !self.has_history() {
            return header;
        }
        header.child(
            kit::icon_button("history", "History", text::history_title(locale), theme)
                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                .on_click(cx.listener(|this, _, window, cx| this.open_history(window, cx))),
        )
    }

    fn has_history(&self) -> bool {
        self.editable() && !self.missing
    }

    fn header_width_probe(&self, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let this = cx.entity().downgrade();
        canvas(
            move |bounds, _, cx| {
                let width = f32::from(bounds.size.width);
                this.update(cx, |this, cx| {
                    let fitted = fits_single_row(this.header_width);
                    this.header_width = width;
                    if fitted != fits_single_row(width) {
                        cx.notify();
                    }
                })
                .ok();
            },
            |_, _, _, _| {},
        )
        .absolute()
        .size_full()
    }

    fn secondary_actions_menu(&self, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let label = pick(locale, "Mais ações", "More actions");
        let tab = cx.entity().downgrade();
        Button::new("file-more-actions")
            .ghost()
            .with_size(theme.control.sm)
            .accessibility_label(label)
            .tooltip(label)
            .icon(gpui_kit::component::Icon::default().path(kit::icon_path("Ellipsis")).size(theme.icon.sm).text_color(theme.muted))
            .dropdown_menu_with_anchor(Anchor::TopRight, move |menu, _, cx| {
                let Some(tab) = tab.upgrade() else { return menu };
                secondary_action_items(menu, &tab, locale, cx)
            })
    }

    fn with_path_buttons(&self, header: Div, locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        header
            .child(
                kit::icon_button("copy-path", if self.copied { "Check" } else { "Copy" }, text::copy_path(locale, self.copied), theme)
                    .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                    .on_click(cx.listener(|this, _, _, cx| this.copy_path(cx))),
            )
            .child(
                kit::disabled_icon_button(
                    kit::IconButton::new("reveal", "Locate", text::reveal(locale), theme).stop_mouse_down_propagation(),
                    self.is_outside_workspace,
                    cx.listener(|this, _, _, cx| this.reveal_in_explorer(cx)),
                ),
            )
    }

    fn reveal_in_explorer(&mut self, cx: &mut Context<Self>) {
        cx.emit(TabEvent::Reveal(self.path.clone()));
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
}

fn editor_preferences(cx: &App) -> EditorPreferences {
    cx.try_global::<EditorPreferences>().cloned().unwrap_or_default()
}

fn with_view_toggle_buttons(header: Div, locale: &'static str, theme: &Theme, cx: &App) -> Div {
    header.children(view_toggles(locale, &editor_preferences(cx)).map(|ViewToggle { id, icon, label, is_on, flip }| {
        toggle_icon_button(IconToggle { id, icon_name: icon, label, is_selected: is_on }, theme)
            .on_click(move |_, _, cx| set_editor_preferences(cx, flip))
    }))
}

fn secondary_action_items(mut menu: PopupMenu, tab: &Entity<FileTab>, locale: &'static str, cx: &App) -> PopupMenu {
    let file = tab.read(cx);
    if file.editable() {
        for ViewToggle { label, is_on, flip, .. } in view_toggles(locale, &editor_preferences(cx)) {
            menu = menu.item(PopupMenuItem::new(label).checked(is_on).on_click(move |_, _, cx| set_editor_preferences(cx, flip)));
        }
        menu = menu.separator();
    }
    let copying = tab.clone();
    let revealing = tab.clone();
    menu = menu
        .item(PopupMenuItem::new(text::copy_path(locale, false)).on_click(move |_, _, cx| copying.update(cx, |this, cx| this.copy_path(cx))))
        .item(
            PopupMenuItem::new(text::reveal(locale))
                .disabled(file.is_outside_workspace)
                .on_click(move |_, _, cx| revealing.update(cx, |this, cx| this.reveal_in_explorer(cx))),
        );
    if !file.has_history() {
        return menu;
    }
    let restoring = tab.clone();
    menu.item(
        PopupMenuItem::new(text::history_title(locale))
            .on_click(move |_, window, cx| restoring.update(cx, |this, cx| this.open_history(window, cx))),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    #[test]
    fn a_narrow_header_moves_its_secondary_actions_to_a_menu() {
        assert!(fits_single_row(0.));
        assert!(fits_single_row(SINGLE_ROW_HEADER_WIDTH));
        assert!(!fits_single_row(SINGLE_ROW_HEADER_WIDTH - 1.));
    }

    #[test]
    fn each_view_toggle_flips_its_own_preference() {
        let initial = EditorPreferences::default();
        for (index, toggle) in view_toggles("pt", &initial).into_iter().enumerate() {
            let mut changed = initial.clone();
            (toggle.flip)(&mut changed);
            let are_on = view_toggles("pt", &changed).map(|toggle| toggle.is_on);
            for (other, before) in view_toggles("pt", &initial).into_iter().enumerate() {
                assert_eq!(are_on[other] != before.is_on, other == index);
            }
        }
    }
}
