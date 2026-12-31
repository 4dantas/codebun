use crate::screens::orchestrator::parts::{ButtonSpec, DisclosureLabel, HintIcon, TintedIcon};
use gpui_kit::component::spinner::Spinner;
use gpui_kit::component::Sizable as _;
use gpui_kit::prelude::FluentBuilder as _;
use gpui_kit::*;

use super::{BoardContent, Inspector};
use super::avatar::AvatarPalette;
use super::deliveries::{self, AgentRows};
use crate::conversation::chat::blocks::{ToolKind, parse_step, step_status};
use crate::design::i18n::pick;
use crate::design::kit;
use crate::screens::orchestrator::model::{self, AgentView, Guide, Member, Role, Tone};
use crate::screens::orchestrator::parts::{self, col, mono_xs, row, text_sm, text_xs};
use crate::design::theme::Theme;

const BRANCH_OFFSET_FROM_TOP: f32 = 29.;

struct CardContext<'a> {
    palette: &'a AvatarPalette,
    now: i64,
    locale: &'a str,
    theme: &'a Theme,
}

struct FinishedAgents<'a> {
    members: &'a [Member<'a>],
    first_index: usize,
    snapshot: &'a serde_json::Value,
}

fn state_text(agent: &AgentView, locale: &str) -> &'static str {
    if agent.role == Role::Native {
        return match agent.state.as_str() {
            "running" => pick(locale, "trabalhando", "working"),
            "completed" => pick(locale, "concluído", "done"),
            "failed" => pick(locale, "falhou", "failed"),
            _ => pick(locale, "cancelado", "cancelled"),
        };
    }
    let (_, portuguese, english) = model::state_style(&agent.state);
    pick(locale, portuguese, english)
}

fn state_mark(agent: &AgentView, locale: &str, theme: &Theme) -> Stateful<Div> {
    let id = SharedString::from(format!("state-{}", agent.id));
    if agent.role == Role::Principal {
        let status = match agent.state.as_str() {
            "completed" => Some((pick(locale, "Concluído", "Completed"), Tone::Success)),
            "finished" => Some((pick(locale, "Encerrado", "Finished"), Tone::Neutral)),
            _ => None,
        };
        if let Some((label, tone)) = status {
            return parts::hinted(id, label).child(parts::badge(label, tone, theme));
        }
    }
    let (tone, _, _) = model::state_style(&agent.state);
    let color = parts::tone(tone, theme);
    let text = state_text(agent, locale);
    match agent.state.as_str() {
        "starting" | "cancelling" => parts::hinted(id, text).child(Spinner::new().xsmall().color(color)),
        "idle" | "running" => parts::hinted(id, text).w(theme.icon.sm).justify_center().child(parts::dot(color)),
        state => parts::hint_icon(HintIcon { id, glyph: parts::state_glyph(state), size: theme.icon.sm, color, label: text }),
    }
}

fn current_step_line(agent: &AgentView, locale: &str, theme: &Theme) -> Option<Div> {
    let step = agent.step.as_ref()?;
    let current_step = parse_step(
        &serde_json::json!({"title": step.title, "state": step.state, "kind": step.kind, "target": step.target})
            .to_string(),
    );
    let glyph = current_step.kind.map(|kind| match kind {
        ToolKind::Read => "FileText",
        ToolKind::Search => "Search",
        ToolKind::List => "FolderTree",
        ToolKind::Run => "SquareTerminal",
        ToolKind::Edit => "Pencil",
        ToolKind::Write => "FilePlus",
        ToolKind::Web => "Globe",
        ToolKind::Delegate => "Bot",
        ToolKind::Other => "Wrench",
    });
    let label = crate::conversation::chat::step_label(&current_step, step_status(&current_step.state), locale);
    Some(
        text_xs(theme)
            .flex()
            .items_center()
            .gap(px(6.))
            .min_w_0()
            .font_family(theme.mono.clone())
            .text_color(theme.muted)
            .children(glyph.map(|glyph| kit::icon(glyph, theme.icon.xs, theme.subtle)))
            .child(div().min_w_0().truncate().child(label)),
    )
}

