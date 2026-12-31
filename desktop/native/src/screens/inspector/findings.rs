use crate::design::ViewStyle;
use crate::screens::orchestrator::parts::{ButtonSpec, DisclosureLabel, HintIcon, HostRequest};
use gpui_kit::component::WindowExt as _;
use gpui_kit::component::notification::Notification;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;
use serde_json::{Value, json};

use super::detail::TaskDetail;
use crate::design::i18n::pick;
use crate::screens::files::{DocumentRef, open_document};
use crate::screens::terminal::links;
use crate::screens::orchestrator::model::{self, Finding, Tone};
use crate::screens::orchestrator::parts::{self, Variant, col, mono_xs, row, text_sm};
use crate::design::kit;
use crate::design::theme::Theme;

struct ReviewedFinding<'a> {
    index: usize,
    finding: &'a Finding,
    review: &'a model::Task,
    repository_path: Option<&'a str>,
}

fn review_status_note(review: Option<&model::Task>, has_no_findings: bool, locale: &str) -> Option<&'static str> {
    match review {
        Some(task) if !model::terminal(&task.state) => Some(pick(locale, "Revisando…", "Reviewing…")),
        None => Some(pick(locale, "Ainda não revisado.", "Not reviewed yet.")),
        Some(task) if task.state != "completed" => {
            Some(pick(locale, "A última revisão não terminou.", "The last review did not finish."))
        }
        Some(_) if has_no_findings => Some(pick(locale, "Sem achados.", "No findings.")),
        Some(_) => None,
    }
}

fn severity_style(finding: &Finding, locale: &str) -> (&'static str, Tone, &'static str) {
    match finding.severity.as_str() {
        "bug" => ("Bug", Tone::Error, "Bug"),
        "security" => ("ShieldQuestion", Tone::Error, pick(locale, "Segurança", "Security")),
        _ => ("TriangleAlert", Tone::Warning, pick(locale, "Aviso", "Warning")),
    }
}

fn state_style(finding: &Finding, locale: &str) -> (&'static str, Tone, &'static str) {
    match finding.state.as_str() {
        "open" => ("CircleAlert", Tone::Accent, pick(locale, "Precisa de você", "Needs you")),
        "fixing" => ("Wrench", Tone::Info, pick(locale, "Corrigindo", "Fixing")),
        "fixed" => ("CheckCircle2", Tone::Success, pick(locale, "Corrigido", "Fixed")),
        _ => ("X", Tone::Neutral, pick(locale, "Invalidado", "Invalidated")),
    }
}

struct FindingLocation<'a> {
    index: usize,
    finding: &'a Finding,
    place: String,
}

struct ReviewFinding<'a> {
    index: usize,
    finding: &'a Finding,
    review: &'a model::Task,
}

struct ReviewSummary<'a> {
    review: Option<&'a model::Task>,
    has_no_findings: bool,
    review_input: Option<Value>,
}

impl TaskDetail {
    pub(super) fn review_findings(&self, reviewed_id: &str, locale: &str, theme: &Theme, cx: &mut Context<Self>) -> Div {
        let snapshot = &self.model.read(cx).store.snapshot;
        let tasks: Vec<model::Task> = model::read_snapshot_list(snapshot, "/tasks");
        let review = model::latest_review(&tasks, reviewed_id, Some(&self.task.root_id));
        let mut findings = review.and_then(|task| task.review.clone()).unwrap_or_default().findings;
        findings.sort_by_key(Finding::settled);
        let review_input = self.review_request(reviewed_id, &tasks);
        let header =
            self.review_header(ReviewSummary { review, has_no_findings: findings.is_empty(), review_input }, locale, theme, cx);
        let mut list = col().gap(px(12.)).child(header);
        let Some(review) = review else { return list };
        if let Some(delta) = review.review.as_ref().and_then(|review| review.delta.as_ref()) {
            let label = pick(locale, "Desde a última revisão", "Since last review");
            list = list.child(parts::disclosure(
                DisclosureLabel { id: "review-delta", open: self.is_delta_open, title: label },
                theme,
                cx.listener(|detail, _, _, cx| {
                    detail.is_delta_open = !detail.is_delta_open;
                    cx.notify();
                }),
            ));
            if self.is_delta_open {
                let patch = if delta.is_empty() { pick(locale, "Sem alterações", "No changes").to_owned() } else { delta.clone() };
                list = list.child(mono_xs(theme).id("review-delta-patch").p(px(8.)).bg(theme.raised)
                    .rounded(theme.radius_md).max_h(px(240.)).overflow_y_scroll().child(patch));
            }
        }
        let repository_path = self.reviewed_repository(reviewed_id, &tasks, cx);
        for (index, finding) in findings.iter().enumerate() {
            let reviewed_finding = ReviewedFinding { index, finding, review, repository_path: repository_path.as_deref() };
            list = list.child(self.finding_card(reviewed_finding, locale, theme, cx));
        }
        list
    }

