use super::*;
use crate::screens::orchestrator::parts::{Variant, button, text_xs};

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Filter {
    Deliveries,
    Pending,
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
            && task
                .change_set
                .as_ref()
                .is_some_and(|change| matches!(change.status.as_str(), "conflict" | "pending")))
        || task
            .outcome
            .as_ref()
            .is_some_and(|outcome| outcome.verdict == "failure")
}

fn is_delivery(task: &model::Task) -> bool {
    !task.discarded
        && task.review.is_none()
        && task.state == "completed"
        && (task.result.as_deref().is_some_and(|result| !result.is_empty())
            || task.change_set.is_some()
            || task.outcome.is_some())
}

impl Inspector {
    pub(super) fn delivery_center(
        &self,
        tasks: &[model::Task],
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let snapshot = &self.model.read(cx).store.snapshot;
        let has_blocker = snapshot["goal"]["status"] == "blocked" || snapshot["sessionState"] == "failed";
        let approvals = snapshot["permissions"].as_array().map_or(0, Vec::len);
        let other_count = self.pending_sessions.len();
        let requests = approvals + usize::from(has_blocker);
        let deliveries = tasks.iter().rev().filter(|task| is_delivery(task)).collect::<Vec<_>>();
        let pending = tasks
            .iter()
            .rev()
            .filter(|task| needs_attention(task, tasks))
            .collect::<Vec<_>>();
        let controls = [
            (
                Filter::Deliveries,
                "ListChecks",
                pick(locale, "Entregas", "Deliveries"),
                deliveries.len(),
            ),
            (
                Filter::Pending,
                "CircleAlert",
                pick(locale, "Pendências", "Pending"),
                pending.len() + requests + other_count,
            ),
        ];
        let mut center = col().gap(px(6.)).pb(px(10.)).child(
            row()
                .flex_wrap()
                .gap(px(4.))
                .children(
                    controls
                        .into_iter()
                        .enumerate()
                        .map(|(index, (filter, icon, label, count))| {
                            let selected = self.delivery_filter == Some(filter);
                            let variant = if selected { Variant::Secondary } else { Variant::Ghost };
                            button(
                                ("delivery-filter", index),
                                Some(icon),
                                format!("{label}  {count}"),
                                variant,
                                true,
                                cx.listener(move |inspector, _, window, cx| {
                                    if !selected && filter == Filter::Pending {
                                        let conversation = inspector.conversation.clone();
                                        parts::run(
                                            &inspector.model,
                                            "pendingSessions",
                                            Value::Null,
                                            window,
                                            cx,
                                            move |inspector, answer, _, cx| {
                                                if inspector.conversation != conversation {
                                                    return;
                                                }
                                                let sessions =
                                                    answer.ok().and_then(|rows| serde_json::from_value(rows).ok());
                                                inspector.pending_sessions_failed = sessions.is_none();
                                                inspector.pending_sessions = sessions.unwrap_or_default();
                                                cx.notify();
                                            },
                                        );
                                    }
                                    inspector.delivery_filter = (!selected).then_some(filter);
                                    cx.notify();
                                }),
                            )
                            .tooltip(label)
                        }),
                ),
        );
        let selected = match self.delivery_filter {
            None => return center,
            Some(Filter::Deliveries) => deliveries,
            Some(Filter::Pending) => pending,
        };
        let show_requests = self.delivery_filter == Some(Filter::Pending);
        if show_requests && requests > 0 {
            let label = pick(locale, "Precisa de você", "Needs you");
            center = center.child(
                row()
                    .child(kit::icon("CircleAlert", theme.icon.sm, theme.warning))
                    .child(text_sm(theme).child(format!("{label} · {requests}"))),
            );
        }
        if show_requests && other_count > 0 {
            center = center.child(parts::section_header(
                pick(locale, "Outras sessões", "Other sessions"),
                None,
                theme,
            ));
            for (index, session) in self.pending_sessions.iter().enumerate() {
                let id = session.id.clone();
                let label = format!("{} · {}", session.project.as_deref().unwrap_or_default(), session.title);
                let model = self.model.clone();
                let icon = if session.waiting == Some(true) {
                    "MessageCircleQuestion"
                } else {
                    "CircleAlert"
                };
                let hover = theme.hover;
                center = center.child(
                    row()
                        .id(("pending-session", index))
                        .px(px(6.))
                        .py(px(4.))
                        .rounded(theme.radius_md)
                        .child(kit::icon(icon, theme.icon.sm, theme.warning))
                        .child(text_sm(theme).flex_1().min_w_0().truncate().child(label))
                        .when(!session.held_elsewhere, |button| {
                            button
                                .cursor_pointer()
                                .hover(move |style| style.bg(hover))
                                .child(kit::icon("ArrowUpRight", theme.icon.xs, theme.subtle))
                                .on_click(move |_, window, cx| {
                                    parts::fire(&model, "sessionOpen", json!({"id":id}), window, cx)
                                })
                        }),
                );
            }
        }
        if show_requests && self.pending_sessions_failed {
            let failure =
                pick(locale, "Não foi possível consultar as outras sessões.", "Could not check the other sessions.");
            center = center.child(text_xs(theme).text_color(theme.warning).child(failure));
        } else if selected.is_empty() && (!show_requests || requests + other_count == 0) {
            let label = if show_requests {
                pick(locale, "Tudo em dia", "All caught up")
            } else {
                pick(locale, "Nenhuma entrega concluída", "No completed deliveries")
            };
            center = center.child(
                col()
                    .items_center()
                    .child(parts::hinted("nothing-pending", label).child(art::spot(Art::Delegates, true, theme)))
                    .child(text_xs(theme).text_color(theme.muted).child(label)),
            );
        }
        center.children(
            selected
                .into_iter()
                .enumerate()
                .map(|(index, task)| self.delivery_row(index, task, locale, theme, cx)),
        )
    }