fn changes_hint(agent: &str, status: &str, locale: &str, theme: &Theme) -> Stateful<Div> {
    let has_conflict = status == "conflict";
    let color = if has_conflict { theme.error } else { theme.info };
    let text = match has_conflict {
        true => pick(locale, "conflito", "conflict"),
        false => pick(locale, "alterações para revisar", "changes to review"),
    };
    parts::hint_icon(HintIcon {
        id: SharedString::from(format!("changes-{agent}")),
        glyph: "GitCompareArrows",
        size: theme.icon.xs,
        color,
        label: text,
    })
}

fn time_label(agent: &AgentView, now: i64, theme: &Theme) -> Option<Div> {
    match (agent.since, agent.took) {
        (Some(since), _) => Some(mono_xs(theme).text_color(theme.muted).child(model::duration(now - since))),
        (None, Some(took)) => Some(mono_xs(theme).text_color(theme.subtle).child(model::duration(took))),
        _ => None,
    }
}

fn delivery_status(member: Member<'_>, agent: &AgentView, context: &CardContext<'_>) -> Option<AnyElement> {
    let CardContext { locale, theme, .. } = *context;
    if let Member::Task(task) = member
        && let Some(change) = &task.change_set
        && model::terminal(&task.state)
        && (agent.error.is_none() || agent.changes.is_some())
    {
        let (icon, tone, label) = parts::change_style(&change.status, locale);
        let key = SharedString::from(format!("changes-{}", agent.id));
        return Some(
            parts::hint_icon(HintIcon { id: key, glyph: icon, size: theme.icon.xs, color: parts::tone(tone, theme), label })
                .into_any_element(),
        );
    }
    agent.error.as_ref().map(|error| {
        mono_xs(theme)
            .max_w(relative(0.4))
            .truncate()
            .text_color(theme.error)
            .child(error.lines().next().unwrap_or_default().to_owned())
            .into_any_element()
    })
}

fn compact_card(
    member: Member<'_>,
    agent: &AgentView,
    reason: Option<&'static str>,
    context: &CardContext<'_>,
) -> Div {
    let CardContext { palette, now, locale, theme } = *context;
    let mark = match reason {
        Some(label) if agent.state == "completed" => {
            let key = SharedString::from(format!("pending-{}", agent.id));
            parts::hint_icon(HintIcon { id: key, glyph: "CircleAlert", size: theme.icon.sm, color: theme.warning, label })
        }
        _ => state_mark(agent, locale, theme),
    };
    row()
        .min_h(theme.control.lg)
        .w_full()
        .min_w_0()
        .gap(px(6.))
        .px(px(6.))
        .py(px(4.))
        .child(mark)
        .child(palette.avatar(&agent.id, &agent.state).render(20., &agent.engine, theme).m(px(2.)))
        .child(
            col()
                .flex_1()
                .min_w_0()
                .child(div().truncate().font_weight(FontWeight::MEDIUM).child(agent.label()))
                .when(reason.is_some() || !agent.title.is_empty(), |this| {
                    let title = match reason {
                        Some(label) if !agent.title.is_empty() => format!("{label} · {}", agent.title),
                        Some(label) => label.to_owned(),
                        None => agent.title.clone(),
                    };
                    this.child(text_xs(theme).truncate().text_color(theme.muted).child(title))
                }),
        )
        .children(theme.agents.account_tag(&agent.engine).map(|tag| parts::badge(tag, Tone::Info, theme)))
        .children(deliveries::check_summary(member, theme))
        .when(reason.is_none(), |card| card.children(delivery_status(member, agent, context)))
        .children(time_label(agent, now, theme))
        .child(kit::icon("ChevronRight", theme.icon.xs, theme.subtle))
}

