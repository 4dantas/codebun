use crate::design::WindowScope;
use crate::screens::orchestrator::parts::{ButtonSpec, DisclosureLabel, HostRequest};
use super::*;
use crate::host::store::SessionSummary;
use crate::screens::orchestrator::model::Member;
use crate::screens::orchestrator::parts::{Variant, button, text_xs};

pub(super) enum OtherSessions {
    Loading,
    Failed,
    Ready { sessions: Vec<SessionSummary>, is_open: bool },
}

pub(super) struct AgentRows<'a> {
    pub active: Vec<model::TreeRow<'a>>,
    pub finished: Vec<Member<'a>>,
    pub pending: Vec<&'a model::Task>,
    pub requests: usize,
}

impl<'a> AgentRows<'a> {
    pub fn collect_for_board(snapshot: &Value, tasks: &'a [model::Task], natives: &'a [model::NativeAgent]) -> Self {
        let (active, finished) = model::board(tasks, natives);
        let pending = active
            .iter()
            .map(|(_, member)| member)
            .chain(&finished)
            .filter_map(|member| match *member {
                Member::Task(task) if needs_attention(task, tasks) => Some(task),
                _ => None,
            })
            .collect();
        let has_blocker = snapshot["goal"]["status"] == "blocked" || snapshot["sessionState"] == "failed";
        let approvals = snapshot["permissions"].as_array().map_or(0, Vec::len);
        Self { active, finished, pending, requests: approvals + usize::from(has_blocker) }
    }

    pub fn pending_count(&self) -> usize {
        self.pending.len() + self.requests
    }
}

fn needs_attention(task: &model::Task, tasks: &[model::Task]) -> bool {
    if task.discarded || task.escalated_to.is_some() {
        return false;
    }
    if let Some(review) = &task.review {
        return model::latest_review(tasks, &review.review_target, Some(&task.root_id))
            .is_some_and(|latest| latest.id == task.id)
            && (review.findings.iter().any(|finding| !finding.settled())
                || matches!(task.state.as_str(), "failed" | "unknown"));
    }
    matches!(task.state.as_str(), "waiting" | "unknown" | "failed")
        || (model::terminal(&task.state)
            && task.change_set.as_ref().is_some_and(|change| matches!(change.status.as_str(), "conflict" | "pending")))
        || task.outcome.as_ref().is_some_and(|outcome| outcome.verdict == "failure")
}

pub(super) fn pending_reason(task: &model::Task, locale: &str) -> &'static str {
    if task.review.is_some() {
        return pick(locale, "Revisão pendente", "Pending review");
    }
    match task.state.as_str() {
        "waiting" => return pick(locale, "Aguardando resposta", "Waiting for you"),
        "failed" => return pick(locale, "Falha na tarefa", "Task failed"),
        "unknown" => return pick(locale, "Estado desconhecido", "Unknown status"),
        _ => {}
    }
    match task.change_set.as_ref().map(|change| change.status.as_str()) {
        Some("conflict") => pick(locale, "Conflito", "Conflict"),
        Some("pending") => pick(locale, "Alterações pendentes", "Pending changes"),
        _ => pick(locale, "Falha na verificação", "Verification failed"),
    }
}

pub(super) fn delivery_tab(member: Member<'_>, is_pending_filter_active: bool) -> Option<Tab> {
    let Member::Task(task) = member else { return None };
    if is_pending_filter_active {
        return Some(if task.review.is_some() {
            Tab::Review
        } else if model::is_live(task) {
            Tab::Activity
        } else if task
            .change_set
            .as_ref()
            .is_some_and(|change| matches!(change.status.as_str(), "pending" | "conflict"))
        {
            Tab::Changes
        } else if task.outcome.is_none() && task.result.is_none() {
            Tab::Activity
        } else {
            Tab::Result
        });
    }
    let has_result = task.result.is_some() || task.outcome.is_some();
    (task.state == "completed" && has_result).then_some(Tab::Result)
}

pub(super) fn check_summary(member: Member<'_>, theme: &Theme) -> Option<Div> {
    let Member::Task(task) = member else { return None };
    let checks = &task.outcome.as_ref()?.checks;
    if checks.is_empty() {
        return None;
    }
    let passed = checks.iter().filter(|check| check.passed).count();
    let color = if passed == checks.len() { theme.success } else { theme.error };
    Some(mono_xs(theme).text_color(color).child(format!("{passed}/{}", checks.len())))
}

