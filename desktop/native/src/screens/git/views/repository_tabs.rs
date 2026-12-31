use crate::design::WindowScope;
use crate::screens::git::dialogs::GitOperation;
use crate::screens::orchestrator::parts::HintIcon;
use super::*;

fn short_id(id: &str) -> String {
    id.chars().take(8).collect()
}

impl GitView {
    pub(super) fn branches_tab(&self, cx: &mut Context<Self>) -> AnyElement {
        let is_busy = self.repository.is_busy;
        let name = self.fields.branch_name.read(cx).value();
        let theme = Theme::global(cx).clone();
        let form = field_toolbar(&theme)
            .child(div().flex_1().min_w_0().child(Styled::h(Input::new(&self.fields.branch_name), theme.control.md)))
            .child(icon_action(
                kit::IconButton::new("git-create-branch", "Plus", self.translate("create"), &theme),
                is_busy || name.trim().is_empty(),
                cx.listener(|this, _, window, cx| this.create_branch(window, cx)),
            ));
        let rows: Vec<_> = self
            .tab_rows::<Branch>()
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(index, branch)| self.branch_row(index, &branch, cx))
            .collect();
        let list = self.rows_panel("branches", rows, Some(self.translate("noBranches")), cx);
        self.tab_page("git-branches", [Some(form), list].into_iter().flatten(), cx)
    }

    fn branch_row(&self, index: usize, branch: &Branch, cx: &mut Context<Self>) -> Div {
        let is_busy = self.repository.is_busy;
        let input = |action: &str| json!({"action": action, "name": branch.name});
        let (switch, compare, delete) = (input("switch"), input("compare"), json!({"action": "delete", "name": branch.name, "confirmed": true, "force": !branch.merged}));
        let title = self.translate("comparing").replace("{name}", &branch.name);
        let question_key = if branch.merged { "deleteQuestion" } else { "deleteUnmergedQuestion" };
        let question = self.translate_with_name(question_key, &branch.name);
        let theme = Theme::global(cx).clone();
        let buttons = [
            icon_action(
                kit::IconButton::new(("git-switch", index), "ArrowRightLeft", self.translate_with_name("switchBranch", &branch.name), &theme),
                is_busy || branch.current,
                cx.listener(move |this, _, window, cx| this.run_exclusive_request("branch", switch.clone(), FollowUp::ShowOutput, WindowScope { window, cx })),
            ),
            icon_action(
                kit::IconButton::new(("git-compare", index), "GitCompareArrows", self.translate_with_name("compareBranch", &branch.name), &theme),
                is_busy || branch.current,
                cx.listener(move |this, _, window, cx| {
                    this.run_exclusive_request("branch", compare.clone(), FollowUp::OpenComparison(title.clone()), WindowScope { window, cx })
                }),
            ),
            icon_action(
                kit::IconButton::new(("git-delete", index), "Trash2", self.translate_with_name("deleteBranch", &branch.name), &theme),
                is_busy || branch.current,
                cx.listener(move |this, _, window, cx| {
                    this.confirm(question.clone(), GitOperation { name: "branch", input: delete.clone(), after: FollowUp::ShowOutput }, window, cx)
                }),
            ),
        ];
        list_row(&theme)
            .child(truncated(branch.name.clone()).font_family(theme.mono.clone()).text_size(theme.text_sm.size).line_height(theme.text_sm.line))
            .when(branch.current, |row| row.child(hint_icon(HintIcon { id: ("git-current", index), glyph: "Check", size: theme.icon.sm, color: theme.accent, label: self.translate("current") })))
            .when(!branch.current && branch.merged, |row| {
                row.child(hint_icon(HintIcon {
                    id: ("git-merged", index),
                    glyph: "GitMerge",
                    size: theme.icon.sm,
                    color: theme.subtle,
                    label: self.translate("merged"),
                }))
            })
            .children(buttons)
    }

    pub(super) fn worktrees_tab(&self, cx: &mut Context<Self>) -> AnyElement {
        let rows: Vec<_> = self
            .tab_rows::<Worktree>()
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(index, worktree)| self.worktree_row(index, &worktree, cx))
            .collect();
        let list = self.rows_panel("worktrees", rows, None, cx);
        self.tab_page("git-worktrees", list, cx)
    }

    fn worktree_row(&self, index: usize, worktree: &Worktree, cx: &mut Context<Self>) -> Div {
        let buttons = self.worktree_actions(index, worktree, cx);
        let theme = Theme::global(cx);
        let badges = self.worktree_badges(index, worktree, theme);
        let head = worktree.branch.clone().unwrap_or_else(|| short_id(&worktree.head));
        list_row(theme)
            .child(
                div()
                    .flex_1()
                    .min_w_0()
                    .flex()
                    .flex_col()
                    .child(div().flex().items_center().gap(px(8.)).child(mono_text(theme).child(head)).children(badges))
                    .child(mono_text(theme).py(px(4.)).truncate().text_color(theme.subtle).child(worktree.path.clone()))
                    .when_some(worktree.task.as_ref(), |this, task| {
                        this.child(div().truncate().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(task.title.clone()))
                    }),
            )
            .children(buttons)
    }

    fn worktree_actions(&self, index: usize, worktree: &Worktree, cx: &mut Context<Self>) -> [AnyElement; 3] {
        let is_busy = self.repository.is_busy;
        let path = worktree.path.clone();
        let compare = json!({"action": "compare", "path": worktree.path});
        let remove = json!({"action": "remove", "path": worktree.path, "confirmed": true});
        let title = self.translate("mainCompare").to_owned();
        let question = self.translate_with_name("removeQuestion", &worktree.path);
        let active = worktree.task.as_ref().is_some_and(|task| task.is_active);
        let theme = Theme::global(cx).clone();
        let is_removal_blocked = is_busy || worktree.main || worktree.current;
        [
            icon_action(
                kit::IconButton::new(("git-open-tree", index), "ExternalLink", self.translate_with_name("openWorktree", &worktree.path), &theme),
                is_busy,
                cx.listener(move |this, _, window, cx| fire(&this.model, "windowNew", json!({"path": path}), WindowScope { window, cx })),
            ),
            icon_action(
                kit::IconButton::new(("git-compare-tree", index), "GitCompareArrows", self.translate_with_name("compareWorktree", &worktree.path), &theme),
                is_busy || worktree.main,
                cx.listener(move |this, _, window, cx| {
                    this.run_exclusive_request("worktree", compare.clone(), FollowUp::OpenComparison(title.clone()), WindowScope { window, cx })
                }),
            ),
            icon_action(
                kit::IconButton::new(("git-remove-tree", index), "Trash2", self.translate_with_name("removeWorktree", &worktree.path), &theme),
                is_removal_blocked || worktree.locked || active,
                cx.listener(move |this, _, window, cx| {
                    this.confirm(
                        question.clone(),
                        GitOperation { name: "worktree", input: remove.clone(), after: FollowUp::ShowOutput },
                        window,
                        cx,
                    )
                }),
            ),
        ]
    }

    fn worktree_badges(&self, index: usize, worktree: &Worktree, theme: &Theme) -> Vec<AnyElement> {
        let flags = [(worktree.main, "main", "Star"), (worktree.current, "current", "Check"), (worktree.locked, "locked", "Lock")];
        let mut badges: Vec<_> = flags
            .into_iter()
            .filter(|(is_set, ..)| *is_set)
            .map(|(_, key, glyph)| {
                let id = SharedString::from(format!("git-tree-{key}-{index}"));
                hint_icon(HintIcon { id, glyph, size: theme.icon.sm, color: theme.muted, label: self.translate(key) })
                    .into_any_element()
            })
            .collect();
        if let Some(task) = &worktree.task {
            let tone = if task.is_active { theme.warning } else { theme.info };
            let label = self.translate("task").replace("{id}", &short_id(&task.id));
            let hint = match task.is_active {
                true => format!("{label} · {}", self.translate("activeTask")),
                false => label,
            };
            badges.push(
                hint_icon(HintIcon { id: ("git-tree-task", index), glyph: "Bot", size: theme.icon.sm, color: tone, label: hint })
                    .into_any_element(),
            );
        }
        badges
    }

    pub(super) fn history_tab(&self, cx: &mut Context<Self>) -> AnyElement {
        let form = self.history_toolbar(cx);
        if let Some(blame) = &self.repository.blame {
            let panel = self.blame_panel(blame, Theme::global(cx));
            return self.tab_page("git-history", [form, panel], cx);
        }
        let rows: Vec<_> = self
            .tab_rows::<Commit>()
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(index, commit)| self.commit_row(index, &commit, cx))
            .collect();
        let list = self.rows_panel("history", rows, Some(self.translate("noHistory")), cx);
        self.tab_page("git-history", [Some(form), list].into_iter().flatten(), cx)
    }

    fn commit_row(&self, index: usize, commit: &Commit, cx: &mut Context<Self>) -> Stateful<Div> {
        let mut input = json!({"hash": commit.hash});
        if let Some(path) = commit.path.as_deref().or_else(|| {
            (!self.repository.history_path.is_empty()).then_some(self.repository.history_path.as_str())
        }) {
            input["path"] = Value::from(path);
        }
        let title = commit.subject.clone();
        let click = cx.listener(move |this: &mut Self, _: &ClickEvent, window, cx| {
            this.run_exclusive_request("show", input.clone(), FollowUp::OpenComparison(title.clone()), WindowScope { window, cx })
        });
        let theme = Theme::global(cx);
        let hover = theme.hover;
        list_row(theme)
            .id(("git-commit-row", index))
            .gap(px(12.))
            .hover(move |style| style.bg(hover))
            .on_click(click)
            .child(mono_text(theme).text_color(theme.subtle).child(short_id(&commit.hash)))
            .child(truncated(commit.subject.clone()).text_size(theme.text_sm.size).line_height(theme.text_sm.line))
            .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(commit.author.clone()))
            .child(mono_text(theme).text_color(theme.subtle).child(commit.date.chars().take(10).collect::<String>()))
    }

    fn history_toolbar(&self, cx: &mut Context<Self>) -> Div {
        let has_typed_path = !self.fields.history_path.read(cx).value().trim().is_empty();
        let is_showing_all_history = self.repository.history_path.is_empty() && self.repository.blame.is_none();
        let theme = Theme::global(cx).clone();
        field_toolbar(&theme)
            .child(div().flex_1().min_w_0().child(Styled::h(kit::search_input(&self.fields.history_path, &theme), theme.control.md)))
            .child(icon_action(
                kit::IconButton::new("git-blame", "Eye", self.translate("blame"), &theme),
                !has_typed_path,
                cx.listener(|this, _, window, cx| {
                    let path = Self::field_value(&this.fields.history_path, cx).trim().to_owned();
                    this.run_exclusive_request("blame", json!({"path": path}), FollowUp::ShowBlame, WindowScope { window, cx })
                }),
            ))
            .child(icon_action(
                kit::IconButton::new("git-all-history", "History", self.translate("allHistory"), &theme),
                is_showing_all_history,
                cx.listener(|this, _, window, cx| {
                    this.fields.history_path.update(cx, |field, cx| field.set_value("", window, cx));
                    this.search_history(window, cx);
                }),
            ))
    }

    fn blame_panel(&self, blame: &str, theme: &Theme) -> Div {
        let text = mono_text(theme)
            .id("git-blame-text")
            .p(px(12.))
            .overflow_x_scroll()
            .whitespace_nowrap()
            .children(blame.lines().map(|line| div().child(line.to_owned())));
        ui::panel(theme).child(ui::panel_header(self.translate("blame"), None, theme)).child(text)
    }

    pub(super) fn stashes_tab(&self, cx: &mut Context<Self>) -> AnyElement {
        let is_busy = self.repository.is_busy;
        let theme = Theme::global(cx).clone();
        let form = field_toolbar(&theme).child(div().flex_1().min_w_0().child(Styled::h(Input::new(&self.fields.stash_message), theme.control.md))).child(icon_action(
            kit::IconButton::new("git-save-stash", "Plus", self.translate("saveStash"), &theme),
            is_busy,
            cx.listener(|this, _, window, cx| this.save_stash(window, cx)),
        ));
        let rows: Vec<_> = self
            .tab_rows::<Stash>()
            .unwrap_or_default()
            .into_iter()
            .enumerate()
            .map(|(index, stash)| self.stash_row(index, &stash, cx))
            .collect();
        let list = self.rows_panel("stash", rows, Some(self.translate("noStash")), cx);
        self.tab_page("git-stashes", [Some(form), list].into_iter().flatten(), cx)
    }

    fn stash_row(&self, index: usize, stash: &Stash, cx: &mut Context<Self>) -> Div {
        let is_busy = self.repository.is_busy;
        let input = |action: &str, confirmed: bool| json!({"action": action, "stashReference": stash.stash_reference, "hash": stash.hash, "confirmed": confirmed});
        let (show, apply, pop, drop) = (input("show", false), input("apply", false), input("pop", true), input("drop", true));
        let title = stash.stash_reference.clone();
        let (pop_question, drop_question) = (self.translate_with_name("popQuestion", &stash.stash_reference), self.translate_with_name("dropQuestion", &stash.stash_reference));
        let theme = Theme::global(cx).clone();
        let buttons = [
            icon_action(
                kit::IconButton::new(("git-show-stash", index), "GitCompareArrows", self.translate_with_name("compareStash", &stash.stash_reference), &theme),
                is_busy,
                cx.listener(move |this, _, window, cx| this.run_exclusive_request("stash", show.clone(), FollowUp::OpenComparison(title.clone()), WindowScope { window, cx })),
            ),
            icon_action(
                kit::IconButton::new(("git-apply-stash", index), "Layers", self.translate_with_name("applyStash", &stash.stash_reference), &theme),
                is_busy,
                cx.listener(move |this, _, window, cx| this.run_exclusive_request("stash", apply.clone(), FollowUp::ShowOutput, WindowScope { window, cx })),
            ),
            icon_action(
                kit::IconButton::new(("git-pop-stash", index), "ArrowUp", self.translate_with_name("popStash", &stash.stash_reference), &theme),
                is_busy,
                cx.listener(move |this, _, window, cx| this.confirm(pop_question.clone(), GitOperation { name: "stash", input: pop.clone(), after: FollowUp::ShowOutput }, window, cx)),
            ),
            icon_action(
                kit::IconButton::new(("git-drop-stash", index), "Trash2", self.translate_with_name("deleteStash", &stash.stash_reference), &theme),
                is_busy,
                cx.listener(move |this, _, window, cx| this.confirm(drop_question.clone(), GitOperation { name: "stash", input: drop.clone(), after: FollowUp::ShowOutput }, window, cx)),
            ),
        ];
        list_row(&theme)
            .child(mono_text(&theme).text_color(theme.subtle).child(stash.stash_reference.clone()))
            .child(truncated(stash.subject.clone()).text_size(theme.text_sm.size).line_height(theme.text_sm.line))
            .children(buttons)
    }
}
