use crate::screens::files::{DocumentRef, open_document};
use crate::screens::orchestrator::parts::{fire, hint_icon, hinted};
use crate::screens::terminal::links;
use gpui_kit::component::button::{Button, ButtonVariants as _};
use gpui_kit::component::diff::{Diff, DiffAnnotation};
use gpui_kit::component::input::{Input, Textarea};
use gpui_kit::component::menu::{DropdownMenu as _, PopupMenuItem};
use gpui_kit::component::tab::{Tab as TabItem, TabBar};
use gpui_kit::component::{Disableable as _, Icon, Sizable as _};
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use super::repository::{self, Branch, Change, Check, Commit, Finding, PullRequest, Stash, Status, Worktree};
use super::translations::translate;
use super::{FollowUp, DiffView, GitView, TABS, Tab};
use crate::conversation::agent::comments::LineComments;
use crate::design::art::{self, Art};
use crate::design::kit;
use crate::screens::settings::ui;
use crate::design::theme::Theme;

mod changes;
mod commit_composer;
mod conflicts;
mod pull_requests;
mod repository_tabs;
mod review_panel;

#[cfg(test)]
pub(super) use commit_composer::commit_button_label;

const WIDE_LAYOUT_MIN_WIDTH: f32 = 880.;

fn svg_icon(name: &str) -> Icon {
    Icon::default().path(kit::icon_path(name))
}

fn icon_action(button: kit::IconButton<'_>, is_disabled: bool, on_click: impl Fn(&ClickEvent, &mut Window, &mut App) + 'static) -> AnyElement {
    kit::disabled_icon_button(button, is_disabled, on_click).into_any_element()
}

fn compact_icon_button(id: impl Into<ElementId>, glyph: &str, label: impl Into<SharedString>, theme: &Theme) -> Button {
    let label = label.into();
    Button::new(id)
        .ghost()
        .small()
        .size(theme.control.xs)
        .icon(svg_icon(glyph).size(theme.icon.sm))
        .accessibility_label(label.clone())
        .tooltip(label)
}

fn empty_note(text: &'static str, theme: &Theme) -> Div {
    div().px(px(12.)).py(px(16.)).child(ui::note(text, theme))
}

fn error_line(text: SharedString, theme: &Theme) -> Div {
    div()
        .flex()
        .gap(px(8.))
        .py(px(8.))
        .text_size(theme.text_sm.size)
        .text_color(theme.error)
        .child(kit::icon("CircleAlert", theme.icon.sm, theme.error))
        .child(div().min_w_0().flex_1().child(text))
}

fn mono_text(theme: &Theme) -> Div {
    div().font_family(theme.mono.clone()).text_size(theme.text_sm.size)
}

fn list_row(theme: &Theme) -> Div {
    div().mx(px(6.)).my(px(2.)).px(px(10.)).py(px(6.)).flex().items_center().gap(px(8.)).rounded(theme.radius)
}

fn titled_list_panel(title: &str, rows: Vec<impl IntoElement>, none: Option<&'static str>, theme: &Theme) -> Div {
    let panel = ui::panel(theme).child(ui::panel_header(title.to_owned(), Some(rows.len()), theme));
    match none {
        Some(text) if rows.is_empty() => panel.child(empty_note(text, theme)),
        _ => panel.child(div().py(px(4.)).children(rows)),
    }
}

fn field_toolbar(theme: &Theme) -> Div {
    ui::panel(theme).flex_row().items_center().gap(px(8.)).p(px(8.))
}

fn group_heading(label: &str, count: usize, theme: &Theme) -> Div {
    div()
        .flex()
        .items_center()
        .gap(px(6.))
        .px(px(14.))
        .pt(px(10.))
        .pb(px(4.))
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size)
        .line_height(theme.text_xs.line)
        .text_color(theme.subtle)
        .child(label.to_owned())
        .child(div().h(theme.text_xs.line).px(px(6.)).rounded_full().bg(theme.hover.opacity(0.5)).text_color(theme.muted).flex().items_center().child(count.to_string()))
}