impl Inspector {
    pub(super) fn pending_button(&self, count: usize, locale: &str, cx: &mut Context<Self>) -> impl IntoElement {
        let (icon, variant, hint) = if self.pending_filter.is_some() {
            ("X", Variant::Secondary, pick(locale, "Mostrar todos os agentes", "Show all agents"))
        } else {
            ("Funnel", Variant::Ghost, pick(locale, "Pendências desta conversa", "Pending items in this conversation"))
        };
        let label = pick(locale, "Pendências", "Pending");
        button(
            ButtonSpec {
                id: "pending-filter",
                glyph: Some(icon),
                label: if count > 0 { format!("{label}  {count}") } else { label.to_owned() },
                variant,
                enabled: true,
            },
            cx.listener(|inspector, _, window, cx| inspector.toggle_pending_filter(window, cx)),
        )
        .tooltip(hint)
    }

    fn toggle_pending_filter(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.pending_filter.take().is_none() {
            self.pending_filter = Some(OtherSessions::Loading);
            let conversation = self.conversation.clone();
            parts::run(
                HostRequest { model: &self.model, name: "pendingSessions", input: Value::Null },
                window,
                cx,
                move |inspector, answer, _, cx| {
                    if inspector.conversation != conversation || !matches!(inspector.pending_filter, Some(OtherSessions::Loading))
                    {
                        return;
                    }
                    let sessions = answer.ok().and_then(|rows| serde_json::from_value(rows).ok());
                    inspector.pending_filter = Some(match sessions {
                        Some(sessions) => OtherSessions::Ready { sessions, is_open: false },
                        None => OtherSessions::Failed,
                    });
                    cx.notify();
                },
            );
        }
        cx.notify();
    }

    pub(super) fn other_sessions(
        &self,
        sessions: &OtherSessions,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let label = pick(locale, "Outras sessões", "Other sessions");
        match sessions {
            OtherSessions::Loading => {
                let loading = pick(locale, "Carregando…", "Loading…");
                text_xs(theme).text_color(theme.muted).child(format!("{label} · {loading}"))
            }
            OtherSessions::Failed => text_xs(theme).text_color(theme.warning).child(pick(
                locale,
                "Não foi possível consultar as outras sessões.",
                "Could not check the other sessions.",
            )),
            OtherSessions::Ready { sessions, .. } if sessions.is_empty() => div(),
            OtherSessions::Ready { sessions, is_open } => {
                let toggle = cx.listener(|inspector, _, _, cx| {
                    if let Some(OtherSessions::Ready { is_open, .. }) = &mut inspector.pending_filter {
                        *is_open = !*is_open;
                        cx.notify();
                    }
                });
                let header =
                    parts::disclosure(DisclosureLabel { id: "other-sessions", open: *is_open, title: label }, theme, toggle)
                        .child(mono_xs(theme).text_color(theme.subtle).child(sessions.len().to_string()));
                col().mt(px(8.)).child(header).when(*is_open, |section| {
                    section.children(
                        sessions
                            .iter()
                            .enumerate()
                            .map(|(index, session)| self.pending_session_row(index, session, theme)),
                    )
                })
            }
        }
    }

    fn pending_session_row(&self, index: usize, session: &SessionSummary, theme: &Theme) -> Stateful<Div> {
        let label = match &session.project {
            Some(project) => format!("{project} · {}", session.title),
            None => session.title.clone(),
        };
        let icon = if session.waiting == Some(true) { "MessageCircleQuestion" } else { "CircleAlert" };
        let hover = theme.hover;
        row()
            .id(("pending-session", index))
            .px(px(6.))
            .py(px(4.))
            .rounded(theme.radius_md)
            .child(kit::icon(icon, theme.icon.sm, theme.warning))
            .child(text_sm(theme).flex_1().min_w_0().truncate().child(label))
            .when(!session.held_elsewhere, |button| {
                let session_id = session.id.clone();
                let model = self.model.clone();
                button
                    .cursor_pointer()
                    .hover(move |style| style.bg(hover))
                    .child(kit::icon("ArrowUpRight", theme.icon.xs, theme.subtle))
                    .on_click(move |_, window, cx| {
                        parts::fire(&model, "sessionOpen", json!({"id":session_id}), WindowScope { window, cx })
                    })
            })
    }
}

#[cfg(test)]
mod tests {
    use super::{AgentRows, Member, Tab, delivery_tab, model, needs_attention, pending_reason};
    use crate::host::delegation::{Finding, Outcome, Review};
    use serde_json::{Value, json};

    fn task_in_state(task_id: &str, state: &str) -> model::Task {
        model::Task { id: task_id.into(), state: state.into(), ..Default::default() }
    }

