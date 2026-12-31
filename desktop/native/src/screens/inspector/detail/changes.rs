use crate::conversation::agent::comments::AnnotatedDiff;
use crate::screens::orchestrator::parts::{ButtonSpec, DisclosureLabel, HostRequest};
use super::*;

struct WorktreeLog {
    id: &'static str,
    title: &'static str,
    output: String,
    is_open: bool,
    has_failed: bool,
    toggle: fn(&mut TaskDetail),
}

impl TaskDetail {
    pub(super) fn changes_tab(&mut self, change_set: &ChangeSet, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let head = self.change_status_row(change_set, locale, theme, cx);
        let facts = commit_facts(change_set, locale, theme);
        let setup = self.setup_log(change_set, locale, theme, cx);
        let finish = self.finish_log(change_set, locale, theme, cx);
        let body = self.patch_view(locale, theme, cx);
        col()
            .size_full()
            .gap(px(12.))
            .child(head)
            .children(change_set.error.clone().map(|error| tinted_note(error, theme.error, theme)))
            .child(facts)
            .children(setup)
            .children(finish)
            .child(body)
    }

    fn collapsible_log(
        &self,
        log: WorktreeLog,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let WorktreeLog { id, title, output, is_open, has_failed, toggle } = log;
        col()
            .rounded(theme.radius_md)
            .border_1()
            .border_color(if has_failed { theme.error } else { theme.line_subtle })
            .bg(theme.raised)
            .child(parts::disclosure(
                DisclosureLabel { id, open: is_open, title },
                theme,
                cx.listener(move |this, _, _, cx| {
                    toggle(this);
                    cx.notify();
                }),
            ))
            .when(is_open, |this| {
                this.child(
                    div()
                        .id(SharedString::from(format!("{id}-log")))
                        .max_h(px(224.))
                        .overflow_y_scroll()
                        .px(px(12.))
                        .py(px(8.))
                        .font_family(theme.mono.clone())
                        .text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                        .text_color(theme.muted)
                        .child(output),
                )
            })
    }

    fn change_status_row(&self, change_set: &ChangeSet, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let (glyph, tone, label) = parts::change_style(&change_set.status, locale);
        let explanation = match change_set.status.as_str() {
            "pending" => pick(locale, "O principal ainda não incorporou.", "Not incorporated by the principal yet."),
            "applied" => pick(locale, "Incorporadas ao projeto.", "Incorporated into the project."),
            "conflict" => pick(locale, "Há conflito com o projeto.", "They conflict with the project."),
            "discarded" => pick(locale, "Outro participante foi escolhido nesta comparação.", "Another participant was chosen in this comparison."),
            _ => pick(locale, "Estado não confirmado.", "State not confirmed."),
        };
        let can_choose = self.can_choose(change_set, cx);
        row()
            .flex_wrap()
            .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
            .text_color(theme.muted)
            .child(
                parts::hinted("change-status", explanation)
                    .child(kit::icon(glyph, theme.icon.sm, parts::tone(tone, theme)))
                    .child(label),
            )
            .child(div().flex_1())
            .when(can_choose, |status| status.child(self.choose_task_button(locale, cx)))
    }

    fn choose_task_button(&self, locale: &str, cx: &mut Context<Self>) -> impl IntoElement + use<> {
        parts::button(
            ButtonSpec {
                id: "task-choose",
                glyph: Some("Check"),
                label: pick(locale, "Escolher este", "Choose this"),
                variant: Variant::Primary,
                enabled: !self.is_choosing,
            },
            cx.listener(|this, _, window, cx| {
                this.is_choosing = true;
                let input = json!({ "id": this.task.id });
                parts::run(
                    HostRequest { model: &this.model, name: "chooseComparisonTask", input },
                    window,
                    cx,
                    |this, _, _, cx| {
                        this.is_choosing = false;
                        cx.notify();
                    },
                );
                cx.notify();
            }),
        )
    }

    fn can_choose(&self, change_set: &ChangeSet, cx: &App) -> bool {
        let task = &self.task;
        let tasks: Vec<Task> = model::read_snapshot_list(&self.model.read(cx).store.snapshot, "/tasks");
        let is_pending_candidate =
            task.group.is_some() && !task.discarded && change_set.status == "pending" && change_set.result_commit.is_some();
        is_pending_candidate
            && !tasks.iter().any(|sibling| {
                sibling.group == task.group
                    && sibling.id != task.id
                    && sibling.change_set.as_ref().is_some_and(|applied| applied.status == "applied")
            })
    }