fn truncated(text: impl Into<SharedString>) -> Div {
    div().flex_1().min_w_0().truncate().child(text.into())
}

impl GitView {
    fn translate_with_name(&self, key: &str, name: &str) -> String {
        ["{name}", "{path}", "{number}"].iter().fold(self.translate(key).to_owned(), |text, slot| text.replace(slot, name))
    }

    fn tab_rows<T: DeserializeOwned>(&self) -> Option<Vec<T>> {
        let value = self.repository.tab_answer.as_ref()?.as_ref().ok()?;
        serde_json::from_value(value.clone()).ok()
    }

    pub(super) fn diff_layout_toggle(&self, diff: Option<&DiffView>, id: &'static str, view: &WeakEntity<Self>, theme: &Theme) -> Option<Div> {
        diff?.state.as_ref()?;
        let option = |split: bool, key: &str, name: &str| {
            let view = view.clone();
            let selected_background = theme.active;
            kit::icon_button((id, split as usize), name, self.translate(key), theme)
                .when(self.split == split, |button| button.bg(selected_background))
                .on_click(move |_, window, cx| {
                    let _ = view.update(cx, |this, cx| this.set_split(split, cx));
                    window.refresh();
                })
        };
        Some(div().flex().justify_end().gap(px(2.)).child(option(false, "inline", "List")).child(option(true, "split", "Split")))
    }

    pub(super) fn diff_body(&self, diff: &DiffView, stage: Option<(&WeakEntity<Self>, &str, bool)>, cx: &App) -> AnyElement {
        let theme = Theme::global(cx);
        let Some(state) = &diff.state else {
            let text = if diff.raw_patch.trim().is_empty() { self.translate("diffEmpty").into() } else { diff.raw_patch.clone() };
            return mono_text(theme).id("git-raw-diff").size_full().overflow_scroll().text_color(theme.subtle).child(text).into_any_element();
        };
        let element = Diff::new(state);
        let hunks = self.repository.patch.as_ref().map(|patch| patch.hunks.as_slice()).unwrap_or_default();
        let mut annotations = Vec::new();
        let mut render: Box<dyn Fn(&DiffAnnotation, &mut Window, &mut App) -> AnyElement> = Box::new(|_, _, _| div().into_any_element());
        if let (Some((view, path, staged)), Some(file)) = (stage, diff.files.first()) {
            annotations = hunks
                .iter()
                .enumerate()
                .filter_map(|(index, hunk)| Some(DiffAnnotation::line(("git-hunk", index), repository::hunk_button_position(file, hunk)?)))
                .collect();
            render = Box::new(self.hunk_button_renderer(view, path, staged));
        }
        let element = match &diff.line_comments {
            Some(comments) => LineComments::wire(comments, element, annotations, render, cx),
            None => element.annotations(annotations).render_annotation(render),
        };
        div().size_full().rounded(theme.radius_md).border_1().border_color(theme.line).overflow_hidden().child(element.size_full()).into_any_element()
    }

    fn hunk_button_renderer(
        &self,
        view: &WeakEntity<Self>,
        path: &str,
        staged: bool,
    ) -> impl Fn(&DiffAnnotation, &mut Window, &mut App) -> AnyElement + use<> {
        let view = view.clone();
        let (is_portuguese, is_busy) = (self.scope.is_portuguese, self.repository.is_busy);
        let expected_patch = self.repository.patch.as_ref().map(|patch| patch.patch.clone()).unwrap_or_default();
        let path = path.to_owned();
        move |annotation, _, cx| {
            let index = match annotation.id() {
                ElementId::NamedInteger(_, index) => *index as usize,
                _ => 0,
            };
            let key = if staged { "unstageHunk" } else { "stageHunk" };
            let (view, input) = (view.clone(), json!({"path": path, "staged": staged, "index": index, "expected": expected_patch}));
            div()
                .px(px(8.))
                .py(px(2.))
                .child(icon_action(
                    kit::IconButton::new(
                        ("git-hunk-button", index),
                        if staged { "Minus" } else { "Plus" },
                        translate(is_portuguese, key).replace("{number}", &(index + 1).to_string()),
                        Theme::global(cx),
                    ),
                    is_busy,
                    move |_, window, cx| {
                        let _ = view.update(cx, |this, cx| this.run_exclusive_request("hunk", input.clone(), FollowUp::ShowOutput, window, cx));
                    },
                ))
                .into_any_element()
        }
    }

