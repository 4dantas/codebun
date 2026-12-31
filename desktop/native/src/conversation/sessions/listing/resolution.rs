use super::*;

pub(in super::super) fn resolve_session(
    session: &SessionSummary,
    is_current: bool,
    current_live: Option<&CurrentSessionLive>,
    background_session: Option<&BackgroundSession>,
) -> ResolvedSession {
    let recorded_state = SessionState::parse(session.state.as_deref());
    let was_running =
        session.running == Some(true) || matches!(recorded_state, Some(SessionState::Running | SessionState::Waiting));
    let activity = if is_current {
        resolve_current_activity(session, recorded_state, was_running, current_live)
    } else if let Some(background_session) = background_session {
        resolve_background_activity(session, background_session)
    } else {
        resolve_inactive_activity(session, recorded_state, was_running)
    };

    let needs_you = session.needs_you == Some(true) && !activity.state.is_active();
    ResolvedSession {
        id: session.id.clone(),
        title: session.title.clone(),
        engine: session.engine.clone(),
        created_at: session.created_at.clone(),
        current: is_current,
        held_elsewhere: session.held_elsewhere,
        folder: session.folder.clone(),
        project: session.project.clone(),
        running: activity.state.is_active(),
        waiting: activity.state == SessionState::Waiting,
        state: if needs_you && activity.state != SessionState::Failed { SessionState::Waiting } else { activity.state },
        started_at: activity.started_at,
        updated_at: activity.updated_at,
        finished_at: activity.finished_at,
        unseen: activity.is_unseen,
        starred: session.starred.unwrap_or(false),
        archived: session.archived.unwrap_or(false),
        snoozed: session.snoozed.unwrap_or(false),
        snoozed_until: session.snoozed_until.clone(),
        needs_you,
    }
}

pub(super) fn resolve_current_activity(
    session: &SessionSummary,
    recorded_state: Option<SessionState>,
    was_running: bool,
    current_live: Option<&CurrentSessionLive>,
) -> SessionActivity {
    let is_active = current_live.map_or(was_running, |live| {
        matches!(live.state, SessionState::Running | SessionState::Waiting)
    });
    let is_waiting = current_live.map_or_else(
        || is_active && (session.waiting == Some(true) || recorded_state == Some(SessionState::Waiting)),
        |live| live.state == SessionState::Waiting,
    );
    let has_failed = !is_active
        && current_live.map_or(recorded_state == Some(SessionState::Failed), |live| {
            live.state == SessionState::Failed
                || (live.state == SessionState::Idle && recorded_state == Some(SessionState::Failed))
        });
    let has_finished = current_live.is_some_and(|live| live.state == SessionState::Finished)
        || recorded_state == Some(SessionState::Finished)
        || session.finished_at.is_some();
    let is_finished = !is_active && (has_finished || (current_live.is_some() && was_running));

    SessionActivity {
        state: if is_waiting {
            SessionState::Waiting
        } else if is_active {
            SessionState::Running
        } else {
            inactive_state(has_failed, is_finished)
        },
        started_at: is_active.then(|| {
            current_live.and_then(|live| live.started_at.clone()).or_else(|| session.started_at.clone())
        }).flatten(),
        updated_at: session.updated_at.clone(),
        finished_at: (is_finished || has_failed).then(|| {
            current_live.and_then(|live| live.finished_at.clone()).or_else(|| session.finished_at.clone())
        }).flatten(),
        is_unseen: false,
    }
}

pub(super) fn resolve_background_activity(session: &SessionSummary, background: &BackgroundSession) -> SessionActivity {
    SessionActivity {
        state: if is_background_waiting(background) { SessionState::Waiting } else { SessionState::Running },
        started_at: background.started_at.clone().or_else(|| session.started_at.clone()),
        updated_at: background.updated_at.clone().or_else(|| session.updated_at.clone()),
        finished_at: session.finished_at.clone(),
        is_unseen: false,
    }
}

pub(super) fn resolve_inactive_activity(
    session: &SessionSummary,
    recorded_state: Option<SessionState>,
    was_running: bool,
) -> SessionActivity {
    if session.held_elsewhere && was_running {
        return SessionActivity {
            state: if session.waiting == Some(true) || recorded_state == Some(SessionState::Waiting) {
                SessionState::Waiting
            } else {
                SessionState::Running
            },
            started_at: session.started_at.clone(),
            updated_at: session.updated_at.clone(),
            finished_at: None,
            is_unseen: false,
        };
    }
    let has_failed = recorded_state == Some(SessionState::Failed);
    let is_finished = was_running
        || recorded_state == Some(SessionState::Finished)
        || session.finished_at.is_some()
        || session.unseen == Some(true);

    SessionActivity {
        state: inactive_state(has_failed, is_finished),
        started_at: None,
        updated_at: session.updated_at.clone(),
        finished_at: if is_finished || has_failed {
            session.finished_at.clone().or_else(|| session.updated_at.clone())
        } else {
            None
        },
        is_unseen: session.unseen.unwrap_or(is_finished && !has_failed && was_running),
    }
}

pub(super) fn inactive_state(has_failed: bool, is_finished: bool) -> SessionState {
    if has_failed {
        SessionState::Failed
    } else if is_finished {
        SessionState::Finished
    } else {
        SessionState::Idle
    }
}
