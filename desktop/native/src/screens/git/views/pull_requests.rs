use crate::design::WindowScope;
use crate::screens::orchestrator::parts::HintIcon;
use super::*;

fn check_state_icon(state: &str, theme: &Theme) -> (&'static str, Hsla) {
    match state {
        "SUCCESS" => ("CheckCircle2", theme.success),
        "FAILURE" | "ERROR" | "TIMED_OUT" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => ("CircleAlert", theme.error),
        "SKIPPED" | "NEUTRAL" | "CANCELLED" => ("Minus", theme.subtle),
        _ => ("Clock", theme.warning),
    }
}

impl GitView {
    pub(super) fn pull_requests_tab(&self, cx: &mut Context<Self>) -> AnyElement {
        let rows: Vec<_> = self
            .tab_rows::<PullRequest>()
            .unwrap_or_default()
            .into_iter()
            .map(|pull_request| self.pull_request_row(&pull_request, cx))
            .collect();
        let create = self.pull_request_creation(cx);
        let list = self.rows_panel("prs", rows, Some(self.translate("noPrs")), cx);
        self.tab_page("git-prs", [Some(create), list].into_iter().flatten(), cx)
    }

    fn pull_request_creation(&self, cx: &mut Context<Self>) -> Div {
        let theme = Theme::global(cx).clone();
        let is_ready = !self.fields.pr_title.read(cx).value().trim().is_empty() && !self.fields.pr_base.read(cx).value().trim().is_empty();
        let toggle = Button::new("git-pr-form")
            .ghost()
            .small()
            .icon(svg_icon(if self.repository.is_pr_form_open { "ChevronDown" } else { "ChevronRight" }))
            .label(self.translate("createPr"))
            .on_click(cx.listener(|this, _, _, cx| {
                this.repository.is_pr_form_open = !this.repository.is_pr_form_open;
                cx.notify();
            }));
        let form = self.repository.is_pr_form_open.then(|| {
            div()
                .flex()
                .flex_col()
                .items_start()
                .gap(px(8.))
                .p(px(12.))
                .border_t_1()
                .border_color(theme.line_subtle)
                .child(Styled::h(Input::new(&self.fields.pr_title), theme.control.md))
                .child(Styled::h(Input::new(&self.fields.pr_base), theme.control.md))
                .child(div().w_full().child(Textarea::new(&self.fields.pr_body)))
                .child(
                    ui::primary("git-create-pr", self.translate("createPr"))
                        .icon(svg_icon("Plus"))
                        .disabled(self.repository.is_busy || !is_ready)
                        .on_click(cx.listener(|this, _, window, cx| this.create_pr(window, cx))),
                )
        });
        ui::panel(&theme).child(div().p(px(8.)).flex().child(toggle)).children(form)
    }

    fn pull_request_row(&self, pull_request: &PullRequest, cx: &mut Context<Self>) -> Div {
        let is_busy = self.repository.is_busy;
        let number = pull_request.number;
        let url = pull_request.url.clone();
        let theme = Theme::global(cx).clone();
        let buttons = [
            icon_action(
                kit::IconButton::new(("git-checks", number as usize), "ListChecks", self.translate_with_name("prChecks", &number.to_string()), &theme),
                is_busy,
                cx.listener(move |this, _, window, cx| this.run_exclusive_request("checks", json!({"number": number}), FollowUp::ShowChecks(number), WindowScope { window, cx })),
            ),
            kit::icon_button(("git-open-pr", number as usize), "ExternalLink", self.translate_with_name("openPr", &number.to_string()), &theme)
                .on_click(cx.listener(move |this, _, window, cx| this.open_external(&url, window, cx)))
                .into_any_element(),
        ];
        let theme = Theme::global(cx);
        let checks = self.repository.checks.as_ref().filter(|(checked, _)| *checked == number).map(|(_, answer)| self.check_list(answer, theme, cx));
        list_row(theme)
            .flex_col()
            .items_stretch()
            .gap(px(0.))
            .child(
                div()
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .child(mono_text(theme).text_color(theme.subtle).child(format!("#{number}")))
                    .child(truncated(pull_request.title.clone()).text_size(theme.text_sm.size).line_height(theme.text_sm.line))
                    .children(buttons),
            )
            .child(mono_text(theme).py(px(4.)).text_color(theme.subtle).child(format!("{} → {}", pull_request.head_ref_name, pull_request.base_ref_name)))
            .children(checks)
    }

    fn check_list(&self, answer: &Value, theme: &Theme, cx: &Context<Self>) -> Div {
        let checks: Vec<Check> = serde_json::from_value(answer.clone()).unwrap_or_default();
        let list = div().mt(px(8.)).pt(px(8.)).border_t_1().border_color(theme.line_subtle);
        if checks.is_empty() {
            return list.child(empty_note(self.translate("noChecks"), theme));
        }
        list.children(checks.into_iter().enumerate().map(|(row, check)| {
            let (glyph, tone) = check_state_icon(&check.state, theme);
            let link = check.link.clone();
            let hover = theme.hover;
            div()
                .id(("git-check-row", row))
                .when(!link.is_empty(), |line| {
                    line.cursor_pointer()
                        .hover(move |style| style.bg(hover))
                        .on_click(cx.listener(move |this, _, window, cx| this.open_external(&link, window, cx)))
                })
                .flex()
                .gap(px(8.))
                .py(px(4.))
                .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
                .child(truncated(check.name))
                .child(hint_icon(HintIcon {
                    id: ("git-check", row),
                    glyph,
                    size: theme.icon.sm,
                    color: tone,
                    label: check.state,
                }))
        }))
    }
}