fn agent_screen(
    preview: Entity<super::detail::live::LiveView>,
    is_live: bool,
    locale: &str,
    theme: &Theme,
) -> Div {
    div().relative().w_full().mt(px(4.)).child(preview).when(is_live, |screen| {
        screen.child(
            div()
                .absolute()
                .top(px(8.))
                .left(px(8.))
                .rounded(theme.radius_pill)
                .bg(theme.surface)
                .child(parts::badge(pick(locale, "Ao vivo", "Live"), Tone::Info, theme)),
        )
    })
}

fn agent_card(agent: &AgentView, context: &CardContext<'_>) -> Div {
    let CardContext { locale, theme, .. } = *context;
    let border_color = match agent.state.as_str() {
        "waiting" => theme.warning.opacity(0.4),
        "failed" => theme.error.opacity(0.25),
        _ => theme.line_subtle,
    };
    col()
        .w_full()
        .gap(px(4.))
        .p(px(12.))
        .rounded(theme.radius_xl)
        .border_1()
        .border_color(border_color)
        .bg(theme.raised)
        .child(agent_card_header(agent, context))
        .when(!agent.title.is_empty(), |card| card.child(div().line_clamp(2).child(agent.title.clone())))
        .children(current_step_line(agent, locale, theme))
        .children(agent.error.as_ref().map(|error| {
            text_sm(theme).line_clamp(2).text_color(theme.error).child(error.clone())
        }))
        .when(agent.tokens > 0 || agent.editing || agent.changes.is_some(), |card| {
            card.child(agent_activity_details(agent, locale, theme))
        })
}

fn agent_card_header(agent: &AgentView, context: &CardContext<'_>) -> Div {
    let CardContext { palette, now, locale, theme } = *context;
    let identity_mark = match agent.role {
        Role::Principal if agent.engine.is_empty() => kit::icon("Bot", theme.icon.sm, theme.subtle).into_any_element(),
        Role::Principal => crate::design::art::engine_mark(&agent.engine, f32::from(theme.icon.sm), theme),
        _ => palette.avatar(&agent.id, &agent.state).render(24., &agent.engine, theme).m(px(2.)).into_any_element(),
    };
    row()
        .flex_wrap()
        .gap(px(6.))
        .child(identity_mark)
        .child(div().flex_1().min_w_0().font_weight(FontWeight::MEDIUM).child(agent.label()))
        .children(theme.agents.account_tag(&agent.engine).map(|tag| parts::badge(tag, Tone::Info, theme)))
        .when(agent.role == Role::Native, |this| {
            this.child(parts::badge(pick(locale, "nativo", "native"), Tone::Neutral, theme))
        })
        .child(state_mark(agent, locale, theme))
        .children(time_label(agent, now, theme))
        .when(agent.role != Role::Principal, |header| header.child(kit::icon("ChevronRight", theme.icon.xs, theme.subtle)))
}

fn agent_activity_details(agent: &AgentView, locale: &str, theme: &Theme) -> Div {
    row()
        .font_family(theme.mono.clone())
        .text_size(theme.text_xs.size).line_height(theme.text_xs.line)
        .text_color(theme.subtle)
        .when(agent.tokens > 0, |activity| {
            activity.child(format!("{} tok", crate::design::format::compact_through_millions(agent.tokens, locale)))
        })
        .children(agent.cost_usd.filter(|cost| *cost > 0.).map(|cost| crate::design::format::usd_without_grouping(cost, locale)))
        .when(agent.editing, |activity| {
            let editing_hint_id = SharedString::from(format!("editing-{}", agent.id));
            activity.child(parts::hint_icon(HintIcon {
                id: editing_hint_id,
                glyph: "Pencil",
                size: theme.icon.xs,
                color: theme.subtle,
                label: pick(locale, "Editando arquivos", "Editing files"),
            }))
        })
        .child(div().flex_1())
        .children(agent.changes.as_ref().map(|status| changes_hint(&agent.id, status, locale, theme)))
}