    fn repository_picker(&self, cx: &mut Context<Self>) -> Div {
        let folder = self.scope.folders.iter().find(|folder| folder.id == self.root);
        let view = cx.entity().downgrade();
        let options: Vec<(String, String, bool, bool)> = self
            .scope
            .folders
            .iter()
            .map(|folder| {
                let summary = self.repository_summaries.iter().find(|summary| summary.root_id == folder.id);
                let hint = match summary.and_then(|summary| Some((summary.branch.as_deref()?, summary.changes.unwrap_or(0)))) {
                    Some((branch, changes)) => format!("{branch} · {}", self.translate("changeCount").replace("{count}", &changes.to_string())),
                    None => folder.path.to_string(),
                };
                (folder.id.clone(), format!("{}  —  {hint}", folder.name), folder.available, folder.id == self.root)
            })
            .collect();
        let picker = Button::new("git-repository")
            .small()
            .min_w(px(192.))
            .label(folder.map(|folder| folder.name.clone()).unwrap_or_default())
            .dropdown_caret(true)
            .tooltip(format!("{} · {}", self.translate("repository"), folder.map(|folder| folder.path.clone()).unwrap_or_default()))
            .dropdown_menu(move |menu, _, _| {
                options.iter().fold(menu, |menu, (id, label, available, current)| {
                    let (view, id) = (view.clone(), id.clone());
                    menu.item(PopupMenuItem::new(label.clone()).checked(*current).disabled(!available).on_click(move |_, window, cx| {
                        let _ = view.update(cx, |this, cx| {
                            if this.root != id {
                                this.root = id.clone();
                                this.reload_from_scratch(window, cx);
                            }
                        });
                    }))
                })
            });
        div().flex_shrink_0().child(picker)
    }

