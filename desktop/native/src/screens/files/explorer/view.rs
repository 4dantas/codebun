use gpui_kit::component::Sizable as _;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;
use serde_json::json;

use super::*;
use crate::design::kit;
use crate::screens::files::model::EXPLORER_DEFAULT;
use crate::screens::files::pick_files;
use crate::screens::files::ui::{Tone, button, fill, toggle_icon_button};

impl Render for Explorer {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = Theme::global(cx).clone();
        let is_portuguese = self.is_portuguese(cx);
        if self.roots.is_empty() {
            return self.without_folders(is_portuguese, &theme, cx);
        }
        if self.is_replacing {
            return div()
                .id("explorer")
                .key_context("Explorer")
                .flex()
                .flex_col()
                .size_full()
                .child(self.title_bar(is_portuguese, &theme, cx))
                .child(self.filter_bar(is_portuguese, &theme, cx))
                .child(self.project_search.clone())
                .into_any_element();
        }
        div()
            .id("explorer")
            .key_context("Explorer")
            .track_focus(&self.focus)
            .flex()
            .flex_col()
            .size_full()
            .on_key_down(cx.listener(|this, event: &KeyDownEvent, window, cx| this.on_key(event, window, cx)))
            .on_action(cx.listener(Self::escape))
            .on_drag_move::<Dragged>(cx.listener(|this, event: &DragMoveEvent<Dragged>, _, cx| {
                if !event.bounds.contains(&event.event.position) && this.drop_target.take().is_some() {
                    cx.notify();
                }
            }))
            .on_drop::<Dragged>(cx.listener(|this, _, _, cx| {
                if this.drop_target.take().is_some() {
                    cx.notify();
                }
            }))
            .child(self.title_bar(is_portuguese, &theme, cx))
            .child(self.filter_bar(is_portuguese, &theme, cx))
            .when_some(self.empty_notice(is_portuguese, cx), |this, (message, error)| {
                this.child(
                    div()
                        .px(px(12.))
                        .py(px(12.))
                        .text_size(theme.text_sm.size)
                        .text_color(if error { theme.error } else { theme.muted })
                        .child(message),
                )
            })
            .child(self.row_uniform_list(cx))
            .children(self.status_footer(is_portuguese, &theme, cx))
            .into_any_element()
    }
}

impl Explorer {
    fn options_menu(&self, is_portuguese: bool, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let view = cx.entity().downgrade();
        let label = text::options(is_portuguese);
        Button::new("explorer-options")
            .ghost()
            .small()
            .size(theme.control.xs)
            .p_0()
            .accessibility_label(label)
            .tooltip(label)
            .child(kit::icon("ChevronDown", theme.icon.sm, theme.muted))
            .dropdown_menu(move |menu, _, cx| {
                let is_portuguese = view.upgrade().is_some_and(|view| view.read(cx).is_portuguese(cx));
                let act = |label: &str, run: fn(&mut Explorer, &mut Window, &mut Context<Explorer>)| {
                    let view = view.clone();
                    PopupMenuItem::new(label.to_owned()).on_click(move |_, window, cx| {
                        view.update(cx, |this, cx| run(this, window, cx)).ok();
                    })
                };
                menu.item(act(text::refresh(is_portuguese), |_, _, cx| cx.emit(ExplorerEvent::Refresh)))
                    .item(act(text::collapse(is_portuguese), |this, _, cx| {
                        let folders: Vec<String> =
                            this.expanded.iter().filter(|path| !this.roots.iter().any(|root| root.path == **path)).cloned().collect();
                        this.expand(&folders, false, cx);
                    }))
                    .separator()
                    .item(act(text::navigation(is_portuguese), |this, window, cx| this.open_navigation(window, cx)))
                    .separator()
                    .item(act(text::width_narrow(is_portuguese), |_, _, cx| cx.emit(ExplorerEvent::Width(0.))))
                    .item(act(text::width_default(is_portuguese), |_, _, cx| cx.emit(ExplorerEvent::Width(EXPLORER_DEFAULT))))
                    .item(act(text::width_wide(is_portuguese), |_, _, cx| cx.emit(ExplorerEvent::Width(f32::MAX))))
            })
    }

    fn title_bar(&self, is_portuguese: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let have_roots = !self.roots.is_empty();
        let active_available = self.active_root().is_some_and(|root| root.available);
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .h(theme.control.lg)
            .pl(px(12.))
            .pr(px(6.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .truncate()
                    .text_size(theme.text_sm.size)
                    .line_height(theme.text_sm.line)
                    .font_weight(FontWeight::MEDIUM)
                    .child(text::explorer(is_portuguese)),
            )
            .when(have_roots, |this| {
                let is_disabled = !active_available || self.busy;
                this.children([
                    self.create_entry_button(false, is_portuguese, is_disabled, theme, cx),
                    self.create_entry_button(true, is_portuguese, is_disabled, theme, cx),
                ])
            })
            .child(self.options_menu(is_portuguese, theme, cx))
    }

    fn create_entry_button(&self, is_folder: bool, is_portuguese: bool, is_disabled: bool, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        let (id, icon, label) = if is_folder {
            ("explorer-new-folder", "FolderPlus", text::new_folder(is_portuguese))
        } else {
            ("explorer-new-file", "FilePlus", text::new_file(is_portuguese))
        };
        kit::disabled_icon_button(
            kit::IconButton::new(id, icon, label, theme).stop_mouse_down_propagation(),
            is_disabled,
            cx.listener(move |this, _, window, cx| this.start_new(is_folder, None, window, cx)),
        )
        .into_any_element()
    }

    fn without_folders(&self, is_portuguese: bool, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .size_full()
            .child(self.title_bar(is_portuguese, theme, cx))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .px(px(12.))
                    .py(px(16.))
                    .child(crate::design::art::spot(crate::design::art::Art::OpenFolder, true, theme).self_center())
                    .child(div().mb(px(8.)).font_weight(FontWeight::MEDIUM).child(text::none_title(is_portuguese)))
                    .child(button("open-folder", text::open_folder(is_portuguese), Tone::Primary, false, theme).on_click(cx.listener(
                        |this, _, _, cx| {
                            this.model.read(cx).call("workspacePick", json!({}), cx).detach();
                        },
                    )))
                    .child(button("open-file", text::open_file(is_portuguese), Tone::Default, false, theme).on_click(cx.listener(
                        |_, _, window, cx| pick_files(window, cx),
                    ))),
            )
            .into_any_element()
    }