fn principal_view(snapshot: &serde_json::Value) -> AgentView {
    let main_session = &snapshot["principal"];
    let read_session_text = |key: &str| {
        main_session[key].as_str().filter(|text| !text.is_empty()).map(str::to_owned)
    };
    let is_busy = main_session["busy"] == true;
    let state = main_session["state"].as_str().unwrap_or_default();
    let state = match snapshot["sessionState"].as_str() {
        Some("idle" | "finished") if !is_busy && state == "idle" && snapshot["goal"]["status"] == "complete" => "completed",
        Some("finished") if !is_busy && state == "idle" => "finished",
        _ => state,
    };
    let session_id = read_session_text("id").unwrap_or_default();
    let session_usage = model::usage_of(snapshot, &session_id);
    AgentView {
        role: Role::Principal,
        id: session_id.clone(),
        name: read_session_text("machineName").map(|machine| format!("Principal · {machine}")).unwrap_or_else(|| "Principal".into()),
        engine: read_session_text("engine").unwrap_or_default(),
        model: read_session_text("model"),
        effort: read_session_text("effort"),
        state: state.into(),
        step: model::step_of(snapshot, &session_id).filter(|_| is_busy),
        since: main_session["startedAt"].as_i64().filter(|_| is_busy),
        tokens: model::tokens(session_usage),
        cost_usd: session_usage.and_then(|usage| usage.cost_usd),
        ..AgentView::default()
    }
}

fn member_view(member: &Member, snapshot: &serde_json::Value) -> AgentView {
    match member {
        Member::Task(task) => model::task_agent(task, model::step_of(snapshot, &task.id), model::usage_of(snapshot, &task.id)),
        Member::Native(agent) => model::native_agent(agent),
    }
}

fn guide_rail(guides: &[Guide], is_active: bool, theme: &Theme) -> Div {
    div().flex().flex_shrink_0().children(guides.iter().map(|&guide| {
        let rail_color = theme.line_strong;
        let has_branch = matches!(guide, Guide::Tee | Guide::Elbow);
        div()
            .relative()
            .w(px(16.))
            .h_full()
            .when(guide != Guide::Blank, |this| {
                let line = div().absolute().top_0().left(px(8.)).w(px(1.)).bg(rail_color);
                this.child(match guide {
                    Guide::Elbow => line.h(px(BRANCH_OFFSET_FROM_TOP)),
                    _ => line.bottom_0(),
                })
            })
            .when(has_branch, |this| {
                this.child(
                    div()
                        .absolute()
                        .top(px(BRANCH_OFFSET_FROM_TOP))
                        .left(px(8.))
                        .w(px(8.))
                        .h(px(1.))
                        .bg(if is_active { theme.accent } else { rail_color }),
                )
            })
    }))
}

impl Inspector {
    pub(super) fn agent_section(
        &self,
        content: &BoardContent,
        locale: &'static str,
        theme: &Theme,
        cx: &mut Context<Self>,
    ) -> Div {
        let rows = AgentRows::collect_for_board(&content.snapshot, &content.tasks, &content.natives);
        let can_monitor = content.snapshot["principal"]["liveDesktop"] == true
            || content.tasks.iter().any(|task| task.live_browser);
        let header = row()
            .flex_wrap()
            .justify_between()
            .child(parts::section_header(pick(locale, "Agentes", "Agents"), None, theme))
            .when(can_monitor && self.pending_filter.is_none(), |header| header.child(self.monitor_toggle(locale, cx)))
            .child(self.pending_button(rows.pending_count(), locale, cx));
        let context = CardContext { palette: &self.palette, now: content.now, locale, theme };
        let screens = self.screen_rows(&content.snapshot, locale, theme);
        let agents = if let Some(sessions) = &self.pending_filter {
            self.pending_agents(&rows, &content.snapshot, &context, cx)
                .child(self.other_sessions(sessions, locale, theme, cx))
        } else if content.is_idle() && screens.is_empty() {
            self.nothing_running(locale, theme)
        } else {
            self.agent_board(&rows, &content.snapshot, &context, cx)
        };
        col().gap(px(6.)).child(header).children(screens).child(agents)
    }