    #[test]
    fn completed_deliveries_stay_in_finished_and_only_unresolved_changes_pass_the_filter() {
        let mut tasks = ["applied", "pending", "conflict"].map(|status| model::Task {
            result: Some("report".into()),
            change_set: Some(model::ChangeSet { status: status.into(), ..Default::default() }),
            outcome: Some(Outcome::default()),
            ..task_in_state(status, "completed")
        });
        let rows = AgentRows::collect_for_board(&Value::Null, &tasks, &[]);
        assert!(rows.active.is_empty());
        assert_eq!(rows.finished.len(), 3);
        assert_eq!(rows.pending, [&tasks[1], &tasks[2]]);
        assert_eq!(delivery_tab(Member::Task(&tasks[1]), false), Some(Tab::Result));
        assert_eq!(delivery_tab(Member::Task(&tasks[1]), true), Some(Tab::Changes));
        assert_eq!(pending_reason(&tasks[1], "pt"), "Alterações pendentes");
        assert_eq!(pending_reason(&tasks[2], "pt"), "Conflito");
        tasks[1].state = "running".into();
        assert!(!needs_attention(&tasks[1], &tasks));
    }

    #[test]
    fn filtering_keeps_live_agents_first_and_the_latest_finished_tasks_above_older_ones() {
        let mut tasks = ["failed", "waiting", "unknown"].map(|state| task_in_state(state, state));
        tasks[0].updated_at = "2026-01-01T12:00:00Z".into();
        tasks[2].updated_at = "2026-01-01T12:01:00Z".into();
        let natives = [model::NativeAgent { state: "completed".into(), ..Default::default() }];
        let rows = AgentRows::collect_for_board(&Value::Null, &tasks, &natives);
        assert_eq!(rows.finished.len(), 3);
        assert_eq!(rows.pending, [&tasks[1], &tasks[2], &tasks[0]]);
        assert_eq!(delivery_tab(Member::Native(&natives[0]), false), None);
    }

    #[test]
    fn counts_only_local_tasks_permissions_and_a_single_session_blocker() {
        let tasks = ["completed", "waiting", "failed", "unknown", "cancelled"].map(|state| task_in_state(state, state));
        let snapshot = json!({
            "goal": { "status": "blocked" },
            "sessionState": "failed",
            "permissions": [{}, {}]
        });
        let rows = AgentRows::collect_for_board(&snapshot, &tasks, &[]);
        assert_eq!(rows.pending, [&tasks[1], &tasks[2], &tasks[3]]);
        assert_eq!(rows.requests, 3);
        assert_eq!(rows.pending_count(), 6);
        assert_eq!(delivery_tab(Member::Task(&tasks[1]), true), Some(Tab::Activity));
        assert_eq!(AgentRows::collect_for_board(&snapshot, &[], &[]).pending_count(), 3);
        assert_eq!(AgentRows::collect_for_board(&Value::Null, &[], &[]).pending_count(), 0);
    }

    #[test]
    fn only_the_latest_unresolved_review_opens_in_the_pending_list() {
        let mut reviews = ["first", "second"].map(|name| model::Task {
            created_at: name.into(),
            review: Some(Review {
                review_target: "target".into(),
                findings: vec![Finding { state: "open".into(), ..Default::default() }],
                ..Default::default()
            }),
            ..task_in_state(name, "completed")
        });
        let rows = AgentRows::collect_for_board(&Value::Null, &reviews, &[]);
        assert_eq!(rows.pending, [&reviews[1]]);
        assert_eq!(delivery_tab(Member::Task(rows.pending[0]), true), Some(Tab::Review));
        assert_eq!(pending_reason(rows.pending[0], "pt"), "Revisão pendente");
        reviews[1].review.as_mut().unwrap().findings.clear();
        assert_eq!(AgentRows::collect_for_board(&Value::Null, &reviews, &[]).pending_count(), 0);
    }

    #[test]
    fn failed_checks_open_results_without_reviving_discarded_or_replaced_tasks() {
        let mut task = model::Task {
            outcome: Some(Outcome { verdict: "failure".into(), ..Default::default() }),
            ..task_in_state("checks", "completed")
        };
        assert!(needs_attention(&task, &[]));
        assert_eq!(delivery_tab(Member::Task(&task), false), Some(Tab::Result));
        task.change_set = Some(model::ChangeSet { status: "applied".into(), ..Default::default() });
        assert_eq!(delivery_tab(Member::Task(&task), true), Some(Tab::Result));
        assert_eq!(pending_reason(&task, "pt"), "Falha na verificação");
        task.discarded = true;
        assert!(!needs_attention(&task, &[]));
        task.discarded = false;
        task.escalated_to = Some("replacement".into());
        assert!(!needs_attention(&task, &[]));
    }
}
