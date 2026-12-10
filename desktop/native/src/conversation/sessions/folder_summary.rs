use super::*;

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct FolderSummary {
    count: Option<usize>,
    activity: Option<SessionState>,
}

impl FolderSummary {
    pub(super) fn from_current(sessions: &[ResolvedSession], has_session_list: bool) -> Self {
        let states = sessions
            .iter()
            .filter(|session| session.unseen || session.state != SessionState::Finished)
            .map(|session| session.state);
        Self {
            count: has_session_list.then_some(sessions.len()),
            activity: highest_priority_activity(states),
        }
    }

    pub(super) fn from_background(
        background: &[&BackgroundSession],
        cached: Option<&[SessionSummary]>,
    ) -> Self {
        let count = cached.map(|sessions| {
            sessions
                .iter()
                .filter(|session| session.archived != Some(true))
                .map(|session| &session.id)
                .chain(background.iter().map(|session| &session.id))
                .collect::<HashSet<_>>()
                .len()
        });
        let states = background.iter().map(|session| {
            if is_background_finished(session) {
                SessionState::Finished
            } else if is_background_waiting(session) {
                SessionState::Waiting
            } else {
                SessionState::Running
            }
        });
        Self {
            count,
            activity: highest_priority_activity(states),
        }
    }

    fn activity_label(&self, locale: &str) -> Option<&'static str> {
        match self.activity? {
            SessionState::Waiting => Some(pick(locale, "aguardando você", "waiting for you")),
            SessionState::Running => Some(pick(locale, "em execução", "running")),
            SessionState::Finished => Some(pick(locale, "concluída", "finished")),
            SessionState::Idle => None,
        }
    }

    pub(super) fn folder_label(&self, name: &str, is_expanded: bool, locale: &str) -> String {
        let mut label = name.to_owned();
        if !is_expanded {
            if let Some(count) = self.count.filter(|count| *count > 0) {
                label.push_str(&format!(" ({count})"));
            }
            if let Some(activity) = self.activity_label(locale) {
                label.push_str(&format!(" · {activity}"));
            }
        }
        label
    }

    pub(super) fn collapsed_details(&self, is_expanded: bool, theme: &Theme) -> Option<Div> {
        let count = self.count.filter(|count| *count > 0);
        if is_expanded || (count.is_none() && self.activity.is_none()) {
            return None;
        }
        let color = self.activity.map(|state| match state {
            SessionState::Waiting => theme.warning,
            SessionState::Finished => theme.success,
            _ => theme.info,
        });
        Some(
            div()
                .flex_shrink_0()
                .flex()
                .items_center()
                .gap(px(4.0))
                .when_some(color, |details, color| {
                    details.child(div().size(px(6.0)).rounded_full().bg(color))
                })
                .when_some(count, |details, count| {
                    details.child(
                        div()
                            .text_size(theme.text_xs.size)
                            .text_color(theme.subtle)
                            .child(count.to_string()),
                    )
                }),
        )
    }
}

fn highest_priority_activity(states: impl Iterator<Item = SessionState>) -> Option<SessionState> {
    states
        .filter(|state| *state != SessionState::Idle)
        .max_by_key(|state| match state {
            SessionState::Waiting => 3,
            SessionState::Running => 2,
            SessionState::Finished => 1,
            SessionState::Idle => 0,
        })
}