    fn pending_agents(
        &self,
        rows: &AgentRows<'_>,
        snapshot: &serde_json::Value,
        context: &CardContext<'_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let CardContext { locale, theme, .. } = *context;
        let mut board = col().gap(px(4.));
        if rows.pending_count() == 0 {
            let label = pick(locale, "Nenhuma pendência nesta conversa", "No pending items in this conversation");
            return board.child(text_sm(theme).px(px(4.)).py(px(8.)).text_color(theme.muted).child(label));
        }
        if rows.requests > 0 {
            let label = pick(locale, "Precisa de você", "Needs you");
            board = board.child(row().gap(px(6.)).px(px(4.))
                .child(kit::icon("CircleAlert", theme.icon.sm, theme.warning))
                .child(text_sm(theme).child(format!("{label} · {}", rows.requests))));
        }
        for (index, task) in rows.pending.iter().enumerate() {
            let member = Member::Task(task);
            let agent = member_view(&member, snapshot);
            let reason = deliveries::pending_reason(task, locale);
            let body = compact_card(member, &agent, Some(reason), context);
            let card = self.member_card(member, index, body, cx);
            board = board.child(row().child(div().flex_1().min_w_0().child(card))
                .children(self.answer_button(&agent, index, locale, theme)));
        }
        board
    }

    fn agent_board(
        &self,
        rows: &AgentRows<'_>,
        snapshot: &serde_json::Value,
        context: &CardContext<'_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let CardContext { locale, theme, .. } = *context;
        let principal = principal_view(snapshot);
        let screen = snapshot["principal"]["id"].as_str().and_then(|actor| self.previews.get(actor));
        let lead_is_live = snapshot["principal"]["liveDesktop"] == true;
        let lead = agent_card(&principal, context).when_some(screen, |card, preview| {
            card.child(agent_screen(preview.clone(), lead_is_live, locale, theme))
        });
        let mut board = col().child(lead).children(self.answer_button(&principal, 0, locale, theme));
        let mut index = 1;
        for (guides, member) in &rows.active {
            let agent = member_view(member, snapshot);
            let is_active = matches!(member.state(), "running" | "starting");
            let is_live = matches!(member, Member::Task(task) if task.live_browser);
            let preview = agent.task_id.as_ref().and_then(|task_id| self.previews.get(task_id));
            let body = agent_card(&agent, context).when_some(preview, |card, preview| {
                card.child(agent_screen(preview.clone(), is_live, locale, theme))
            });
            let body = match member {
                Member::Task(task) if task.machine_name.is_some() => body.child(
                    row()
                        .text_color(theme.muted)
                        .child(parts::hint_icon(HintIcon {
                            id: ("agent-machine", index),
                            glyph: "Server",
                            size: theme.icon.xs,
                            color: theme.subtle,
                            label: pick(locale, "Destino", "Target"),
                        }))
                        .child(text_xs(theme).truncate().child(task.machine_name.clone().unwrap_or_default())),
                ),
                _ => body,
            };
            board = board.child(
                div().flex().items_stretch().child(guide_rail(guides, is_active, theme)).child(
                    col()
                        .flex_1()
                        .min_w_0()
                        .pt(px(8.))
                        .child(self.member_card(*member, index, body, cx))
                        .children(self.answer_button(&agent, index, locale, theme)),
                ),
            );
            index += 1;
        }
        if !rows.finished.is_empty() {
            let finished = FinishedAgents { members: &rows.finished, first_index: index, snapshot };
            board = board.child(self.finished_fold(finished, context, cx));
        }
        board
    }

