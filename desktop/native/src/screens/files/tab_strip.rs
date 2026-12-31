use crate::screens::files::ui::ButtonStyle;
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::menu::{ContextMenuExt as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::model::{abbreviate_home, basename, dirname};
use super::ui::{self, Tone, button, file_icon, fill};
use super::{Files, text};
use crate::design::kit;
use crate::design::theme::Theme;

struct TabLabel<'a> {
    position: usize,
    path: &'a str,
    name: &'a str,
}

struct TabPosition<'a> {
    index: usize,
    position: usize,
    path: &'a str,
}

impl Files {
    pub(super) fn scroll_to_active_tabs(&mut self) {
        self.tab_strips.resize_with(self.panes.groups.len(), ScrollHandle::new);
        for (group, strip) in self.panes.groups.iter().zip(&self.tab_strips) {
            if let Some(position) = group.active.as_ref().and_then(|active| group.tabs.iter().position(|tab| tab == active)) {
                strip.scroll_to_item(position);
            }
        }
    }

    pub(super) fn pane(&self, index: usize, cx: &mut Context<Self>) -> AnyElement {
        let theme = Theme::global(cx).clone();
        let ui_locale = self.ui_locale(cx);
        let group = &self.panes.groups[index];
        let mut strip = div()
            .id(("tab-strip", index))
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(2.))
            .h(theme.control.lg)
            .px(px(6.))
            .bg(theme.surface)
            .border_b_1()
            .border_color(theme.line_subtle)
            .overflow_x_scroll()
            .track_scroll(&self.tab_strips.get(index).cloned().unwrap_or_default());
        for (position, path) in group.tabs.iter().enumerate() {
            let chip = self.tab_chip(TabPosition { index, position, path }, ui_locale, &theme, cx);
            strip = strip.child(with_tab_menu(chip, group.tabs.clone(), path.clone(), cx));
        }
        let close_bar = self
            .tab_awaiting_close_answer
            .clone()
            .filter(|path| group.tabs.contains(path))
            .map(|path| self.close_question(path, ui_locale, &theme, cx));
        let body = group.active.as_ref().and_then(|path| self.tabs.get(path)).cloned();
        div()
            .id(("pane", index))
            .flex()
            .flex_col()
            .flex_1()
            .min_w_0()
            .min_h_0()
            .when(index > 0, |this| this.border_l_1().border_color(theme.line_subtle))
            .on_mouse_down(MouseButton::Left, cx.listener(move |this, _, _, cx| this.focus_pane(index, cx)))
            .child(strip)
            .children(close_bar)
            .child(div().flex().flex_col().flex_1().min_h_0().children(body))
            .into_any_element()
    }

    fn focus_pane(&mut self, index: usize, cx: &mut Context<Self>) {
        if self.panes.focused == index || index >= self.panes.groups.len() {
            return;
        }
        let mut panes = self.panes.clone();
        panes.focused = index;
        self.set_panes(panes, cx);
        self.reveal_current_in_explorer(cx);
    }

    fn tab_chip(
        &self,
        TabPosition { index, position, path }: TabPosition<'_>,
        ui_locale: &'static str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let group = &self.panes.groups[index];
        let name = basename(path).to_owned();
        let active = group.active.as_deref() == Some(path);
        let preview = group.preview.as_deref() == Some(path);
        let dirty = self.dirty.contains(path) || self.storage.has_draft(path);
        let has_duplicate_name = group.tabs.iter().any(|other| other != path && basename(other) == name);
        let selected_path = path.to_owned();
        let id = ElementId::Name(format!("tab-{index}-{position}").into());
        div()
            .id(id)
            .relative()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(6.))
            .h(theme.control.sm)
            .pl(px(8.))
            .pr(px(2.))
            .max_w(px(288.))
            .rounded(theme.radius_md)
            .border_1()
            .border_color(if active { theme.line } else { transparent_black() })
            .when(preview, |this| this.border_dashed().border_color(theme.subtle))
            .cursor_pointer()
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .line_height(theme.text_sm.line)
            .text_color(if active { theme.fg } else { theme.muted })
            .when(active, |this| this.bg(theme.chrome))
            .hover(|style| style.bg(theme.hover).text_color(theme.fg))
            .active(|style| style.bg(theme.active))
            .tooltip(crate::design::key_badge::tooltip(match (preview, dirty) {
                (true, _) => format!("{} — {}", abbreviate_home(path), text::preview_help(ui_locale)),
                (false, true) => format!("{} — {}", abbreviate_home(path), text::tab_unsaved(ui_locale)),
                (false, false) => abbreviate_home(path),
            }))
            .child(file_icon(&name, theme.icon.sm, theme))
            .child(div().truncate().child(name.clone()))
            .when(has_duplicate_name, |this| {
                this.child(div().max_w(px(96.)).truncate().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.subtle).child(basename(dirname(path)).to_owned()))
            })
            .when(dirty, |this| {
                this.child(div().size(px(6.)).flex_shrink_0().rounded_full().bg(theme.warning))
            })
            .child(self.tab_close_button(TabLabel { position, path, name: &name }, ui_locale, theme, cx))
            .on_click(cx.listener(move |this, event: &ClickEvent, window, cx| {
                let panes = if event.click_count() >= 2 { this.panes.pin(&selected_path).show(&selected_path) } else { this.panes.show(&selected_path) };
                this.apply_panes(panes, window, cx);
            }))
            .on_mouse_down(MouseButton::Middle, cx.listener({
                let path = path.to_owned();
                move |this, _, window, cx| this.close_tabs(vec![path.clone()], false, window, cx)
            }))
    }

    fn tab_close_button(
        &self,
        TabLabel { position, path, name }: TabLabel<'_>,
        ui_locale: &'static str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let path = path.to_owned();
        let label = fill(text::tab_close(ui_locale), &[("name", name)]);
        kit::icon_button(("tab-close", position), "X", label, theme)
            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
            .on_click(cx.listener(move |this, _, window, cx| this.close_tabs(vec![path.clone()], false, window, cx)))
    }

    fn close_question(&self, path: String, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let name = basename(&path).to_owned();
        let (save, discard) = (path.clone(), path.clone());
        ui::bar(
            true,
            fill(text::close_text(ui_locale), &[("name", &name)]),
            vec![
                button("close-save", text::close_save(ui_locale), ButtonStyle { tone: Tone::Default, is_compact: true, theme })
                    .on_click(cx.listener(move |this, _, window, cx| this.save_then_close(save.clone(), window, cx)))
                .into_any_element(),
                button("close-discard", text::close_discard(ui_locale), ButtonStyle { tone: Tone::Danger, is_compact: true, theme })
                    .on_click(cx.listener(move |this, _, window, cx| this.close_tabs(vec![discard.clone()], true, window, cx)))
                    .into_any_element(),
                button("close-cancel", text::cancel(ui_locale), ButtonStyle { tone: Tone::Ghost, is_compact: true, theme })
                    .on_click(cx.listener(|this, _, window, cx| this.cancel_close_question(window, cx)))
                    .into_any_element(),
            ],
            theme,
        )
    }

    pub(super) fn should_cancel_close_question(&self, window: &mut Window, cx: &mut App) -> bool {
        !window.has_focused_input(cx) || self.active()
            .and_then(|tab| tab.read(cx).editor_state())
            .is_some_and(|editor| {
                let state = editor.read(cx);
                state.focus_handle(cx).is_focused(window) && !state.search_session().open
            })
    }

    pub(super) fn cancel_close_question(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.tab_awaiting_close_answer = None;
        self.focus_active(window, cx);
        cx.notify();
    }

    fn save_then_close(&mut self, path: String, window: &mut Window, cx: &mut Context<Self>) {
        let Some(tab) = self.tabs.get(&path).cloned() else { return };
        let task = tab.update(cx, |tab, cx| tab.save(None, window, cx));
        cx.spawn_in(window, async move |this, cx| {
            let saved = task.await;
            this.update_in(cx, |this, window, cx| {
                if saved {
                    this.close_tabs(vec![path], true, window, cx);
                } else if this.tab_awaiting_close_answer.as_ref() == Some(&path) {
                    this.tab_awaiting_close_answer = None;
                    cx.notify();
                }
            })
            .ok();
        })
        .detach();
    }
}

