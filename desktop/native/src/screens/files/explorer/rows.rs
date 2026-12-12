use crate::design::glyph::Glyph;
use gpui_kit::component::Sizable as _;
use gpui_kit::component::input::Input;
use gpui_kit::component::menu::{ContextMenuExt as _, PopupMenu, PopupMenuItem};
use gpui_kit::prelude::FluentBuilder as _;

use super::*;
use crate::design::kit;
use crate::screens::files::ui::{file_icon, fill};

impl Explorer {
    pub(super) fn line(
        &self,
        index: usize,
        line: &ListLine,
        marks: &HashMap<String, char>,
        folders: &HashMap<String, usize>,
        this: &Entity<Self>,
        cx: &App,
    ) -> AnyElement {
        let theme = Theme::global(cx);
        let is_portuguese = self.is_portuguese(cx);
        let indent = |depth: usize| px(8. + depth as f32 * 12.);
        let base = || div().id(("line", index)).w_full().h(theme.control.sm).flex().items_center().gap(px(6.)).pr(px(12.)).min_w_0();
        match line {
            ListLine::Loading(depth) => {
                base().pl(indent(*depth)).text_size(theme.text_xs.size).text_color(theme.subtle).child(text::loading(is_portuguese)).into_any_element()
            }
            ListLine::Failed { depth, path, name, message } => {
                let path = path.clone();
                let view = this.downgrade();
                base()
                    .pl(indent(*depth))
                    .text_size(theme.text_xs.size)
                    .child(div().flex_shrink_0().child(fill(text::directory_error(is_portuguese), &[("name", name)])))
                    .child(div().flex_1().min_w_0().truncate().text_color(theme.muted).child(message.clone()))
                    .child(
                        kit::icon_button("retry-dir", "RotateCcw", text::retry_load(is_portuguese), theme)
                            .on_mouse_down(MouseButton::Left, |_, _, cx| cx.stop_propagation())
                            .on_click(move |_, _, cx| {
                                view.update(cx, |this, cx| this.load(vec![path.clone()], cx)).ok();
                            }),
                    )
                    .into_any_element()
            }
            ListLine::New { depth, folder } => base()
                .pl(indent(*depth))
                .font_family(theme.mono.clone())
                .text_size(theme.text_sm.size)
                .child(kit::icon(if *folder { "Folder" } else { "FileText" }, theme.icon.sm, theme.subtle))
                .when_some(self.name.clone(), |this, input| this.child(div().flex_1().min_w_0().child(Input::new(&input).xsmall())))
                .into_any_element(),
            ListLine::Row(row) => self.row(index, row, marks, folders, this, cx),
        }
    }

    fn row(&self, index: usize, row: &Row, marks: &HashMap<String, char>, folders: &HashMap<String, usize>, this: &Entity<Self>, cx: &App) -> AnyElement {
        let theme = Theme::global(cx).clone();
        let is_portuguese = self.is_portuguese(cx);
        let open = self.shows_tree(cx) && self.expanded.contains(&row.path);
        let mark = marks.get(&row.path).copied();
        let changed_count = folders.get(&row.path).copied().unwrap_or(0);
        let view = this.downgrade();
        let badge = self.row_badge(index, row, mark, changed_count, &theme, is_portuguese);
        let frame = self.row_frame(index, row, &theme);
        let element = match row.kind {
            Kind::Root => self.root_row(frame, index, row, open, badge, &theme, is_portuguese),
            Kind::Folder | Kind::File => self.entry_row(frame, row, open, mark, changed_count, badge, &theme),
        };
        let menu_row = row.clone();
        let menu_view = view.clone();
        self.with_pointer_actions(element, row, &view, theme.accent.opacity(0.15))
            .context_menu(move |menu, _, cx| {
                let row = menu_row.clone();
                match menu_view.upgrade() {
                    Some(view) => {
                        view.update(cx, |this, cx| {
                            if !this.selection.contains(&row.path) {
                                this.select(&row, false, false, cx);
                            }
                        });
                        view.read(cx).row_menu(row, menu, cx)
                    }
                    None => menu,
                }
            })
            .into_any_element()
    }