    fn review_request(&self, reviewed_id: &str, tasks: &[model::Task]) -> Option<Value> {
        if reviewed_id == "local" {
            Some(json!({ "rootId": self.task.root_id }))
        } else {
            tasks
                .iter()
                .find(|task| task.id == reviewed_id)
                .filter(|task| !model::is_active(task))
                .and_then(|task| task.change_set.as_ref()?.result_commit.as_ref())
                .map(|_| json!({ "taskId": reviewed_id }))
        }
    }

    fn review_header(
        &self,
        ReviewSummary { review, has_no_findings, review_input }: ReviewSummary<'_>,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let note = review_status_note(review, has_no_findings, locale);
        let reviewer = review.map(|task| {
            format!("{} {}", pick(locale, "por", "by"), model::agent_name(&task.id, task.name.as_deref()))
        });
        row()
            .min_h(theme.control.sm)
            .flex_wrap()
            .text_size(theme.text_sm.size).line_height(theme.text_sm.line)
            .text_color(theme.muted)
            .child(
                row()
                    .flex_1()
                    .min_w_0()
                    .gap(px(4.))
                    .children(note)
                    .children(reviewer.map(|reviewer| div().text_color(theme.subtle).child(reviewer))),
            )
            .children(
                review_input.map(|review_input| self.start_review_button(review, review_input, ViewStyle { locale, theme }, cx)),
            )
    }

    fn start_review_button(
        &self,
        review: Option<&model::Task>,
        review_input: Value,
        ViewStyle { locale, theme }: ViewStyle<'_, '_>,
        cx: &mut Context<Self>,
    ) -> AnyElement {
        let label = match review {
            Some(_) => pick(locale, "Revisar de novo", "Review again"),
            None => pick(locale, "Revisar", "Review"),
        };
        let is_review_running = review.is_some_and(|task| !model::terminal(&task.state));
        let can_start_review = !is_review_running && !self.is_starting_review;
        kit::disabled_icon_button(
            kit::IconButton::new("review-start", "ScanSearch", label, theme),
            !can_start_review,
            cx.listener(move |detail, _, window, cx| {
                if !can_start_review {
                    return;
                }
                detail.is_starting_review = true;
                parts::run(
                    HostRequest { model: &detail.model, name: "reviewStart", input: review_input.clone() },
                    window,
                    cx,
                    |detail, _, _, cx| {
                        detail.is_starting_review = false;
                        cx.notify();
                    },
                );
                cx.notify();
            }),
        )
        .into_any_element()
    }

    fn reviewed_repository(&self, reviewed_id: &str, tasks: &[model::Task], cx: &App) -> Option<String> {
        let snapshot = &self.model.read(cx).store.snapshot;
        if reviewed_id == "local" {
            snapshot
                .pointer("/conversation/workspace/folders")
                .and_then(Value::as_array)
                .and_then(|folders| folders.iter().find(|folder| folder["id"] == self.task.root_id.as_str()))
                .and_then(|folder| folder["repository"].as_str())
                .map(str::to_owned)
        } else {
            tasks.iter().find(|task| task.id == reviewed_id).and_then(|task| task.change_set.as_ref()).map(|set| set.repository.clone())
        }
    }