    fn answer_button(&self, agent: &AgentView, index: usize, locale: &str, theme: &Theme) -> Option<Div> {
        (agent.state == "waiting" && agent.role != Role::Native).then(|| {
            let model = self.model.clone();
            let label = pick(locale, "Responder", "Answer");
            let answer = move |_: &ClickEvent, _: &mut Window, cx: &mut App| {
                model.update(cx, |model, cx| model.navigate("agent", cx));
            };
            if self.pending_filter.is_some() {
                return div().child(parts::button(
                    ButtonSpec { id: ("answer", index), glyph: None, label, variant: parts::Variant::Secondary, enabled: true },
                    answer,
                ));
            }
            div().flex().pt(px(4.)).child(
                parts::tinted_icon_button(
                    TintedIcon { id: ("answer", index), glyph: "MessageCircleQuestion", label, color: theme.accent },
                    theme,
                )
                .on_click(answer),
            )
        })
    }

    fn member_card(&self, member: Member<'_>, index: usize, card: Div, cx: &mut Context<Self>) -> impl IntoElement {
        let hover = Theme::global(cx).hover;
        let radius = Theme::global(cx).radius_xl;
        let key = super::selection::selection_key(member);
        let tab = deliveries::delivery_tab(member, self.pending_filter.is_some());
        div()
            .id(("agent", index))
            .w_full()
            .rounded(radius)
            .cursor_pointer()
            .hover(move |style| style.bg(hover))
            .on_click(cx.listener(move |inspector, _, _, cx| inspector.open_task(key.clone(), tab, cx)))
            .child(card)
    }

    fn finished_fold(
        &self,
        finished: FinishedAgents<'_>,
        context: &CardContext<'_>,
        cx: &mut Context<Self>,
    ) -> Div {
        let CardContext { locale, theme, .. } = *context;
        let mut index = finished.first_index;
        let is_open = self.finished_open;
        let mut fold = col().mt(px(8.)).child(
            row()
                .gap(px(6.))
                .child(parts::disclosure(
                    DisclosureLabel { id: "finished", open: is_open, title: pick(locale, "Encerrados", "Finished") },
                    theme,
                    cx.listener(|this, _, _, cx| {
                        this.finished_open = !this.finished_open;
                        cx.notify();
                    }),
                ))
                .child(mono_xs(theme).text_color(theme.subtle).child(finished.members.len().to_string())),
        );
        for member in finished.members.iter().filter(|_| is_open) {
            let agent = member_view(member, finished.snapshot);
            let body = compact_card(*member, &agent, None, context);
            fold = fold.child(self.member_card(*member, index, body, cx));
            index += 1;
        }
        fold
    }
}

#[cfg(test)]
mod tests {
    use super::{parts, principal_view};
    use serde_json::json;

    #[test]
    fn finished_session_shows_completion_only_after_the_final_reply() {
        let mut snapshot = json!({
            "goal": {"status": "complete"},
            "sessionState": "running",
            "principal": {"id":"main", "state":"running", "busy":true, "startedAt":10},
            "activity": {"main":{"title":"Test","state":"running"}}
        });
        assert_eq!(principal_view(&snapshot).state, "running");
        snapshot["principal"]["state"] = json!("idle");
        assert_ne!(principal_view(&snapshot).state, "completed");
        snapshot["principal"]["busy"] = json!(false);
        assert_ne!(principal_view(&snapshot).state, "completed");
        snapshot["sessionState"] = json!("idle");
        let finished = principal_view(&snapshot);
        assert_eq!(finished.state, "completed");
        assert!(finished.since.is_none() && finished.step.is_none());
        snapshot["sessionState"] = json!("failed");
        assert_ne!(principal_view(&snapshot).state, "completed");
        snapshot["sessionState"] = json!("finished");
        assert_eq!(principal_view(&snapshot).state, "completed");
        snapshot["goal"] = json!(null);
        assert_eq!(principal_view(&snapshot).state, "finished");
        snapshot["goal"] = json!({"status":"blocked"});
        assert_eq!(principal_view(&snapshot).state, "finished");
    }

    #[test]
    fn finished_session_distinguishes_changes_for_review_from_queued_work() {
        let (icon, _, label) = parts::change_style("pending", "pt");
        assert_ne!(icon, parts::state_glyph("queued"));
        assert_eq!(label, "alterações para revisar");
    }
}