    fn row_badge(&self, index: usize, row: &Row, mark: Option<char>, changed_count: usize, theme: &Theme, is_portuguese: bool) -> Option<Div> {
        let problems = self.problems.get(&row.path).copied().filter(|(errors, warnings)| errors + warnings > 0);
        let mut badge = div().flex().flex_shrink_0().items_center().gap(px(6.)).ml_auto().pl(px(4.));
        let mut has_badge = false;
        if let Some((errors, warnings)) = problems {
            has_badge = true;
            badge = badge.child(
                div()
                    .id(("problems", index))
                    .tooltip(crate::design::key_badge::tooltip(fill(
                        text::problems(is_portuguese),
                        &[("errors", &errors.to_string()), ("warnings", &warnings.to_string())],
                    )))
                    .child(kit::icon(if errors > 0 { "CircleAlert" } else { "TriangleAlert" }, theme.icon.xs, if errors > 0 { theme.error } else { theme.warning })),
            );
        }
        if let Some(mark) = mark {
            has_badge = true;
            let (color, name) = match mark {
                'M' => (theme.warning, text::mark_modified(is_portuguese)),
                'A' => (theme.success, text::mark_added(is_portuguese)),
                'U' => (theme.success, text::mark_untracked(is_portuguese)),
                'R' => (theme.info, text::mark_renamed(is_portuguese)),
                'D' => (theme.error, text::mark_deleted(is_portuguese)),
                _ => (theme.error, text::mark_conflict(is_portuguese)),
            };
            badge = badge.child(
                div()
                    .id(("mark", index))
                    .w(px(12.))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size)
                    .text_color(color)
                    .tooltip(crate::design::key_badge::tooltip(name))
                    .child(mark.to_string()),
            );
        } else if row.kind != Kind::File && changed_count > 0 {
            has_badge = true;
            let label = if changed_count == 1 { text::changed_one(is_portuguese).to_owned() } else { fill(text::changed_many(is_portuguese), &[("count", &changed_count.to_string())]) };
            badge = badge.child(
                div().id(("count", index)).tooltip(crate::design::key_badge::tooltip(label)).child(div().size(px(6.)).rounded_full().bg(theme.warning)),
            );
        }
        has_badge.then_some(badge)
    }

    fn row_name(&self, row: &Row, mark: Option<char>, theme: &Theme) -> AnyElement {
        let renaming = self.editing.as_ref().is_some_and(|(kind, path)| *kind == Editing::Rename && *path == row.path);
        match (&self.name, renaming) {
            (Some(input), true) => div().flex_1().min_w_0().child(Input::new(input).xsmall()).into_any_element(),
            _ => div()
                .truncate()
                .when(self.current.as_deref() == Some(&row.path), |this| this.text_color(theme.accent))
                .when(mark == Some('D'), |this| this.line_through())
                .child(row.name.clone())
                .into_any_element(),
        }
    }

    fn row_frame(&self, index: usize, row: &Row, theme: &Theme) -> Stateful<Div> {
        let selected = self.selection.contains(&row.path);
        let cursor = self.cursor.as_deref() == Some(&row.path);
        let cut = self.clipboard.as_ref().is_some_and(|(paths, cut)| *cut && paths.contains(&row.path));
        let is_drop_target = self.drop_target.as_deref() == Some(&row.path);
        div()
            .id(("row", index))
            .w_full()
            .h(theme.control.sm)
            .flex()
            .items_center()
            .gap(px(6.))
            .pr(px(12.))
            .min_w_0()
            .cursor_pointer()
            .when(row.kind != Kind::Root, |this| this.rounded(theme.radius_md))
            .when(selected, |this| this.bg(theme.chrome))
            .when(!selected && cursor, |this| this.bg(theme.hover))
            .when(!selected, |this| this.hover(|style| style.bg(theme.hover)))
            .when(is_drop_target, |this| this.bg(theme.accent.opacity(0.15)))
            .when(cut, |this| this.opacity(0.5))
    }

    fn root_row(&self, frame: Stateful<Div>, index: usize, row: &Row, open: bool, badge: Option<Div>, theme: &Theme, is_portuguese: bool) -> Stateful<Div> {
        let root = row.root.and_then(|index| self.roots.get(index));
        let available = root.is_some_and(|root| root.available);
        let active = root.is_some_and(|root| Some(&root.id) == self.active_root.as_ref());
        let branch = self.repos.get(&row.path).and_then(|repo| repo.branch.clone());
        frame
            .pl(px(8.))
            .font_family(theme.mono.clone())
            .text_size(theme.text_xs.size)
            .when(index > 0, |this| this.mt(px(0.)).border_t_1().border_color(theme.line_subtle))
            .text_color(if !available {
                theme.disabled
            } else if active {
                theme.fg
            } else {
                theme.muted
            })
            .child(if available { chevron(open, theme).into_any_element() } else { div().size(theme.icon.xs).into_any_element() })
            .child(div().max_w(relative(0.6)).flex_shrink_0().truncate().child(row.name.clone()))
            .when(!available, |this| this.child(format!("· {}", text::root_unavailable(is_portuguese))))
            .when(branch.is_some() || badge.is_some(), |this| {
                this.child(
                    div()
                        .ml_auto()
                        .flex()
                        .min_w_0()
                        .items_center()
                        .gap(px(6.))
                        .text_color(theme.subtle)
                        .when_some(branch, |this, branch| {
                            this.child(kit::icon("GitBranch", theme.icon.xs, theme.subtle)).child(div().truncate().child(branch))
                        })
                        .children(badge),
                )
            })
    }

    fn entry_row(&self, frame: Stateful<Div>, row: &Row, open: bool, mark: Option<char>, changed_count: usize, badge: Option<Div>, theme: &Theme) -> Stateful<Div> {
        let name = self.row_name(row, mark, theme);
        let ignored = self.ignored(&row.path);
        frame
            .pl(px(8. + row.depth as f32 * 12.))
            .font_family(theme.mono.clone())
            .text_size(theme.text_sm.size)
            .text_color(if ignored {
                theme.disabled
            } else if mark.is_some() || changed_count > 0 {
                theme.fg
            } else {
                theme.muted
            })
            .when(row.kind == Kind::Folder, |this| {
                this.child(chevron(open, theme)).child(kit::icon(if open { "FolderOpen" } else { "Folder" }, theme.icon.sm, theme.subtle))
            })
            .when(row.kind == Kind::File, |this| {
                this.when(row.depth > 0, |this| this.child(div().size(theme.icon.xs).flex_shrink_0()))
                    .child(file_icon(&row.name, theme.icon.sm, theme))
            })
            .child(name)
            .when_some(row.hint.clone().filter(|hint| !hint.is_empty()), |this, hint| {
                this.child(div().flex_1().min_w_0().truncate().text_size(theme.text_xs.size).text_color(theme.subtle).child(hint))
            })
            .children(badge)
    }

    fn with_pointer_actions(&self, element: Stateful<Div>, row: &Row, view: &WeakEntity<Self>, highlight: Hsla) -> Stateful<Div> {
        let (click_row, click_view) = (row.clone(), view.clone());
        let element = element.on_click(move |event, window, cx| {
            click_view.update(cx, |this, cx| this.click_row(&click_row, event.modifiers(), window, cx)).ok();
        });
        let element = if row.kind != Kind::Root && !self.busy {
            let dragged = Dragged { path: row.path.clone(), name: row.name.clone() };
            element.on_drag(dragged, |dragged, _, _, cx| cx.new(|_| dragged.clone()))
        } else {
            element
        };
        let (over_row, over_view) = (row.clone(), view.clone());
        let (drop_row, drop_view) = (row.clone(), view.clone());
        element
            .drag_over::<Dragged>(move |style, _, _, _| style.bg(highlight))
            .on_drag_move::<Dragged>(move |event, _, cx| {
                if event.bounds.contains(&event.event.position) {
                    over_view.update(cx, |this, cx| this.aim_drop_at(&over_row, cx)).ok();
                }
            })
            .on_drop::<Dragged>(move |dragged, window, cx| {
                drop_view.update(cx, |this, cx| this.drop_onto(&drop_row, dragged.path.clone(), window, cx)).ok();
            })
    }

    fn click_row(&mut self, row: &Row, modifiers: Modifiers, window: &mut Window, cx: &mut Context<Self>) {
        self.focus.focus(window, cx);
        if modifiers.shift || modifiers.control || modifiers.platform {
            self.select(row, modifiers.shift, !modifiers.shift, cx);
        } else {
            self.select(row, false, false, cx);
            self.activate(row, cx);
        }
    }

    fn aim_drop_at(&mut self, row: &Row, cx: &mut Context<Self>) {
        let folder = self.folder_of(Some(row));
        if self.drop_target != folder {
            self.drop_target = folder;
            cx.notify();
        }
    }

    fn drop_onto(&mut self, row: &Row, from: String, window: &mut Window, cx: &mut Context<Self>) {
        self.drop_target = None;
        let Some(folder) = self.folder_of(Some(row)) else { return };
        let paths = if self.selection.contains(&from) { self.selection_or_row(None) } else { vec![from] };
        self.transfer(paths, folder, true, window, cx);
    }

    fn row_menu(&self, row: Row, menu: PopupMenu, cx: &App) -> PopupMenu {
        let is_portuguese = self.is_portuguese(cx);
        let view = self.weak_self.clone();
        let chosen = self.selection_or_row(Some(&row));
        let busy = self.busy;
        let row_menu_item = |label: &str, run: Box<dyn Fn(&mut Self, &Row, &mut Window, &mut Context<Self>)>| {
            let (view, row) = (view.clone(), row.clone());
            PopupMenuItem::new(label.to_owned())
                .on_click(move |_, window, cx| view.update(cx, |this, cx| run(this, &row, window, cx)).unwrap_or(()))
        };
        let mut menu = menu
            .item(row_menu_item(text::new_file(is_portuguese), Box::new(|this, row, window, cx| this.start_new(false, Some(row.clone()), window, cx))))
            .item(row_menu_item(text::new_folder(is_portuguese), Box::new(|this, row, window, cx| this.start_new(true, Some(row.clone()), window, cx))));
        if row.kind != Kind::Root {
            menu = menu
                .separator()
                .item(
                    row_menu_item(text::rename(is_portuguese), Box::new(|this, row, window, cx| this.start_rename(row, window, cx)))
                        .disabled(chosen.len() != 1 || busy),
                )
                .item(
                    row_menu_item(text::trash(is_portuguese), Box::new(|this, row, _, cx| cx.emit(ExplorerEvent::Trash(this.selection_or_row(Some(row))))))
                        .danger()
                        .disabled(busy),
                );
        }
        menu.separator()
            .item(
                row_menu_item(text::move_to(is_portuguese), Box::new(|this, row, window, cx| this.open_move(this.selection_or_row(Some(row)), window, cx)))
                    .disabled(busy || chosen.is_empty()),
            )
            .item(row_menu_item(text::copy(is_portuguese), Box::new(|this, row, _, cx| this.remember(Some(row), false, cx))).disabled(busy || chosen.is_empty()))
            .item(row_menu_item(text::cut(is_portuguese), Box::new(|this, row, _, cx| this.remember(Some(row), true, cx))).disabled(busy || chosen.is_empty()))
            .item(
                row_menu_item(text::paste(is_portuguese), Box::new(|this, row, window, cx| this.paste(Some(row), window, cx)))
                    .disabled(busy || self.clipboard.as_ref().is_none_or(|(paths, _)| paths.is_empty())),
            )
            .separator()
            .item(row_menu_item(text::select_all(is_portuguese), Box::new(|this, _, _, cx| this.select_all(cx))))
            .separator()
            .item(row_menu_item(
                text::copy_path_label(is_portuguese),
                Box::new(|_, row, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(row.path.clone()))),
            ))
    }
}

fn chevron(open: bool, theme: &Theme) -> Glyph {
    kit::icon(if open { "ChevronDown" } else { "ChevronRight" }, theme.icon.xs, theme.subtle)
}
