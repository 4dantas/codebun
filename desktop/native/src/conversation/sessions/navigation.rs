use super::*;

const NUMBER_BADGES_DELAY: Duration = Duration::from_millis(200);
pub const JUMP_SHORTCUT_COUNT: usize = 9;

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum SessionStep {
    Jump(usize),
    Previous,
    Next,
}

#[derive(Clone, Debug, PartialEq)]
pub(super) struct NavigableSession {
    pub(super) id: String,
    pub(super) is_current: bool,
    pub(super) is_held: bool,
}

#[derive(Default)]
pub(super) struct SessionNavigation {
    pub(super) are_numbers_shown: bool,
    reveal_timer: Option<Task<()>>,
}

pub(super) fn navigable_sessions(rows: &[VirtualRow]) -> Vec<NavigableSession> {
    rows.iter()
        .filter_map(|row| match row {
            VirtualRow::SessionRow { session, .. } => Some(NavigableSession {
                id: session.id.clone(),
                is_current: session.current,
                is_held: session.is_held_locked(),
            }),
            _ => None,
        })
        .collect()
}

pub(super) fn session_to_open(sessions: &[NavigableSession], step: SessionStep) -> Option<String> {
    match step {
        SessionStep::Jump(number) => {
            let target = sessions.get(number.checked_sub(1)?).filter(|session| !session.is_current && !session.is_held)?;
            Some(target.id.clone())
        }
        SessionStep::Previous => neighbour_to_open(sessions, -1),
        SessionStep::Next => neighbour_to_open(sessions, 1),
    }
}

fn neighbour_to_open(sessions: &[NavigableSession], direction: isize) -> Option<String> {
    let count = sessions.len() as isize;
    let current = sessions.iter().position(|session| session.is_current).map(|index| index as isize);
    let first_candidate = match current {
        Some(index) => index + direction,
        None if direction > 0 => 0,
        None => count - 1,
    };
    (0..count)
        .map(|offset| sessions[(first_candidate + offset * direction).rem_euclid(count) as usize].clone())
        .find(|session| !session.is_current && !session.is_held)
        .map(|session| session.id)
}

impl SessionsView {
    pub fn step_session(&mut self, step: SessionStep, window: &mut Window, cx: &mut Context<Self>) {
        let sessions = navigable_sessions(&self.rows);
        if let Some(id) = session_to_open(&sessions, step) {
            self.run_act("sessionOpen", json!({ "id": id }), window, cx);
        }
    }

    pub fn follow_control_key(&mut self, is_held: bool, cx: &mut Context<Self>) {
        if !is_held {
            let were_shown = std::mem::take(&mut self.navigation.are_numbers_shown);
            self.navigation.reveal_timer = None;
            if were_shown {
                cx.notify();
            }
            return;
        }
        if self.navigation.are_numbers_shown || self.navigation.reveal_timer.is_some() {
            return;
        }
        self.navigation.reveal_timer = Some(cx.spawn(async move |this, cx| {
            cx.background_executor().timer(NUMBER_BADGES_DELAY).await;
            let _ = this.update(cx, |this, cx| {
                this.navigation.reveal_timer = None;
                this.navigation.are_numbers_shown = true;
                cx.notify();
            });
        }));
    }

    pub(super) fn forget_released_control(&mut self, window: &Window) {
        if self.navigation.are_numbers_shown && !window.modifiers().control {
            self.navigation.are_numbers_shown = false;
        }
    }

    pub(super) fn jump_number(&self, row_key: &SharedString) -> Option<usize> {
        self.rows
            .iter()
            .filter(|row| matches!(row, VirtualRow::SessionRow { .. }))
            .take(JUMP_SHORTCUT_COUNT)
            .position(|row| matches!(row, VirtualRow::SessionRow { row_key: key, .. } if key == row_key))
            .map(|index| index + 1)
    }

    pub(super) fn jump_number_badge(&self, row_key: &SharedString, theme: &Theme) -> Option<Div> {
        let number = self.jump_number(row_key).filter(|_| self.navigation.are_numbers_shown)?;
        Some(
            div()
                .absolute()
                .right_0()
                .top_0()
                .bottom_0()
                .flex()
                .items_center()
                .child(crate::design::key_badge::keys(&number.to_string(), theme)),
        )
    }
}