    fn repository_header(&self, cx: &mut Context<Self>) -> Div {
        let status = self.repository.status.as_ref();
        let actions = self.repository_actions(cx);
        let picker = self.repository_picker(cx);
        let theme = Theme::global(cx);
        let theme_muted = theme.muted;
        div()
            .flex()
            .items_center()
            .gap(px(12.))
            .px(px(16.))
            .py(px(8.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(picker)
            .child(div().flex_1().min_w_0().flex().items_center().gap(px(6.)).text_color(theme_muted).when_some(status, |this, status| {
                this.child(kit::icon("GitBranch", theme.icon.sm, theme_muted))
                    .child(truncated(status.branch.clone()).font_family(theme.mono.clone()).text_size(theme.text_sm.size))
            }))
            .child(actions)
    }

    fn repository_actions(&self, cx: &mut Context<Self>) -> Div {
        let status = self.repository.status.as_ref();
        let can_run_actions = !self.repository.is_busy && status.is_some();
        let theme = Theme::global(cx).clone();
        let remote = |action: &'static str, name: &str, this: &Self, cx: &mut Context<Self>| {
            icon_action(
                kit::IconButton::new(action, name, this.translate(action), &theme),
                !can_run_actions,
                cx.listener(move |this, _, window, cx| this.run_exclusive_request("remote", json!({"action": action}), FollowUp::ShowOutput, window, cx)),
            )
        };
        div()
            .flex()
            .items_center()
            .gap(px(4.))
            .child(icon_action(
                kit::IconButton::new("git-manage", "Sparkles", self.translate("aiManage"), &theme),
                !can_run_actions || self.scope.switching,
                cx.listener(|this, _, window, cx| this.open_ai(window, cx)),
            ))
            .child(remote("fetch", "Download", self, cx))
            .child(remote("pull", "ArrowDown", self, cx))
            .child(remote("push", "ArrowUp", self, cx))
            .child(icon_action(
                kit::IconButton::new("git-refresh", "RefreshCw", self.translate("refresh"), &theme),
                self.repository.is_busy,
                cx.listener(|this, _, window, cx| {
                    this.repository.error = SharedString::default();
                    this.load_repository_summaries(cx);
                    this.refresh_status(window, cx);
                }),
            ))
    }

    fn tab_bar(&self, wide: bool, cx: &mut Context<Self>) -> Div {
        let status = self.repository.status.as_ref();
        let has_github_cli = status.is_some_and(|status| status.has_github_cli);
        let count = status.map_or(0, |status| status.changes.len());
        let shown = if has_github_cli { TABS.len() } else { TABS.len() - 1 };
        let selected = TABS.iter().position(|(tab, ..)| *tab == self.tab).unwrap_or(0);
        let bar = TABS[..shown].iter().fold(TabBar::new("git-tabs").underline().selected_index(selected), |bar, (tab, key, name)| {
            let name_of = self.translate(key);
            let counted = (*tab == Tab::Changes && count > 0).then(|| count.to_string());
            let label = match (wide, &counted) {
                (true, Some(count)) => Some(format!("{name_of}  {count}")),
                (true, None) => Some(name_of.to_owned()),
                (false, count) => count.clone(),
            };
            let glyph = hinted(*key, name_of).when(label.is_some(), |this| this.mr(px(6.))).child(svg_icon(name));
            let item = TabItem::new().aria_label(name_of).prefix(glyph);
            bar.child(match label {
                Some(label) => item.label(label),
                None => item,
            })
        });
        let theme = Theme::global(cx);
        div()
            .px(px(16.))
            .border_b_1()
            .border_color(theme.line_subtle)
            .child(bar.on_click(cx.listener(|this, index: &usize, window, cx| this.set_tab(TABS[*index].0, window, cx))))
    }

    fn tab_page(&self, id: &'static str, parts: impl IntoIterator<Item = Div>, cx: &App) -> AnyElement {
        let theme = Theme::global(cx);
        let error = self.repository.tab_answer.as_ref().and_then(|data| data.as_ref().err());
        let column = div()
            .flex()
            .flex_col()
            .gap(px(16.))
            .when_some(error, |this, error| this.child(
                div().flex().flex_col().items_center()
                    .child(art::spot(Art::Error, true, theme))
                    .child(error_line(error.clone().into(), theme)),
            ))
            .children(parts);
        kit::page(id, kit::WIDE_PAGE_WIDTH, column).into_any_element()
    }

    fn rows_panel(&self, key: &str, rows: Vec<impl IntoElement>, none: Option<&'static str>, cx: &App) -> Option<Div> {
        matches!(self.repository.tab_answer, Some(Ok(_))).then(|| titled_list_panel(self.translate(key), rows, none, Theme::global(cx)))
    }

    fn no_folder_state(&self, theme: &Theme, cx: &mut Context<Self>) -> impl IntoElement {
        let is_portuguese = self.scope.is_portuguese;
        let open = Button::new("git-open-workspace")
            .small()
            .label(if is_portuguese { "Abrir projeto…" } else { "Open project…" })
            .on_click(cx.listener(|this, _, window, cx| crate::shell::run_command(&this.model.clone(), "workspacePick", Value::Null, window, cx)));
        let title = if is_portuguese { "Nenhuma pasta aberta" } else { "No folder open" };
        art::empty_state(Art::OpenFolder, title, None, false, theme).child(open)
    }

    fn progress_line(&self, theme: &Theme) -> Option<Div> {
        let key = match self.repository.progress.as_deref() {
            _ if self.repository.is_busy => Some("running"),
            Some("complete") => Some("complete"),
            Some("failed") => Some("failed"),
            Some(_) => Some("running"),
            None => self.repository.has_completed.then_some("complete"),
        };
        key.map(|key| div().px(px(16.)).py(px(4.)).text_size(theme.text_sm.size).text_color(theme.muted).child(self.translate(key)))
    }

    fn error_banner(&self, theme: &Theme) -> Option<Div> {
        (!self.repository.error.is_empty()).then(|| {
            div()
                .mx(px(16.))
                .my(px(8.))
                .px(px(12.))
                .py(px(8.))
                .rounded(theme.radius_md)
                .border_1()
                .border_color(theme.error.opacity(0.3))
                .text_size(theme.text_sm.size)
                .text_color(theme.error)
                .child(self.repository.error.clone())
        })
    }

    fn output_drawer(&self, cx: &mut Context<Self>) -> Option<Div> {
        if self.repository.output.trim().is_empty() {
            return None;
        }
        let is_open = self.repository.is_output_open;
        let toggle = Button::new("git-output")
            .ghost()
            .small()
            .icon(svg_icon(if is_open { "ChevronDown" } else { "ChevronRight" }))
            .label(self.translate("output"))
            .on_click(cx.listener(|this, _, _, cx| {
                this.repository.is_output_open = !this.repository.is_output_open;
                cx.notify();
            }));
        let theme = Theme::global(cx);
        Some(
            div()
                .flex_shrink_0()
                .px(px(16.))
                .py(px(8.))
                .border_t_1()
                .border_color(theme.line_subtle)
                .flex()
                .flex_col()
                .items_start()
                .child(toggle)
                .when(is_open, |drawer| {
                    drawer.child(
                        mono_text(theme).id("git-output-text").w_full().max_h(px(160.)).overflow_y_scroll().pt(px(8.)).child(self.repository.output.clone()),
                    )
                }),
        )
    }
}

impl Render for GitView {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let theme = &Theme::global(cx).clone();
        let base = div()
            .size_full()
            .flex()
            .flex_col()
            .min_w_0()
            .text_size(theme.text_base.size)
            .line_height(theme.text_base.line);
        if self.scope.folders.is_empty() {
            return base.child(self.no_folder_state(theme, cx));
        }
        let wide = window.viewport_size().width >= px(WIDE_LAYOUT_MIN_WIDTH);
        let content = self.repository.status.is_some().then(|| match self.tab {
            Tab::Changes => self.changes_tab(wide, window, cx).into_any_element(),
            Tab::Branches => self.branches_tab(cx).into_any_element(),
            Tab::Worktrees => self.worktrees_tab(cx).into_any_element(),
            Tab::History => self.history_tab(cx).into_any_element(),
            Tab::Stash => self.stashes_tab(cx).into_any_element(),
            Tab::Prs => self.pull_requests_tab(cx).into_any_element(),
        });
        let header = self.repository_header(cx);
        let view = cx.entity().downgrade();
        let notice = self.repository.status.as_ref().and_then(|status| status.ai_session.as_ref()).map(|session| self.ai_notice(session, &view, cx));
        let review = self.review_panel(cx);
        let tabs = self.tab_bar(wide, cx);
        let theme = Theme::global(cx);
        let progress = self.progress_line(theme);
        let error = self.error_banner(theme);
        let output = self.output_drawer(cx);
        let theme = Theme::global(cx);
        base.child(header)
            .children(notice.map(|notice| div().px(px(16.)).py(px(8.)).border_b_1().border_color(theme.line_subtle).child(notice)))
            .children(review)
            .child(tabs)
            .children(error)
            .children(progress)
            .child(div().flex_1().min_h_0().children(content).when(
                self.repository.status.is_none() && self.repository.status_task.is_some(),
                |body| body.child(empty_note(self.translate("statusLoading"), theme)),
            ))
            .children(output)
    }
}