fn with_tab_menu(chip: Stateful<Div>, tabs: Vec<String>, menu_path: String, cx: &mut Context<Files>) -> impl IntoElement + use<> {
    let view = cx.entity().downgrade();
    chip.context_menu(move |menu, _, cx| {
        let Some(files) = view.upgrade() else { return menu };
        let files = files.read(cx);
        let media = crate::conversation::media::Media::new(&files.model, &menu_path);
        let menu = media.actions(menu, cx).separator();
        let ui_locale = files.ui_locale(cx);
        let preview = files.panes.groups.iter().any(|group| group.preview.as_deref() == Some(&menu_path));
        let close_menu_item = |label: &str, paths: Vec<String>, is_disabled: bool| {
            let view = view.clone();
            PopupMenuItem::new(label.to_owned()).disabled(is_disabled).on_click(move |_, window, cx| {
                view.update(cx, |this, cx| this.close_tabs(paths.clone(), false, window, cx)).ok();
            })
        };
        let position = tabs.iter().position(|tab| *tab == menu_path).unwrap_or(0);
        let others: Vec<String> = tabs.iter().filter(|tab| **tab != menu_path).cloned().collect();
        let tabs_to_the_right: Vec<String> = tabs[position + 1..].to_vec();
        let (pin_view, split_view, pin_path, split_path) = (view.clone(), view.clone(), menu_path.clone(), menu_path.clone());
        menu.when(preview, |menu| {
            menu.item(PopupMenuItem::new(text::pin(ui_locale)).on_click(move |_, window, cx| {
                pin_view.update(cx, |this, cx| {
                    let panes = this.panes.pin(&pin_path);
                    this.apply_panes(panes, window, cx)
                })
                .ok();
            }))
        })
        .item(close_menu_item(text::command_close(ui_locale), vec![menu_path.clone()], false))
        .item(close_menu_item(text::close_others(ui_locale), others.clone(), others.is_empty()))
        .item(close_menu_item(text::close_right(ui_locale), tabs_to_the_right.clone(), tabs_to_the_right.is_empty()))
        .item(close_menu_item(text::close_all(ui_locale), tabs.clone(), false))
        .separator()
        .item(PopupMenuItem::new(text::split_to(ui_locale)).on_click(move |_, window, cx| {
            split_view.update(cx, |this, cx| {
                let panes = this.panes.split(Some(&split_path));
                this.apply_panes(panes, window, cx)
            })
            .ok();
        }))
    })
}
