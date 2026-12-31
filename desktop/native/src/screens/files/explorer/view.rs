use crate::screens::files::IconToggle;
use crate::screens::files::explorer::rows::RowDecorations;
use crate::screens::files::ui::ButtonStyle;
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
        let ui_locale = self.ui_locale(cx);
        if self.roots.is_empty() {
            return self.without_folders(ui_locale, &theme, cx);
        }
        if self.is_replacing {
            return div()
                .id("explorer")
                .key_context("Explorer")
                .flex()
                .flex_col()
                .size_full()
                .child(self.title_bar(ui_locale, &theme, cx))
                .child(self.filter_bar(ui_locale, &theme, cx))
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
            .on_action(cx.listener(Self::rename_under_cursor))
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
            .child(self.title_bar(ui_locale, &theme, cx))
            .child(self.filter_bar(ui_locale, &theme, cx))
            .when_some(self.empty_notice(ui_locale, cx), |this, (message, error)| {
                this.child(
                    div()
                        .px(px(12.))
                        .py(px(12.))
                        .text_size(theme.text_sm.size)
                        .line_height(theme.text_sm.line)
                        .text_color(if error { theme.error } else { theme.muted })
                        .child(message),
                )
            })
            .child(self.row_uniform_list(cx))
            .children(self.status_footer(ui_locale, &theme, cx))
            .into_any_element()
    }
}

struct EntryAction {
    is_folder: bool,
    ui_locale: &'static str,
    is_disabled: bool,
}

impl Explorer {
    fn options_menu(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        let view = cx.entity().downgrade();
        let label = text::options(ui_locale);
        Button::new("explorer-options")
            .ghost()
            .small()
            .size(theme.control.xs)
            .p_0()
            .accessibility_label(label)
            .tooltip(label)
            .child(kit::icon("ChevronDown", theme.icon.sm, theme.muted))
            .dropdown_menu(move |menu, _, cx| {
                let ui_locale = view.upgrade().map_or("en", |view| view.read(cx).ui_locale(cx));
                let act = |label: &str, run: fn(&mut Explorer, &mut Window, &mut Context<Explorer>)| {
                    let view = view.clone();
                    PopupMenuItem::new(label.to_owned()).on_click(move |_, window, cx| {
                        view.update(cx, |this, cx| run(this, window, cx)).ok();
                    })
                };
                menu.item(act(text::refresh(ui_locale), |_, _, cx| cx.emit(ExplorerEvent::Refresh)))
                    .item(act(text::collapse(ui_locale), |this, _, cx| {
                        let folders: Vec<String> =
                            this.expanded.iter().filter(|path| !this.roots.iter().any(|root| root.path == **path)).cloned().collect();
                        this.expand(&folders, false, cx);
                    }))
                    .separator()
                    .item(act(text::navigation(ui_locale), |this, window, cx| this.open_navigation(window, cx)))
                    .separator()
                    .item(act(text::width_narrow(ui_locale), |_, _, cx| cx.emit(ExplorerEvent::Width(0.))))
                    .item(act(text::width_default(ui_locale), |_, _, cx| cx.emit(ExplorerEvent::Width(EXPLORER_DEFAULT))))
                    .item(act(text::width_wide(ui_locale), |_, _, cx| cx.emit(ExplorerEvent::Width(f32::MAX))))
            })
    }

