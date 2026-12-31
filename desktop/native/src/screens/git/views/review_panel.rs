use crate::design::WindowScope;
use crate::screens::orchestrator::parts::HintIcon;
use super::*;
use repository::Review;

struct ActiveReview<'a> {
    review_id: &'a str,
    running: bool,
}

struct FindingDecision<'a> {
    review_id: &'a str,
    finding_id: &'a str,
    running: bool,
}

impl GitView {
    pub(super) fn review_panel(&self, cx: &mut Context<Self>) -> Option<AnyElement> {
        self.repository.status.as_ref()?;
        let review = repository::latest_local_review(&self.model.read(cx).store.snapshot, &self.root)?;
        let is_running = review.is_running();
        let findings: Vec<_> = review.findings.iter().enumerate()
            .map(|(index, finding)| self.finding_card(index, finding, ActiveReview { review_id: &review.id, running: is_running }, cx))
            .collect();
        let header = self.review_panel_header(&review, cx);
        let theme = Theme::global(cx);
        Some(
            div()
                .id("git-review")
                .max_h(px(240.))
                .flex_shrink_0()
                .overflow_y_scroll()
                .px(px(16.))
                .py(px(8.))
                .border_b_1()
                .border_color(theme.line_subtle)
                .flex()
                .flex_col()
                .gap(px(8.))
                .child(header)
                .children(findings)
                .into_any_element(),
        )
    }

    fn review_panel_header(&self, review: &Review, cx: &mut Context<Self>) -> Div {
        let is_running = review.is_running();
        let summary = if is_running {
            "reviewRunning"
        } else if review.state != "completed" {
            "reviewFailed"
        } else if review.findings.is_empty() {
            "reviewNone"
        } else {
            ""
        };
        let root = self.root.clone();
        let again = icon_action(
            kit::IconButton::new("git-review-again", "ScanSearch", self.translate("reviewAgain"), Theme::global(cx)),
            is_running,
            cx.listener(move |this, _, window, cx| {
                fire(&this.model, "reviewStart", json!({"rootId": root}), WindowScope { window, cx });
            }),
        );
        let theme = Theme::global(cx);
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
            .text_color(theme.muted)
            .child(div().flex_1().child(self.translate(summary)))
            .child(again)
    }

    fn decision_button(
        &self,
        action: &'static str,
        index: usize,
        FindingDecision { review_id, finding_id, running }: FindingDecision<'_>,
        cx: &mut Context<Self>,
    ) -> Button {
        let input = json!({"id": review_id, "finding": finding_id, "action": action});
        Button::new((action, index)).small().label(self.translate(action)).disabled(running).on_click(cx.listener(
            move |this, _, window, cx| {
                fire(&this.model, "decideReviewFinding", input.clone(), WindowScope { window, cx });
            },
        ))
    }

    fn finding_card(
        &self,
        index: usize,
        finding: &Finding,
        ActiveReview { review_id, running }: ActiveReview<'_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let buttons: Vec<_> = if finding.is_settled() {
            Vec::new()
        } else {
            [(finding.state == "open").then_some("fix"), Some("invalidate")]
                .into_iter()
                .flatten()
                .map(|action| self.decision_button(action, index, FindingDecision { review_id, finding_id: &finding.id, running }, cx))
                .collect()
        };
        let theme = Theme::global(cx);
        div()
            .flex()
            .flex_col()
            .gap(px(6.))
            .px(px(12.))
            .py(px(8.))
            .rounded(theme.radius_md)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.raised)
            .child(self.finding_heading(index, finding, theme))
            .when(!finding.file.is_empty(), |card| card.child(self.finding_location(index, finding, theme)))
            .child(div().text_size(theme.text_sm.size).line_height(theme.text_sm.line).text_color(theme.muted).child(finding.explanation.clone()))
            .when(!buttons.is_empty(), |card| card.child(div().flex().gap(px(8.)).children(buttons)))
    }

    fn finding_heading(&self, index: usize, finding: &Finding, theme: &Theme) -> Div {
        let (severity_glyph, severity_tone) = match finding.severity.as_str() {
            "warning" => ("TriangleAlert", theme.warning),
            "security" => ("ShieldQuestion", theme.error),
            _ => ("Bug", theme.error),
        };
        let (state_glyph, state_key, state_tone) = match finding.state.as_str() {
            "fixing" => ("Wrench", "fixing", theme.info),
            "fixed" => ("CheckCircle2", "fixed", theme.success),
            "invalid" => ("X", "invalid", theme.muted),
            _ => ("CircleAlert", "open_", theme.accent),
        };
        div()
            .flex()
            .items_center()
            .gap(px(8.))
            .child(hint_icon(HintIcon {
                id: ("git-severity", index),
                glyph: severity_glyph,
                size: theme.icon.sm,
                color: severity_tone,
                label: self.translate(&finding.severity),
            }))
            .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(finding.title.clone()))
            .child(hint_icon(HintIcon {
                id: ("git-finding-state", index),
                glyph: state_glyph,
                size: theme.icon.sm,
                color: state_tone,
                label: self.translate(state_key),
            }))
    }

    fn finding_location(&self, index: usize, finding: &Finding, theme: &Theme) -> impl IntoElement {
        let (hover, model) = (theme.fg, self.model.clone());
        let repository_root = self.repository.status.as_ref().map(|status| status.root.as_str());
        let file = links::resolve_under(&finding.file, repository_root);
        let line = finding.line.and_then(|line| u32::try_from(line).ok());
        let place = match finding.line {
            Some(line) => format!("{}:{line}", finding.file),
            None => finding.file.clone(),
        };
        mono_text(theme)
            .id(("git-finding-place", index))
            .text_color(theme.muted)
            .cursor_pointer()
            .hover(move |style| style.text_color(hover))
            .on_click(move |_, _, cx| {
                if let Some(path) = file.clone() {
                    open_document(DocumentRef { path, line, reveal: false }, &model, cx);
                }
            })
            .child(place)
    }
}