    fn setup_log(&self, change_set: &ChangeSet, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        change_set.setup_log.clone().map(|output| {
            let title = pick(locale, "Log de preparação do worktree", "Worktree setup log");
            let log = WorktreeLog {
                id: "setup",
                title,
                output,
                is_open: self.is_setup_open,
                has_failed: false,
                toggle: |detail| detail.is_setup_open = !detail.is_setup_open,
            };
            self.collapsible_log(log, theme, cx)
        })
    }

    fn finish_log(&self, change_set: &ChangeSet, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Option<Div> {
        change_set.worktree_finish_log.clone().map(|output| {
            let has_failed = change_set.did_worktree_finish_fail == Some(true);
            let title = if has_failed {
                pick(locale, "Ações ao terminar · falharam", "Actions on finish · failed")
            } else {
                pick(locale, "Ações ao terminar", "Actions on finish")
            };
            let log = WorktreeLog {
                id: "finish",
                title,
                output,
                is_open: self.is_finish_open,
                has_failed,
                toggle: |detail| detail.is_finish_open = !detail.is_finish_open,
            };
            self.collapsible_log(log, theme, cx)
        })
    }

    fn sync_diff(&mut self, patch: &String, cx: &mut Context<Self>) {
        if self.diff.as_ref().is_none_or(|(held, _, _)| held != patch) {
            match DiffFile::parse(patch) {
                Ok(files) => {
                    let state = cx.new(|cx| DiffState::new(files, cx));
                    if patch.len() > COLLAPSE_DIFF_ABOVE_BYTES {
                        state.update(cx, |state, cx| state.set_all_files_collapsed(true, cx));
                    }
                    let target = Target::Composer { origin: None };
                    let comments = LineComments::new(self.model.clone(), state.clone(), target, cx);
                    cx.observe(&comments, |_, _, cx| cx.notify()).detach();
                    self.diff = Some((patch.clone(), state, comments));
                }
                Err(_) => self.diff = None,
            }
        }
    }

    fn patch_view(&mut self, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let patch = self.patch.clone().filter(|patch| !patch.is_empty());
        match &patch {
            Some(patch) => {
                self.sync_diff(patch, cx);
                match &self.diff {
                    Some((_, state, comments)) => {
                        let comment_target = match model::is_active(&self.task) {
                            true => Target::Field(self.composer.downgrade()),
                            false => Target::Composer {
                                origin: Some(format!("{} ({})", model::agent_name(&self.task.id, self.task.name.as_deref()), self.task.id)),
                            },
                        };
                        comments.update(cx, |comments, _| comments.set_target(comment_target));
                        let diff = LineComments::wire(
                            comments,
                            AnnotatedDiff { diff: Diff::new(state), extra: Vec::new() },
                            |_, _, _| div().into_any_element(),
                            cx,
                        );
                        div().flex_1().min_h(px(240.)).child(diff.size_full())
                    }
                    None => div().font_family(theme.mono.clone()).text_size(theme.text_xs.size).line_height(theme.text_xs.line).child(patch.clone()),
                }
            }
            None => muted_text(
                match (self.is_loaded, model::is_active(&self.task)) {
                    (true, true) => pick(locale, "Aguardando o resultado.", "Waiting for the result."),
                    (true, false) => pick(locale, "Nenhuma alteração.", "No changes."),
                    (false, _) => "…",
                },
                theme,
            ),
        }
    }
}

fn commit_facts(change_set: &ChangeSet, locale: &str, theme: &Theme) -> Div {
    let copyable = |id: &'static str, label: &'static str, shown: String, copied: String| {
        let hover = theme.fg;
        row()
            .child(div().w(px(72.)).flex_shrink_0().text_color(theme.subtle).child(label))
            .child(
                row()
                    .id(id)
                    .min_w_0()
                    .gap(px(4.))
                    .font_family(theme.mono.clone())
                    .text_size(theme.text_xs.size).line_height(theme.text_xs.line)
                    .text_color(theme.muted)
                    .cursor_pointer()
                    .hover(move |style| style.text_color(hover))
                    .tooltip(crate::design::key_badge::tooltip(pick(locale, "Copiar o caminho", "Copy the path")))
                    .on_click(move |_, _, cx| cx.write_to_clipboard(ClipboardItem::new_string(copied.clone())))
                    .child(div().min_w_0().truncate().child(shown))
                    .child(kit::icon("Copy", theme.icon.xs, theme.subtle)),
            )
    };
    let short_commit = |commit: &str| commit.chars().take(10).collect::<String>();
    let mut commits = short_commit(&change_set.baseline);
    if let Some(result) = &change_set.result_commit {
        commits += &format!(" → {}", short_commit(result));
    }
    col()
        .gap(px(4.))
        .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
        .child(copyable("worktree", "Worktree", abbreviate_home(&change_set.worktree), change_set.worktree.clone()))
        .child(copyable("commits", "Commits", commits.clone(), commits))
}
