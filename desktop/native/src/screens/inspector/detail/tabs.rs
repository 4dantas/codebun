use super::*;

impl TaskDetail {
    pub(super) fn open_finding_count(&self, reviewed: Option<&str>, cx: &App) -> usize {
        let tasks: Vec<Task> = model::read_snapshot_list(&self.model.read(cx).store.snapshot, "/tasks");
        reviewed
            .and_then(|review_target| model::latest_review(&tasks, review_target, Some(&self.task.root_id)))
            .and_then(|task| task.review.as_ref())
            .map_or(0, |review| {
                review.findings.iter().filter(|finding| matches!(finding.state.as_str(), "open" | "fixing")).count()
            })
    }

    pub(super) fn tab_strip(
        &self,
        tab: Tab,
        reviewed: Option<&str>,
        ViewStyle { locale, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let task = &self.task;
        let tabs = self.visible_tabs(reviewed, locale, cx);
        row().flex_wrap().flex_shrink_0().gap(px(2.)).px(px(8.)).border_b_1().border_color(theme.line_subtle).children(
            tabs.into_iter().enumerate().map(|(index, (id, label, badge))| {
                let is_selected = id == tab;
                let hover = theme.fg;
                row()
                    .id(("tab", index))
                    .h(theme.control.md)
                    .px(px(8.))
                    .gap(px(6.))
                    .cursor_pointer()
                    .border_b_2()
                    .border_color(if is_selected { theme.accent } else { transparent_black() })
                    .text_color(if is_selected { theme.fg } else { theme.muted })
                    .hover(move |style| style.text_color(hover))
                    .on_click(cx.listener(move |this, _, _, cx| {
                        this.select_tab(id, cx);
                    }))
                    .child(label)
                    .children(badge.map(|badge| mono_xs(theme).text_color(theme.subtle).child(badge)))
                    .children(task.change_set.as_ref().filter(|_| id == Tab::Changes).map(|set| {
                        let (glyph, tone, name) = parts::change_style(&set.status, locale);
                        parts::hint_icon(HintIcon {
                            id: "tab-change-status",
                            glyph,
                            size: theme.icon.xs,
                            color: parts::tone(tone, theme),
                            label: name,
                        })
                    }))
            }),
        )
    }

    pub(super) fn visible_tabs(
        &self,
        reviewed: Option<&str>,
        locale: &str,
        cx: &App,
    ) -> Vec<(Tab, &'static str, Option<String>)> {
        let task = &self.task;
        let open_findings = self.open_finding_count(reviewed, cx);
        let activity_count = (!self.messages.is_empty()).then(|| self.messages.len().to_string());
        let mut tabs = vec![(Tab::Activity, pick(locale, "Atividade", "Activity"), activity_count)];
        if self.target.is_native() {
            return tabs;
        }
        tabs.push((Tab::Result, pick(locale, "Resultado", "Result"), None));
        if model::is_live(task) {
            tabs.push((Tab::Live, pick(locale, "Ao vivo", "Live"), None));
        }
        if task.change_set.is_some() {
            tabs.push((Tab::Changes, pick(locale, "Alterações", "Changes"), None));
        }
        if reviewed.is_some() {
            let count = (open_findings > 0).then(|| open_findings.to_string());
            tabs.push((Tab::Review, pick(locale, "Revisão", "Review"), count));
        }
        tabs
    }

    pub(super) fn tab_body(
        &mut self,
        tab: Tab,
        reviewed: Option<&str>,
        ViewStyle { locale, theme }: ViewStyle<'static, '_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let task = self.task.clone();
        match tab {
            Tab::Activity => col().gap(px(10.)).children(self.execution_history(locale, theme, cx))
                .child(self.activity_body(locale, theme)),
            Tab::Live => match &self.live {
                Some(view) => div().size_full().child(view.clone()),
                None => muted_text(
                    pick(locale, "A transmissão aparece quando a tarefa começar.", "The live view appears once the task starts."),
                    theme,
                ),
            },
            Tab::Result => col().gap(px(10.)).children(self.verification(locale, theme)).child(match &self.result {
                Some((_, view)) => div().child(view.clone()),
                None => muted_text(
                    match model::is_live(&task) {
                        true => pick(locale, "Aparece quando a tarefa terminar.", "Appears when the task ends."),
                        false => pick(locale, "Sem resultado.", "No result."),
                    },
                    theme,
                ),
            }),
            Tab::Review => self.review_findings(reviewed.unwrap_or_default(), locale, theme, cx),
            Tab::Changes => {
                let set = task.change_set.clone().unwrap_or_default();
                self.changes_tab(&set, locale, theme, cx)
            }
        }
    }

    pub(super) fn activity_body(&self, locale: &str, theme: &Theme) -> Div {
        if !self.messages.is_empty() {
            col().children(self.blocks.iter().filter_map(|block| self.views.get(&block.key).cloned()))
        } else if let Some(error) = &self.error {
            let prefix = pick(locale, "Não foi possível carregar os detalhes", "Could not load the details");
            col().items_center().child(art::spot(Art::Error, true, theme)).child(tinted_note(
                format!("{prefix}: {error}"),
                theme.error,
                theme,
            ))
        } else if self.is_loaded {
            muted_text(pick(locale, "Nenhuma atividade ainda.", "No activity yet."), theme)
        } else {
            muted_text("…", theme)
        }
    }
}