pub fn jump_shortcut_label(number: usize) -> SharedString {
    format!("Ctrl {number}").into()
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::prelude::rust_2024::test;

    fn session(id: &str, is_current: bool, is_held: bool) -> NavigableSession {
        NavigableSession { id: id.to_owned(), is_current, is_held }
    }

    fn ids(count: usize, current: Option<usize>) -> Vec<NavigableSession> {
        (0..count).map(|index| session(&format!("s{index}"), current == Some(index), false)).collect()
    }

    #[test]
    fn jump_opens_the_nth_session_in_the_displayed_order() {
        let sessions = ids(12, Some(0));
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(2)), Some("s1".to_owned()));
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(9)), Some("s8".to_owned()));
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(1)), None);
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(0)), None);
        assert_eq!(session_to_open(&ids(3, None), SessionStep::Jump(5)), None);
    }

    #[test]
    fn jump_skips_sessions_held_elsewhere() {
        let sessions = vec![session("a", false, true), session("b", false, false)];
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(1)), None);
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(2)), Some("b".to_owned()));
    }

    #[test]
    fn previous_and_next_wrap_at_the_edges() {
        let sessions = ids(3, Some(2));
        assert_eq!(session_to_open(&sessions, SessionStep::Next), Some("s0".to_owned()));
        assert_eq!(session_to_open(&sessions, SessionStep::Previous), Some("s1".to_owned()));
        let first = ids(3, Some(0));
        assert_eq!(session_to_open(&first, SessionStep::Previous), Some("s2".to_owned()));
        assert_eq!(session_to_open(&first, SessionStep::Next), Some("s1".to_owned()));
    }

    #[test]
    fn previous_and_next_start_at_the_edges_without_a_current_session() {
        let sessions = ids(3, None);
        assert_eq!(session_to_open(&sessions, SessionStep::Next), Some("s0".to_owned()));
        assert_eq!(session_to_open(&sessions, SessionStep::Previous), Some("s2".to_owned()));
    }

    #[test]
    fn previous_and_next_skip_held_sessions_and_stay_put_when_alone() {
        let sessions = vec![session("a", true, false), session("b", false, true), session("c", false, false)];
        assert_eq!(session_to_open(&sessions, SessionStep::Next), Some("c".to_owned()));
        assert_eq!(session_to_open(&ids(1, Some(0)), SessionStep::Next), None);
        assert_eq!(session_to_open(&[], SessionStep::Next), None);
    }

    fn resolved(id: &str, starred: bool) -> ResolvedSession {
        ResolvedSession {
            id: id.to_owned(),
            title: id.to_owned(),
            engine: "claude".to_owned(),
            created_at: "2026-01-01T00:00:00Z".to_owned(),
            current: false,
            held_elsewhere: false,
            folder: None,
            project: None,
            running: false,
            waiting: false,
            state: SessionState::Idle,
            started_at: None,
            updated_at: None,
            finished_at: None,
            unseen: false,
            starred,
            archived: false,
            snoozed: false,
            snoozed_until: None,
            needs_you: false,
        }
    }

    #[test]
    fn jump_numbers_follow_starred_then_shown_recents_and_ignore_the_hidden_ones() {
        let mut matches: Vec<ResolvedSession> = (1..=12).map(|number| resolved(&format!("r{number}"), false)).collect();
        matches.push(resolved("fav", true));
        let (starred, recents) = partition_sidebar_sections(&matches);
        let (shown, hidden) = collapse_recents(recents, RECENTS_SHOWN_BEFORE_SHOW_MORE);
        assert_eq!(hidden, 4);
        let mut rows: Vec<VirtualRow> = starred
            .into_iter()
            .chain(shown)
            .map(|session| VirtualRow::SessionRow { row_key: SharedString::from(session.id.clone()), session })
            .collect();
        rows.push(VirtualRow::ShowMore { workspace_id: "api".to_owned(), hidden, expanded: false });
        let sessions = navigable_sessions(&rows);
        assert_eq!(sessions.len(), 9);
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(1)), Some("fav".to_owned()));
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(2)), Some("r1".to_owned()));
        assert_eq!(session_to_open(&sessions, SessionStep::Jump(9)), Some("r8".to_owned()));
    }
}