    fn delivery_row(
        &self,
        index: usize,
        task: &model::Task,
        locale: &str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Stateful<Div> {
        let id = task.id.clone();
        let label = task
            .name
            .clone()
            .unwrap_or_else(|| task.prompt.lines().next().unwrap_or_default().to_owned());
        let tab = if task.review.is_some() {
            Tab::Review
        } else if !model::terminal(&task.state) {
            Tab::Activity
        } else if task.change_set.is_some() && self.delivery_filter == Some(Filter::Pending) {
            Tab::Changes
        } else {
            Tab::Result
        };
        let hover = theme.hover;
        let checks = task.outcome.as_ref().map(|outcome| &outcome.checks);
        row()
            .id(("delivery", index))
            .rounded(theme.radius_md)
            .px(px(8.))
            .py(px(5.))
            .cursor_pointer()
            .hover(move |style| style.bg(hover))
            .on_click(cx.listener(move |inspector, _, _, cx| inspector.open_task(id.clone(), Some(tab), cx)))
            .child(parts::state_icon(("delivery-state", index), &task.state, locale, theme))
            .child(text_sm(theme).flex_1().min_w_0().truncate().child(label))
            .children(checks.filter(|checks| !checks.is_empty()).map(|checks| {
                let passed = checks.iter().filter(|check| check.passed).count();
                mono_xs(theme)
                    .text_color(if passed == checks.len() {
                        theme.success
                    } else {
                        theme.error
                    })
                    .child(format!("{passed}/{}", checks.len()))
            }))
            .children(task.change_set.as_ref().map(|change| {
                let (icon, tone, label) = parts::change_style(&change.status, locale);
                parts::hint_icon(
                    ("delivery-status", index),
                    icon,
                    theme.icon.sm,
                    parts::tone(tone, theme),
                    label,
                )
            }))
            .child(kit::icon("ChevronRight", theme.icon.xs, theme.subtle))
    }
}

#[cfg(test)]
mod tests {
    use super::{is_delivery, model, needs_attention};

    #[test]
    fn flags_unsettled_results_and_preserves_finished_deliveries() {
        let mut task = model::Task {
            state: "unknown".into(),
            ..Default::default()
        };
        assert!(needs_attention(&task, &[]));
        task.state = "completed".into();
        task.change_set = Some(model::ChangeSet {
            status: "pending".into(),
            ..Default::default()
        });
        assert!(needs_attention(&task, &[]));
        task.state = "running".into();
        assert!(!needs_attention(&task, &[]));
        task.state = "completed".into();
        task.change_set.as_mut().unwrap().status = "applied".into();
        assert!(!needs_attention(&task, &[]));
        assert!(is_delivery(&task));
    }
}