    fn finding_card(
        &self,
        reviewed_finding: ReviewedFinding<'_>,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let ReviewedFinding { index, finding, review, repository_path } = reviewed_finding;
        let (glyph, tone, label) = severity_style(finding, locale);
        let (state_glyph, state_tone, state) = state_style(finding, locale);
        let source_location = finding.file.as_ref().map(|file| match finding.line {
            Some(line) => format!("{file}:{line}"),
            None => file.clone(),
        });
        col()
            .gap(px(6.))
            .rounded(theme.radius_md)
            .border_1()
            .border_color(theme.line_subtle)
            .bg(theme.raised)
            .px(px(12.))
            .py(px(8.))
            .child(
                row()
                    .flex_wrap()
                    .child(parts::hint_icon(HintIcon {
                        id: ("severity", index),
                        glyph,
                        size: theme.icon.sm,
                        color: parts::tone(tone, theme),
                        label,
                    }))
                    .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(finding.title.clone()))
                    .child(parts::hint_icon(HintIcon {
                        id: ("finding-state", index),
                        glyph: state_glyph,
                        size: theme.icon.sm,
                        color: parts::tone(state_tone, theme),
                        label: state,
                    })),
            )
            .children(source_location.map(|location| self.finding_place(FindingLocation { index, finding, place: location }, repository_path, theme)))
            .child(
                text_sm(theme)
                    .text_color(if finding.settled() { theme.subtle } else { theme.muted })
                    .child(finding.explanation.clone()),
            )
            .when(!finding.settled(), |card| card.child(self.finding_decisions(ReviewFinding { index, finding, review }, locale, cx)))
    }

    fn finding_place(
        &self,
        FindingLocation { index, finding, place }: FindingLocation<'_>,
        repository_path: Option<&str>,
        theme: &Theme,
    ) -> impl IntoElement {
        let hover = theme.fg;
        let model = self.model.clone();
        let file = finding.file.as_deref().and_then(|file| links::resolve_under(file, repository_path));
        let line = finding.line.and_then(|line| u32::try_from(line).ok());
        mono_xs(theme)
            .id(("place", index))
            .text_color(theme.muted)
            .cursor_pointer()
            .hover(move |style| style.text_color(hover))
            .on_click(move |_, window, cx| match file.clone() {
                Some(path) => open_document(DocumentRef { path, line, reveal: false }, &model, cx),
                None => window.push_notification(
                    Notification::error(pick(
                        model.read(cx).store.locale(),
                        "Não foi possível localizar este arquivo.",
                        "Could not locate this file.",
                    )),
                    cx,
                ),
            })
            .child(place)
    }

    fn finding_decisions(
        &self,
        ReviewFinding { index, finding, review }: ReviewFinding<'_>,
        locale: &str,
        cx: &mut Context<Self>,
    ) -> Div {
        let can_decide = model::terminal(&review.state) && !self.deciding_findings.contains(&finding.id);
        let decide = |action: &'static str| {
            let (review_id, finding_id) = (review.id.clone(), finding.id.clone());
            move |detail: &mut Self, _: &ClickEvent, window: &mut Window, cx: &mut Context<Self>| {
                detail.deciding_findings.insert(finding_id.clone());
                let input = json!({ "id": review_id, "finding": finding_id, "action": action });
                let pending_finding_id = finding_id.clone();
                parts::run(
                    HostRequest { model: &detail.model, name: "decideReviewFinding", input },
                    window,
                    cx,
                    move |detail, _, _, cx| {
                        detail.deciding_findings.remove(&pending_finding_id);
                        cx.notify();
                    },
                );
                cx.notify();
            }
        };
        row()
            .when(finding.state == "open", |actions| {
                actions.child(parts::button(
                    ButtonSpec {
                        id: ("fix", index),
                        glyph: None,
                        label: pick(locale, "Corrigir", "Fix"),
                        variant: Variant::Secondary,
                        enabled: can_decide,
                    },
                    cx.listener(decide("fix")),
                ))
            })
            .child(parts::button(
                ButtonSpec {
                    id: ("invalidate", index),
                    glyph: None,
                    label: pick(locale, "Invalidar", "Invalidate"),
                    variant: Variant::Ghost,
                    enabled: can_decide,
                },
                cx.listener(decide("invalidate")),
            ))
    }
}