    fn filter_bar(&self, is_portuguese: bool, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let root_name = self.active_root().map(|root| root.name.clone()).unwrap_or_default();
        div()
            .flex()
            .flex_shrink_0()
            .items_center()
            .gap(px(4.))
            .min_h(theme.control.lg)
            .px(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .when(self.is_replacing, |this| {
                this.child(div().flex_1().min_w_0().truncate().text_size(theme.text_xs.size).text_color(theme.muted).child(root_name.clone()))
            })
            .when(!self.is_replacing, |this| this.child(
                div().flex_1().min_w_0().child(
                    kit::search_input(&self.query, theme)
                        .aria_label(fill(text::filter_placeholder(is_portuguese), &[("root", &root_name)])),
                ),
            ))
            .when(self.git && !self.is_replacing, |this| {
                this.child(toggle_icon_button("explorer-changed", "FileDiff", text::changed_toggle(is_portuguese), self.changed_only, theme).on_click(cx.listener(
                    |this, _, window, cx| this.toggle_changed_only(window, cx),
                )))
                .child(
                    toggle_icon_button("explorer-ignored", if self.show_ignored { "Eye" } else { "EyeOff" }, text::ignored_toggle(is_portuguese), self.show_ignored, theme)
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.show_ignored = !this.show_ignored;
                            this.rebuild(cx);
                        })),
                )
            })
            .child(
                toggle_icon_button("explorer-search", "TextSearch", text::replace_toggle(is_portuguese), self.is_replacing, theme)
                    .on_click(cx.listener(|this, _, window, cx| this.replace(!this.is_replacing, window, cx))),
            )
    }

    fn toggle_changed_only(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        self.changed_only = !self.changed_only;
        self.query.update(cx, |query, cx| query.set_value("", window, cx));
        self.results = None;
        self.selection.clear();
        self.rebuild(cx);
    }

    fn empty_notice(&self, is_portuguese: bool, cx: &App) -> Option<(&'static str, bool)> {
        if self.filtering(cx) {
            match &self.results {
                None => Some((text::search_loading(is_portuguese), false)),
                Some(Err(_)) => Some((text::search_error(is_portuguese), true)),
                Some(Ok(paths)) if paths.is_empty() => Some((text::filter_empty(is_portuguese), false)),
                _ => None,
            }
        } else if self.changed_only && self.lines.is_empty() {
            Some((text::changed_empty(is_portuguese), false))
        } else {
            None
        }
    }

    fn row_uniform_list(&self, cx: &mut Context<Self>) -> UniformList {
        let (marks, folders) = file_decorations(self.repos.values());
        let lines = self.lines.clone();
        let line_count = lines.len();
        let this = cx.entity();
        uniform_list("explorer-rows", line_count, move |range, _window, cx| {
            let explorer = this.read(cx);
            range.map(|index| explorer.line(index, &lines[index], &marks, &folders, &this, cx)).collect()
        })
        .track_scroll(&self.scroll)
        .flex_1()
        .min_h_0()
        .px(px(6.))
    }

    fn status_footer(&self, is_portuguese: bool, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        (self.selection.len() > 1 || self.clipboard.as_ref().is_some_and(|(paths, _)| !paths.is_empty()) || self.busy)
            .then(|| {
                let message = if self.busy {
                    text::busy(is_portuguese).to_owned()
                } else if self.selection.len() > 1 {
                    fill(text::selection(is_portuguese), &[("count", &self.selection.len().to_string())])
                } else {
                    let (paths, cut) = self.clipboard.as_ref().unwrap();
                    let action = if *cut { text::cut(is_portuguese) } else { text::copy(is_portuguese) }.to_lowercase();
                    fill(text::clipboard(is_portuguese), &[("count", &paths.len().to_string()), ("action", &action)])
                };
                div()
                    .flex()
                    .flex_shrink_0()
                    .items_center()
                    .gap(px(8.))
                    .px(px(12.))
                    .py(px(8.))
                    .border_t_1()
                    .border_color(theme.line_subtle)
                    .text_size(theme.text_xs.size)
                    .text_color(theme.muted)
                    .child(message)
                    .when(self.selection.len() > 1, |this| {
                        this.child(
                            kit::icon_button("clear-selection", "X", text::clear_selection(is_portuguese), theme)
                                .ml_auto()
                                .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                                .on_click(cx.listener(|this, _, _, cx| {
                                    this.selection.clear();
                                    cx.notify();
                                })),
                        )
                    })
            })
    }
}