    fn title_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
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
                    .child(text::explorer(ui_locale)),
            )
            .when(have_roots, |this| {
                let is_disabled = !active_available || self.busy;
                this.children([
                    self.create_entry_button(EntryAction { is_folder: false, ui_locale, is_disabled }, theme, cx),
                    self.create_entry_button(EntryAction { is_folder: true, ui_locale, is_disabled }, theme, cx),
                ])
            })
            .child(self.options_menu(ui_locale, theme, cx))
    }

    fn create_entry_button(
        &self,
        EntryAction { is_folder, ui_locale, is_disabled }: EntryAction,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let (id, icon, label) = if is_folder {
            ("explorer-new-folder", "FolderPlus", text::new_folder(ui_locale))
        } else {
            ("explorer-new-file", "FilePlus", text::new_file(ui_locale))
        };
        kit::disabled_icon_button(
            kit::IconButton::new(id, icon, label, theme).stop_mouse_down_propagation(),
            is_disabled,
            cx.listener(move |this, _, window, cx| this.start_new(is_folder, None, window, cx)),
        )
        .into_any_element()
    }

    fn without_folders(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> AnyElement {
        div()
            .flex()
            .flex_col()
            .size_full()
            .child(self.title_bar(ui_locale, theme, cx))
            .child(
                div()
                    .flex()
                    .flex_col()
                    .gap(px(8.))
                    .px(px(12.))
                    .py(px(16.))
                    .child(crate::design::art::spot(crate::design::art::Art::OpenFolder, true, theme).self_center())
                    .child(div().mb(px(8.)).font_weight(FontWeight::MEDIUM).child(text::none_title(ui_locale)))
                    .child(
                        button(
                            "open-folder",
                            text::open_folder(ui_locale),
                            ButtonStyle { tone: Tone::Primary, is_compact: false, theme },
                        )
                        .on_click(cx.listener(|this, _, _, cx| {
                            this.model.read(cx).call("workspacePick", json!({}), cx).detach();
                        })),
                    )
                    .child(
                        button(
                            "open-file",
                            text::open_file(ui_locale),
                            ButtonStyle { tone: Tone::Default, is_compact: false, theme },
                        )
                        .on_click(cx.listener(|_, _, window, cx| pick_files(window, cx))),
                    ),
            )
            .into_any_element()
    }

    fn filter_bar(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Div {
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
                this.child(div().flex_1().min_w_0().truncate().text_size(theme.text_xs.size).line_height(theme.text_xs.line).text_color(theme.muted).child(root_name.clone()))
            })
            .when(!self.is_replacing, |this| this.child(
                div().flex_1().min_w_0().child(
                    kit::search_input(&self.query, theme)
                        .aria_label(fill(text::filter_label(ui_locale), &[("root", &root_name)])),
                ),
            ))
            .when(self.git && !self.is_replacing, |this| {
                this.child(
                    toggle_icon_button(
                        IconToggle {
                            id: "explorer-changed",
                            icon_name: "FileDiff",
                            label: text::changed_toggle(ui_locale),
                            is_selected: self.changed_only,
                        },
                        theme,
                    )
                    .on_click(cx.listener(|this, _, window, cx| this.toggle_changed_only(window, cx))),
                )
                .child(
                    toggle_icon_button(
                        IconToggle {
                            id: "explorer-ignored",
                            icon_name: if self.show_ignored { "Eye" } else { "EyeOff" },
                            label: text::ignored_toggle(ui_locale),
                            is_selected: self.show_ignored,
                        },
                        theme,
                    )
                    .on_click(cx.listener(|this, _, _, cx| {
                        this.show_ignored = !this.show_ignored;
                        this.rebuild(cx);
                    })),
                )
            })
            .child(
                toggle_icon_button(
                    IconToggle {
                        id: "explorer-search",
                        icon_name: "TextSearch",
                        label: text::replace_toggle(ui_locale),
                        is_selected: self.is_replacing,
                    },
                    theme,
                )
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

    fn empty_notice(&self, ui_locale: &'static str, cx: &App) -> Option<(&'static str, bool)> {
        if self.filtering(cx) {
            match &self.results {
                None => Some((text::search_loading(ui_locale), false)),
                Some(Err(_)) => Some((text::search_error(ui_locale), true)),
                Some(Ok(paths)) if paths.is_empty() => Some((text::filter_empty(ui_locale), false)),
                _ => None,
            }
        } else if self.changed_only && self.lines.is_empty() {
            Some((text::changed_empty(ui_locale), false))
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
            range.map(|index| explorer.line(index, &lines[index], RowDecorations { marks: &marks, folders: &folders, this: &this }, cx)).collect()
        })
        .track_scroll(&self.scroll)
        .flex_1()
        .min_h_0()
        .px(px(6.))
    }

    fn status_footer(&self, ui_locale: &'static str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        (self.selection.len() > 1 || self.clipboard.as_ref().is_some_and(|(paths, _)| !paths.is_empty()) || self.busy)
            .then(|| {
                let message = if self.busy {
                    text::busy(ui_locale).to_owned()
                } else if self.selection.len() > 1 {
                    fill(text::selection(ui_locale), &[("count", &self.selection.len().to_string())])
                } else {
                    let (paths, cut) = self.clipboard.as_ref().unwrap();
                    let action = if *cut { text::cut(ui_locale) } else { text::copy(ui_locale) }.to_lowercase();
                    fill(text::clipboard(ui_locale), &[("count", &paths.len().to_string()), ("action", &action)])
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
                    .line_height(theme.text_xs.line)
                    .text_color(theme.muted)
                    .child(message)
                    .when(self.selection.len() > 1, |this| {
                        this.child(
                            kit::icon_button("clear-selection", "X", text::clear_selection(ui_locale), theme)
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
